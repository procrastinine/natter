import { createFakeStreamScenario, retargetOnlyProfileToFakeProvider } from './fake-stream-provider'
import { createChatUiJourneyProfile, expect, type Locator, type Page, test } from './fixtures'
import {
  buildSseBody,
  clearIndexedDb,
  createChatAndOpen,
  firstChatId,
  mockChatCompletions,
  seedFirstRun,
  seedLinearChat,
  sendMessage,
  waitForAssistantGenerationFinished,
  waitForWorkspaceRunning,
} from './helpers'

// Scroll-follow versus pinned-scroll behavior.

const BOTTOM_SETTLED_DISTANCE_PX = 4

function chunkFrame(content: string, finish?: string): string {
  return buildSseBody([{ id: 'scroll-stream', content, ...(finish ? { finish } : {}) }], {
    noDone: finish === undefined,
  })
}

async function mockIncrementalChatCompletions(
  page: Page,
  chunks: readonly string[],
  delayMs: number,
): Promise<void> {
  await page.evaluate(
    ({ chunks, delayMs }) => {
      const originalFetch = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
        if (!url.includes('/api/v1/chat/completions')) {
          return originalFetch(input, init)
        }
        const encoder = new TextEncoder()
        const body = new ReadableStream({
          start(controller) {
            const sendChunks = async () => {
              for (const chunk of chunks) {
                if (init?.signal?.aborted) {
                  controller.error(new DOMException('Aborted', 'AbortError'))
                  return
                }
                controller.enqueue(encoder.encode(chunk))
                await new Promise((resolve) => setTimeout(resolve, delayMs))
              }
              controller.close()
            }
            // A promise returned from start triggers Firefox's safe-resolution reordering.
            void sendChunks().catch((error: unknown) => controller.error(error))
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
    },
    { chunks, delayMs },
  )
}

async function scrollDistanceFromBottom(region: Locator): Promise<number> {
  return region.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)
}

async function sampleBottomControlFrames(
  page: Page,
  count: number,
): Promise<readonly { readonly state: string | null; readonly jumpVisible: boolean }[]> {
  return page.evaluate(async (frameCount) => {
    const samples: Array<{ state: string | null; jumpVisible: boolean }> = []
    for (let index = 0; index < frameCount; index += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const region = document.querySelector<HTMLElement>('[data-ui="scroll-region"]')
      const jump = document.querySelector<HTMLElement>('[data-ui="jump-to-latest"]')
      samples.push({
        state: region?.getAttribute('data-scroll-state') ?? null,
        jumpVisible: jump !== null && jump.getClientRects().length > 0,
      })
    }
    return samples
  }, count)
}

async function firstFullyVisibleMessageId(page: Page, selector: string): Promise<string> {
  return page.locator(selector).evaluateAll((messages) => {
    const region = document.querySelector<HTMLElement>('[data-ui="scroll-region"]')
    if (!region) return ''
    const regionRect = region.getBoundingClientRect()
    for (const message of messages) {
      const rect = message.getBoundingClientRect()
      if (rect.top >= regionRect.top + 1 && rect.bottom <= regionRect.bottom - 1) {
        return message.getAttribute('data-message-id') ?? ''
      }
    }
    return ''
  })
}

const HEIGHT_PRODUCER_MECHANISMS = [
  'data-page',
  'stream',
  'async-resource',
  'browser-layout',
  'user-control',
] as const

async function exerciseHeightProducerMechanisms(
  page: Page,
  placement: 'tail' | 'prefix',
): Promise<void> {
  await page.evaluate(
    async ({ mechanisms, placement }) => {
      const content = document.querySelector('[data-ui="scroll-content"]')
      const messageList = document.querySelector('[data-ui="message-list"]')
      const sentinel = document.querySelector('[data-ui="scroll-sentinel"]')
      if (!content || !messageList || !sentinel) throw new Error('ScrollHeightProducerHostMissing')
      const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const probes: HTMLElement[] = []
      for (const [index, mechanism] of mechanisms.entries()) {
        const probe = document.createElement('div')
        probe.dataset.scrollHeightProducerMechanism = mechanism
        probe.style.height = '0px'
        probe.style.overflow = 'hidden'
        probe.textContent = mechanism
        if (placement === 'prefix') {
          messageList.insertBefore(probe, messageList.firstChild)
        } else {
          content.insertBefore(probe, sentinel)
        }
        probes.push(probe)
        await nextFrame()
        probe.style.height = `${96 + index * 17}px`
        await nextFrame()
        await nextFrame()
      }
      for (const probe of probes.reverse()) {
        probe.remove()
        await nextFrame()
        await nextFrame()
      }
    },
    { mechanisms: HEIGHT_PRODUCER_MECHANISMS, placement },
  )
}

test.beforeEach(async ({ page }) => {
  await clearIndexedDb(page)
  await seedFirstRun(page)
})

test('streaming text keeps the scroll region in follow state; scrolling up flips to pinned with a Jump chip', async ({
  page,
  uiJourney,
}) => {
  // Big output so the scroll region actually overflows.
  const huge = Array.from({ length: 200 }, (_, i) => `streamed line ${i}`).join('\n\n')
  await mockChatCompletions(page, {
    body: buildSseBody([{ id: 'big-1', content: huge, finish: 'stop' }]),
  })
  await createChatAndOpen(page)
  await sendMessage(page, 'fill the viewport')
  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .first()
      .locator('[data-ui="message-body"]'),
  ).toContainText('streamed line 199')
  const region = page.locator('[data-ui="scroll-region"]')
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', {
    timeout: 5000,
  })
  await uiJourney.start(page, createChatUiJourneyProfile(), 'scroll-follow')

  await region.hover()
  await page.mouse.wheel(0, -5000)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned', {
    timeout: 3000,
  })
  const jumpChip = page.locator('[data-ui="jump-to-latest"]')
  await expect(jumpChip).toBeVisible()
  await uiJourney.intent(page, {
    kind: 'gesture',
    id: 'jump-to-latest',
    targetSelector: '[data-ui="jump-to-latest"]',
    outcome: {
      selector: '[data-ui="scroll-region"]',
      attributes: { 'data-scroll-state': { kind: 'exact', value: 'follow' } },
    },
  })
  await uiJourney.intent(page, {
    kind: 'acquire-bottom',
    id: 'jump-to-latest-bottom',
    scrollSelector: '[data-ui="scroll-region"]',
  })
  await jumpChip.click()
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', {
    timeout: 3000,
  })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 3000 })
    .toBeLessThanOrEqual(4)
  await uiJourney.checkpoint(page, 'jump-to-latest-finished')
})

test('native scrolling after stream completion preserves movement across late layout', async ({
  page,
}) => {
  const content = Array.from({ length: 80 }, (_, i) => `Completed paragraph ${i}.`).join('\n\n')
  await mockChatCompletions(page, {
    body: buildSseBody([{ id: 'terminal-scroll', content, finish: 'stop' }]),
  })
  await createChatAndOpen(page)
  await sendMessage(page, 'Fill the transcript')
  await waitForAssistantGenerationFinished(page, await firstChatId(page))
  const region = page.locator('[data-ui="scroll-region"]')
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
  await region.evaluate((element) => {
    const list = element.querySelector<HTMLElement>('[data-ui="message-list"]')
    const paragraph = list?.querySelector<HTMLElement>('[data-role="assistant"] p:last-child')
    if (!list || !paragraph) throw new Error('Missing terminal scroll fixture')
    let gestureTop: number | null = null
    let sample: { nativeTop: number; paragraphTop: number } | null = null
    element.addEventListener(
      'wheel',
      () => {
        gestureTop = element.scrollTop
      },
      { once: true },
    )
    const beforeScroll = (event: Event) => {
      if (event.target !== element || gestureTop === null || element.scrollTop >= gestureTop) return
      document.removeEventListener('scroll', beforeScroll, true)
      sample = { nativeTop: element.scrollTop, paragraphTop: paragraph.getBoundingClientRect().top }
      const growth = document.createElement('div')
      growth.style.height = '40px'
      list.prepend(growth)
    }
    document.addEventListener('scroll', beforeScroll, true)
    const afterScroll = () => {
      if (!sample) return
      element.removeEventListener('scroll', afterScroll)
      element.dataset.nativeScrollSample = JSON.stringify({
        expectedTop: sample.nativeTop + 40,
        actualTop: element.scrollTop,
        expectedParagraphTop: sample.paragraphTop,
        actualParagraphTop: paragraph.getBoundingClientRect().top,
      })
    }
    element.addEventListener('scroll', afterScroll)
  })
  await region.hover()
  await page.mouse.wheel(0, -20)
  await expect(region).toHaveAttribute('data-native-scroll-sample', /actualTop/u)
  const sample = JSON.parse((await region.getAttribute('data-native-scroll-sample')) ?? '{}') as {
    actualTop: number
    expectedTop: number
    actualParagraphTop: number
    expectedParagraphTop: number
  }
  expect(Math.abs(sample.actualTop - sample.expectedTop)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(sample.actualParagraphTop - sample.expectedParagraphTop)).toBeLessThanOrEqual(0.5)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
})

test('near-bottom scrolling has one stable Jump state and exact bottom clears it', async ({
  page,
}) => {
  const huge = Array.from({ length: 200 }, (_, i) => `boundary line ${i}`).join('\n\n')
  await mockChatCompletions(page, {
    body: buildSseBody([{ id: 'bottom-boundary-1', content: huge, finish: 'stop' }]),
  })
  await createChatAndOpen(page)
  await sendMessage(page, 'exercise the bottom boundary')
  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .first()
      .locator('[data-ui="message-body"]'),
  ).toContainText('boundary line 199')
  const region = page.locator('[data-ui="scroll-region"]')
  const jumpChip = page.locator('[data-ui="jump-to-latest"]')
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
  await expect(region).toHaveAttribute('data-scroll-state', 'follow')
  await expect(jumpChip).toHaveCount(0)

  await region.evaluate((node) => {
    node.scrollTop = node.scrollHeight - node.clientHeight - 24
    node.dispatchEvent(new Event('scroll'))
  })
  await expect
    .poll(() => scrollDistanceFromBottom(region))
    .toBeGreaterThan(BOTTOM_SETTLED_DISTANCE_PX)
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThan(48)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
  await expect(jumpChip).toBeVisible()

  await region.hover()
  await page.mouse.wheel(0, 8)
  await page.mouse.wheel(0, -8)
  const nearBottomFrames = await sampleBottomControlFrames(page, 12)
  expect(nearBottomFrames.every((frame) => frame.state === 'pinned' && frame.jumpVisible)).toBe(
    true,
  )

  await page.mouse.wheel(0, 200)
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
  await expect(region).toHaveAttribute('data-scroll-state', 'follow')
  await expect(jumpChip).toHaveCount(0)
  const bottomFrames = await sampleBottomControlFrames(page, 12)
  expect(bottomFrames.every((frame) => frame.state === 'follow' && !frame.jumpVisible)).toBe(true)
})

test('reopening an overflowing chat snaps to the branch leaf instead of preserving the prior scroll offset', async ({
  page,
}) => {
  const huge = Array.from({ length: 180 }, (_, i) => `history line ${i}`).join('\n\n')
  await mockChatCompletions(page, {
    body: buildSseBody([{ id: 'open-bottom-1', content: huge, finish: 'stop' }]),
  })
  await createChatAndOpen(page)
  await sendMessage(page, 'make a long chat')
  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .first()
      .locator('[data-ui="message-body"]'),
  ).toContainText('history line 179')
  const originalHash = await page.evaluate(() => window.location.hash)
  const region = page.locator('[data-ui="scroll-region"]')
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)

  await region.hover()
  await page.mouse.wheel(0, -5000)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned')

  await page.locator('[data-role="new-chat"]').click()
  await page.waitForFunction(() => window.location.hash === '#/new')
  await page.evaluate((hash) => {
    window.location.hash = hash
  }, originalHash)
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 5000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)
  await page.evaluate(async () => {
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    }
    const content = document.querySelector('[data-ui="scroll-content"]')
    const sentinel = document.querySelector('[data-ui="scroll-sentinel"]')
    if (!content || !sentinel) throw new Error('Scroll content missing')
    const lateBlock = document.createElement('div')
    lateBlock.setAttribute('data-ui', 'late-open-growth')
    lateBlock.style.height = '900px'
    lateBlock.textContent = 'late open growth'
    content.insertBefore(lateBlock, sentinel)
  })
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 3000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)

  await region.hover()
  await page.mouse.wheel(0, -5000)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned', { timeout: 3000 })
  const pinnedDistance = await scrollDistanceFromBottom(region)
  await page.evaluate(async () => {
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    }
    const content = document.querySelector('[data-ui="scroll-content"]')
    const sentinel = document.querySelector('[data-ui="scroll-sentinel"]')
    if (!content || !sentinel) throw new Error('Scroll content missing')
    const lateBlock = document.createElement('div')
    lateBlock.setAttribute('data-ui', 'late-cancelled-growth')
    lateBlock.style.height = '900px'
    lateBlock.textContent = 'late growth after user cancellation'
    content.insertBefore(lateBlock, sentinel)
  })
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned', { timeout: 3000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 3000 })
    .toBeGreaterThanOrEqual(pinnedDistance + 800)
})

for (const sizing of ['manual', 'automatic'] as const) {
  test(`typing in an expanded ${sizing} composer keeps an overflowing transcript at the bottom`, async ({
    page,
  }) => {
    const chatId = await seedLinearChat(page, {
      messageCount: 24,
      chatId: 'expanded-composer-scroll-chat',
      title: 'Expanded composer scroll chat',
      textPrefix: 'expanded composer message',
      assistantContentType: 'output_text',
      settings: {
        'global:message-initial-render-work': 10,
        'global:message-render-window-load-mode': 'manual',
      },
    })
    await page.goto(`/#/chat/${chatId}`)
    await page.reload()
    await expect.poll(() => page.locator('[data-ui="message"]').count()).toBeGreaterThanOrEqual(10)

    const region = page.locator('[data-ui="scroll-region"]')
    const input = page.locator('[data-ui="composer-input"]')
    const resizeHandle = page.locator('[data-ui="composer-resize-handle"]')
    if (sizing === 'manual') {
      await resizeHandle.focus()
      for (let i = 0; i < 8; i += 1) await resizeHandle.press('Shift+ArrowUp')
    } else {
      await input.fill(`${'draft line\n'.repeat(5)}last line`)
    }
    const expandedHeight = await input.evaluate((node) => node.clientHeight)
    expect(expandedHeight).toBeGreaterThan(sizing === 'manual' ? 300 : 100)

    await region.hover()
    await page.mouse.wheel(0, 100_000)
    await input.click()
    await expect
      .poll(() => region.evaluate((node) => node.scrollHeight > node.clientHeight + 20))
      .toBe(true)
    await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
    await expect(region).toHaveAttribute('data-scroll-state', 'follow')

    for (const key of ['x', 'Backspace']) {
      await input.press(key)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      expect(await scrollDistanceFromBottom(region), `after ${key}`).toBeLessThanOrEqual(4)
      expect(await input.evaluate((node) => node.clientHeight)).toBe(expandedHeight)
      await expect(region).toHaveAttribute('data-scroll-state', 'follow')
    }
    if (sizing === 'automatic') {
      for (const action of ['newline', 'delete-line', 'wrap', 'cap'] as const) {
        if (action === 'newline') await input.press('Shift+Enter')
        else if (action === 'delete-line') await input.press('Backspace')
        else await input.fill('wrapped draft '.repeat(action === 'wrap' ? 65 : 200))
        const frames = await sampleBottomControlFrames(page, 6)
        expect(frames.every((frame) => frame.state === 'follow' && !frame.jumpVisible)).toBe(true)
        expect(await scrollDistanceFromBottom(region), action).toBeLessThanOrEqual(4)
      }
      await region.hover()
      await page.mouse.wheel(0, -300)
      await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
      await input.click()
      const pinnedTop = await region.evaluate((node) => node.scrollTop)
      await input.press('x')
      await sampleBottomControlFrames(page, 6)
      expect(await region.evaluate((node) => node.scrollTop)).toBe(pinnedTop)
      const jump = page.getByRole('button', { name: 'Jump to latest' })
      await expect(jump).toBeVisible()
      await expect(jump).toHaveText('')
      await expect(jump.locator('svg')).toBeVisible()
      await jump.click()
      await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
    }
  })
}

test('browser find-style native scroll can move upward from the open bottom state', async ({
  page,
}) => {
  const huge = Array.from({ length: 180 }, (_, i) => `browser-find-line ${i}`).join('\n\n')
  await mockChatCompletions(page, {
    body: buildSseBody([{ id: 'find-scroll-1', content: huge, finish: 'stop' }]),
  })
  await createChatAndOpen(page)
  await sendMessage(page, 'make a searchable long chat')
  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .first()
      .locator('[data-ui="message-body"]'),
  ).toContainText('browser-find-line 179')
  const chatId = await firstChatId(page)
  await waitForAssistantGenerationFinished(page, chatId)
  const region = page.locator('[data-ui="scroll-region"]')
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)

  // Headless Chromium's `window.find()` does not reliably scroll nested
  // containers; this exercises the same non-wheel native scroll path.
  const browserFindMovement = await page.evaluate(() => {
    const region = document.querySelector<HTMLElement>('[data-ui="scroll-region"]')
    const target = Array.from(
      document.querySelectorAll<HTMLElement>('[data-ui="message-body"] p'),
    ).find((node) => node.textContent.trim() === 'browser-find-line 5')
    if (!region || !target) throw new Error('Browser-find target or scroll region missing')
    const before = region.scrollTop
    target.scrollIntoView({ block: 'nearest' })
    return { before, after: region.scrollTop }
  })
  expect(browserFindMovement.before - browserFindMovement.after).toBeGreaterThan(200)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned', { timeout: 3000 })
  await expect.poll(() => scrollDistanceFromBottom(region), { timeout: 3000 }).toBeGreaterThan(200)
  await page.evaluate(() => {
    const content = document.querySelector('[data-ui="scroll-content"]')
    const sentinel = document.querySelector('[data-ui="scroll-sentinel"]')
    if (!content || !sentinel) throw new Error('Scroll content missing')
    const lateBlock = document.createElement('div')
    lateBlock.setAttribute('data-ui', 'late-find-growth')
    lateBlock.style.height = '900px'
    lateBlock.textContent = 'late browser-find growth'
    content.insertBefore(lateBlock, sentinel)
  })
  await page.waitForTimeout(400)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned', { timeout: 3000 })
  await expect.poll(() => scrollDistanceFromBottom(region), { timeout: 3000 }).toBeGreaterThan(200)
})

test('native find moves between text matches across virtualized transcript boundaries', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'firefox',
    'Firefox exposes its native find selection and nested scrolling through window.find',
  )
  const chatId = await seedLinearChat(page, {
    messageCount: 40,
    title: 'Native find navigation',
    textForIndex: (index) =>
      Array.from(
        { length: 24 },
        (_, line) =>
          `Findprobe message ${index} paragraph ${line}: Lorem ipsum dolor sit amet, consectetur adipiscing elit.`,
      ).join('\n\n'),
  })
  await page.goto(`/#/chat/${chatId}`)
  const region = page.locator('[data-ui="scroll-region"]')
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText(
    'message 39 paragraph 23',
  )
  const find = (query: string, backwards = false) =>
    page.evaluate(
      ({ query, backwards }) =>
        (
          window as unknown as {
            find: (query: string, caseSensitive: boolean, backwards: boolean) => boolean
          }
        ).find(query, false, backwards),
      { query, backwards },
    )
  const visibleSelection = () =>
    page.evaluate(() => {
      const selection = getSelection()
      const region = document.querySelector('[data-ui="scroll-region"]')
      if (!selection?.rangeCount || !region) return false
      const target = selection.getRangeAt(0).getBoundingClientRect()
      const viewport = region.getBoundingClientRect()
      return (
        selection.toString().length > 0 &&
        target.top >= viewport.top &&
        target.bottom <= viewport.bottom
      )
    })
  expect(await find('message 30 paragraph 0')).toBe(true)
  await expect.poll(visibleSelection).toBe(true)
  await expect(page.locator('[data-ui="message-list"]')).toHaveAttribute('data-virtualized', 'true')
  const traversal = await page.evaluate(async () => {
    const nativeFind = window as unknown as {
      find(query: string, caseSensitive: boolean, backwards: boolean): boolean
    }
    const results = []
    for (const backwards of [false, true]) {
      for (let match = 0; match < 55; match += 1) {
        const found = nativeFind.find('Findprobe', false, backwards)
        const visible: boolean[] = []
        for (let frame = 0; frame < 6; frame += 1) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          const selection = getSelection()
          const region = document.querySelector('[data-ui="scroll-region"]')
          const target = selection?.rangeCount
            ? selection.getRangeAt(0).getBoundingClientRect()
            : null
          const viewport = region?.getBoundingClientRect()
          visible.push(
            !!target &&
              !!viewport &&
              target.top >= viewport.top &&
              target.bottom <= viewport.bottom,
          )
        }
        results.push({ backwards, match, found, visible })
      }
    }
    return results
  })
  expect(traversal).toHaveLength(110)
  for (const result of traversal) {
    expect(result.found, JSON.stringify(result)).toBe(true)
    expect(result.visible.every(Boolean), JSON.stringify(result)).toBe(true)
  }
  expect(await find('message 30 paragraph 0')).toBe(true)
  await expect.poll(visibleSelection).toBe(true)
})

test('an active message edit does not trap transcript scrolling in either direction', async ({
  page,
}) => {
  const chatId = await seedLinearChat(page, {
    messageCount: 39,
    chatId: 'active-edit-scroll-chat',
    title: 'Active edit scroll chat',
    assistantContentType: 'output_text',
    textForIndex: (index) => `active-edit-marker-${index}\n\nbody row ${index}`,
    settings: {
      'global:message-initial-render-work': 39,
      'global:message-render-window-load-mode': 'manual',
    },
  })
  await page.goto(`/#/chat/${chatId}`)
  await page.reload()
  await expect(page.locator('[data-ui="message"]')).toHaveCount(39)

  const region = page.locator('[data-ui="scroll-region"]')
  const wheel = (deltaY: number) => page.mouse.wheel(0, deltaY)

  const tailMessage = page
    .locator('[data-ui="message"][data-role="user"]')
    .filter({ hasText: 'active-edit-marker-38' })
  await tailMessage.locator('[data-action="edit"]').click()
  const tailInput = tailMessage.locator('[data-ui="inline-editor-input"]')
  await expect(tailInput).toBeFocused()
  await page.locator('[data-ui="jump-to-latest"]').click()
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
  const editScrollTop = await region.evaluate((node) => {
    const start = node.scrollTop
    node.dataset.editScrollStart = String(start)
    node.dataset.editScrollMaxDrift = '0'
    const listener = () => {
      const drift = Math.abs(node.scrollTop - start)
      const prior = Number(node.dataset.editScrollMaxDrift ?? 0)
      node.dataset.editScrollMaxDrift = String(Math.max(prior, drift))
    }
    node.addEventListener('scroll', listener)
    return start
  })
  for (let line = 0; line < 12; line += 1) {
    await tailInput.press('End')
    await tailInput.press('Enter')
    await tailInput.pressSequentially(`growing edit line ${line}`)
  }
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
  const editScrollAfter = await region.evaluate(
    (node, before) => ({
      top: node.scrollTop,
      maxDrift: Math.max(
        Number(node.dataset.editScrollMaxDrift ?? 0),
        Math.abs(node.scrollTop - before),
      ),
    }),
    editScrollTop,
  )
  expect(editScrollAfter.maxDrift).toBeLessThanOrEqual(1)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
  const beforeManualUp = await region.evaluate((node) => node.scrollTop)
  await tailInput.hover()
  const hiddenOverflow = await tailInput.evaluate((node) => {
    node.style.height = `${node.clientHeight - 1}px`
    node.style.overflowY = 'hidden'
    node.scrollTop = 1
    return {
      overflowY: node.style.overflowY,
      scrollRange: node.scrollHeight - node.clientHeight,
      scrollTop: node.scrollTop,
    }
  })
  expect(hiddenOverflow.overflowY).toBe('hidden')
  expect(hiddenOverflow.scrollRange).toBeGreaterThanOrEqual(1)
  expect(hiddenOverflow.scrollTop).toBeGreaterThan(0)
  expect(hiddenOverflow.scrollTop).toBeLessThanOrEqual(1)
  await wheel(-400)
  await expect
    .poll(() => region.evaluate((node, before) => before - node.scrollTop, beforeManualUp))
    .toBeGreaterThan(200)
  await expect(tailInput).toHaveValue(/active-edit-marker-38/u)

  await tailInput.press('Escape')
  await expect(tailMessage.locator('[data-ui="inline-editor"]')).toHaveCount(0)
  await region.hover()
  for (let step = 0; step < 16; step += 1) {
    await page.mouse.wheel(0, -10_000)
    if ((await region.evaluate((node) => node.scrollTop)) <= 1) break
  }
  await expect.poll(() => region.evaluate((node) => node.scrollTop)).toBeLessThanOrEqual(1)

  const rootMessage = page
    .locator('[data-ui="message"][data-role="user"]')
    .filter({ hasText: 'active-edit-marker-0' })
  await rootMessage.locator('[data-action="edit"]').click()
  const rootInput = rootMessage.locator('[data-ui="inline-editor-input"]')
  await expect(rootInput).toBeFocused()
  const beforeManualDown = await region.evaluate((node) => node.scrollTop)
  await rootInput.hover()
  await wheel(400)
  await expect
    .poll(() => region.evaluate((node, before) => node.scrollTop - before, beforeManualDown))
    .toBeGreaterThan(200)
  await expect(rootInput).toHaveValue(/active-edit-marker-0/u)
})

test('incremental streams keep following content growth that renders below the ScrollRegion parent', async ({
  page,
  uiJourney,
}) => {
  const chunks = Array.from({ length: 32 }, (_, i) =>
    chunkFrame(`stream block ${i}\n${'token '.repeat(420)}\n\n`, i === 31 ? 'stop' : undefined),
  )
  await mockIncrementalChatCompletions(page, chunks, 35)
  await createChatAndOpen(page)
  await uiJourney.start(page, createChatUiJourneyProfile(), 'stream-terminal-follow')
  await page.locator('[data-ui="composer-input"]').fill('stream for a while')
  await uiJourney.intent(page, {
    kind: 'gesture',
    id: 'stream-terminal-send',
    targetSelector: '[data-ui="send"]',
    allowsRouteChange: true,
    expectedRoute: { kind: 'prefix', value: '/#/chat/' },
    outcome: { selector: '[data-ui="abort"]', requireInteractive: true },
  })
  await page.locator('[data-ui="send"]').click()
  await expect(page.locator('[data-ui="abort"]')).toBeVisible()
  await uiJourney.checkpoint(page, 'stream-send-owned')
  await uiJourney.intent(page, {
    kind: 'acquire-bottom',
    id: 'stream-terminal-bottom',
    scrollSelector: '[data-ui="scroll-region"]',
  })

  const region = page.locator('[data-ui="scroll-region"]')
  await expect
    .poll(
      async () => {
        const metrics = await region.evaluate((node) => ({
          distance: node.scrollHeight - node.scrollTop - node.clientHeight,
          overflow: node.scrollHeight > node.clientHeight + 20,
          state: node.getAttribute('data-scroll-state'),
        }))
        return metrics.overflow && metrics.state === 'follow' && metrics.distance <= 4
      },
      { timeout: 7000 },
    )
    .toBe(true)

  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .first()
      .locator('[data-ui="message-body"]'),
  ).toContainText('stream block 31', { timeout: 10000 })
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 3000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)
  await page.waitForTimeout(600)
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 3000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 3000 })
    .toBeLessThanOrEqual(4)
  await uiJourney.finish(page, 'stream-terminal-renderer-stable')
})

test('all inventoried height-producer mechanisms preserve follow and pinned ownership', async ({
  page,
  uiJourney,
}) => {
  const chatId = await seedLinearChat(page, {
    messageCount: 24,
    chatId: 'scroll-height-producer-chat',
    title: 'Scroll height producer chat',
    textPrefix: 'scroll height producer message',
    assistantContentType: 'output_text',
    settings: {
      'global:message-initial-render-work': 10,
      'global:message-render-window-load-mode': 'manual',
    },
  })
  await page.goto(`/#/chat/${chatId}`)
  await page.reload()
  const region = page.locator('[data-ui="scroll-region"]')
  await expect.poll(() => page.locator('[data-ui="message"]').count()).toBeGreaterThanOrEqual(10)
  await expect.poll(() => scrollDistanceFromBottom(region)).toBeLessThanOrEqual(4)
  await uiJourney.start(page, createChatUiJourneyProfile(), 'height-producer-ownership-matrix')

  await uiJourney.intent(page, {
    kind: 'follow-bottom',
    id: 'height-producers-follow',
    scrollSelector: '[data-ui="scroll-region"]',
  })
  await exerciseHeightProducerMechanisms(page, 'tail')
  await uiJourney.checkpoint(page, 'height-producers-follow-complete')

  await region.hover()
  await page.mouse.wheel(0, -1_200)
  await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
  await uiJourney.intent(page, {
    kind: 'prepend-anchor',
    id: 'height-producers-pinned',
    scrollSelector: '[data-ui="scroll-region"]',
    tolerancePx: 2,
  })
  await exerciseHeightProducerMechanisms(page, 'prefix')
  await uiJourney.checkpoint(page, 'height-producers-pinned-complete')
  await uiJourney.finish(page, 'height-producer-ownership-matrix-complete')
})

test('incremental streams keep following after a long windowed chat appends a tail', async ({
  page,
}) => {
  const chatId = await seedLinearChat(page, {
    messageCount: 24,
    chatId: 'scroll-window-chat',
    title: 'Scroll window chat',
    textPrefix: 'scroll window message',
    assistantContentType: 'output_text',
    settings: {
      'global:message-initial-render-work': 10,
      'global:message-render-window-load-mode': 'manual',
    },
  })
  await page.goto(`/#/chat/${chatId}`)
  await page.reload()
  const chunks = Array.from({ length: 24 }, (_, i) =>
    chunkFrame(
      `tail stream block ${i}\n${'token '.repeat(320)}\n\n`,
      i === 23 ? 'stop' : undefined,
    ),
  )
  await mockIncrementalChatCompletions(page, chunks, 35)
  const region = page.locator('[data-ui="scroll-region"]')
  await expect.poll(() => page.locator('[data-ui="message"]').count()).toBeGreaterThanOrEqual(10)
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)

  await sendMessage(page, 'append a streamed tail')
  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .last()
      .locator('[data-ui="message-body"]'),
  ).toContainText('tail stream block 23', { timeout: 10000 })
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 3000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)
})

test('incremental regenerate keeps following after a long windowed chat switches the tail sibling', async ({
  page,
}) => {
  const chatId = await seedLinearChat(page, {
    messageCount: 24,
    chatId: 'scroll-window-chat',
    title: 'Scroll window chat',
    textPrefix: 'scroll window message',
    assistantContentType: 'output_text',
    settings: {
      'global:message-initial-render-work': 10,
      'global:message-render-window-load-mode': 'manual',
    },
  })

  await page.goto(`/#/chat/${chatId}`)
  await page.reload()
  const chunks = Array.from({ length: 24 }, (_, i) =>
    chunkFrame(
      `regenerate stream block ${i}\n${'token '.repeat(320)}\n\n`,
      i === 23 ? 'stop' : undefined,
    ),
  )
  await mockIncrementalChatCompletions(page, chunks, 35)
  const region = page.locator('[data-ui="scroll-region"]')
  await expect.poll(() => page.locator('[data-ui="message"]').count()).toBeGreaterThanOrEqual(10)
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)

  await page
    .locator('[data-ui="message"][data-role="assistant"]')
    .last()
    .locator('[data-action="regenerate"]')
    .click()
  await expect(
    page
      .locator('[data-ui="message"][data-role="assistant"]')
      .last()
      .locator('[data-ui="message-body"]'),
  ).toContainText('regenerate stream block 23', { timeout: 10000 })
  await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 3000 })
  await expect
    .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
    .toBeLessThanOrEqual(4)
})

test("Save & Send from a pinned earlier message follows this tab's new streaming reply", async ({
  page,
  uiJourney,
}) => {
  const scenario = await createFakeStreamScenario({
    targetChars: 64_000,
    reasoningChars: 0,
    chunkChars: 2_000,
    initialDelayMs: 100,
    delayMs: 80,
    holdBeforeFinish: true,
  })
  try {
    await retargetOnlyProfileToFakeProvider(page, scenario.providerBaseUrl)
    const chatId = await seedLinearChat(page, {
      messageCount: 24,
      chatId: 'save-send-scroll-chat',
      title: 'Save and send scroll chat',
      textPrefix: 'save and send history',
      assistantContentType: 'output_text',
      settings: {
        'global:message-initial-render-work': 10,
        'global:message-render-window-load-mode': 'manual',
      },
    })
    await page.goto(`/#/chat/${chatId}`)
    await page.reload()
    await waitForWorkspaceRunning(page)

    const region = page.locator('[data-ui="scroll-region"]')
    await expect.poll(() => page.locator('[data-ui="message"]').count()).toBeGreaterThanOrEqual(10)
    await region.hover()
    await page.mouse.wheel(0, -5000)
    await expect(region).toHaveAttribute('data-scroll-state', 'pinned')

    let earlierMessageId = ''
    await expect
      .poll(async () => {
        earlierMessageId = await firstFullyVisibleMessageId(
          page,
          '[data-ui="message"][data-role="user"]',
        )
        return earlierMessageId
      })
      .not.toBe('')
    const earlierUser = page.locator(`[data-ui="message"][data-message-id="${earlierMessageId}"]`)
    await earlierUser.locator('[data-action="edit"]').click()
    await earlierUser.locator('[data-ui="inline-editor-input"]').fill('edited earlier prompt')
    await uiJourney.start(page, createChatUiJourneyProfile(), 'save-send-bottom-handoff')
    await uiJourney.intent(page, {
      kind: 'gesture',
      id: 'save-send',
      targetSelector: '[data-role="save-send"]',
      allowsRouteChange: true,
      expectedRoute: { kind: 'prefix', value: `/#/chat/${chatId}/message/` },
      outcome: { selector: '[data-ui="abort"]', requireInteractive: true },
    })
    await uiJourney.intent(page, {
      kind: 'acquire-bottom',
      id: 'save-send-bottom',
      scrollSelector: '[data-ui="scroll-region"]',
      rejectAlignmentSelector: `[data-message-id="${earlierMessageId}"]`,
    })
    await uiJourney.intent(page, {
      kind: 'transcript-replace-after',
      id: 'save-send-suffix',
      messageId: earlierMessageId,
    })
    await earlierUser.locator('[data-role="save-send"]').click()

    await expect(page.getByRole('button', { name: 'Stop generating' })).toBeVisible()
    await expect.poll(() => scenario.snapshot().then((state) => state.activeStreams)).toBe(1)
    await expect(
      page
        .locator('[data-ui="message"][data-role="assistant"]')
        .last()
        .locator('[data-ui="message-body"]'),
    ).toContainText('Lorem ipsum')
    await expect(region).toHaveAttribute('data-scroll-state', 'follow', { timeout: 3000 })
    await expect
      .poll(() => scrollDistanceFromBottom(region), { timeout: 5000 })
      .toBeLessThanOrEqual(4)
    await uiJourney.checkpoint(page, 'save-send-bottom-acquired')

    await region.hover()
    const followDistance = await scrollDistanceFromBottom(region)
    const retainedPrefix = await page.locator('[data-ui="message"]').evaluateAll((nodes) =>
      nodes.map((node, index) => {
        node.setAttribute('data-save-send-wheel-identity', String(index))
        return { id: node.getAttribute('data-message-id'), identity: String(index) }
      }),
    )
    await page.mouse.wheel(0, -400)
    await page.mouse.wheel(0, -400)
    await page.mouse.wheel(0, -400)
    await expect
      .poll(() => scrollDistanceFromBottom(region), { timeout: 3000 })
      .toBeGreaterThan(followDistance + 200)
    await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
    for (const row of retainedPrefix) {
      await expect(
        page.locator(`[data-ui="message"][data-message-id="${row.id}"]`),
      ).toHaveAttribute('data-save-send-wheel-identity', row.identity)
    }
    const pinnedDistance = await scrollDistanceFromBottom(region)
    await scenario.release()
    await expect.poll(() => scenario.snapshot().then((state) => state.activeStreams)).toBe(0)
    await expect(region).toHaveAttribute('data-scroll-state', 'pinned')
    await expect
      .poll(() => scrollDistanceFromBottom(region), { timeout: 3000 })
      .toBeGreaterThanOrEqual(pinnedDistance - 4)
    await uiJourney.finish(page, 'save-send-user-owned')
  } finally {
    await scenario.dispose()
  }
})
