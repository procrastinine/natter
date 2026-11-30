import { expect, type Page, test } from './fixtures'
import {
  buildSseBody,
  clearIndexedDb,
  createChatAndOpen,
  firstChatId,
  holdIndexedDbStoreGate,
  readChatRow,
  seedFirstRun,
  sendMessage,
} from './helpers'

test.beforeEach(async ({ page }) => {
  await clearIndexedDb(page)
  await mockModelLists(page)
})

test('provider refresh reconciles repeated routing identities across metrics and model switches', async ({
  page,
}) => {
  const modelId = 'z-ai/glm-5.2'
  const otherModelId = 'openai/gpt-5.4'
  const posts: unknown[] = []
  let revision = 0
  await page.route('**/chat/completions', async (route) => {
    posts.push(route.request().postDataJSON())
    await route.fulfill({
      contentType: 'text/event-stream',
      body: buildSseBody([{ content: 'OpenRouter reply' }, { finish: 'stop' }]),
    })
  })
  await page.context().route('https://openrouter.ai/api/v1/models*', async (route) => {
    if (new URL(route.request().url()).pathname !== '/api/v1/models') return route.fallback()
    await route.fulfill({ json: { data: [modelRow(modelId), modelRow(otherModelId)] } })
  })
  await page.context().route('https://openrouter.ai/api/v1/models/**/endpoints', async (route) => {
    const selected = new URL(route.request().url()).pathname.includes(modelId)
      ? modelId
      : otherModelId
    const endpoint = (provider_name: string, tag: string, throughput: number) => ({
      provider_name,
      tag,
      supported_parameters: ['provider', 'max_tokens'],
      context_length: 200_000,
      pricing: { prompt: '0.000001', completion: '0.000002' },
      throughput_last_30m: { p50: throughput },
      data_policy: {
        training: false,
        trainingOpenRouter: false,
        retainsPrompts: false,
        canPublish: false,
      },
    })
    const normal = endpoint('BaseTen', 'baseten/fp8', revision === 0 ? 90 : 300 + revision)
    const fast = endpoint('BaseTen', 'baseten/fast', revision === 0 ? 200 : 100)
    const other = endpoint('Other Provider', 'other', 70)
    const observations =
      revision % 2 === 0
        ? [normal, fast, { ...normal }, { ...fast }, other]
        : [other, fast, normal, { ...fast }, { ...normal }]
    await route.fulfill({
      json: {
        data: {
          id: selected,
          endpoints:
            selected === modelId ? observations : [endpoint('New Model Provider', 'new-model', 50)],
        },
      },
    })
  })
  await seedFirstRun(page, { model: modelId })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  const section = page.locator('[data-ui-section="provider-picker"]')
  const rows = section.locator('[data-ui="provider-picker-row"]')
  await expect(rows).toHaveCount(3)
  const normal = rows.filter({ hasText: 'BaseTen (baseten/fp8)' })
  const fast = rows.filter({ hasText: 'BaseTen (baseten/fast)' })
  const other = rows.filter({ hasText: 'Other Provider' }).getByRole('checkbox')
  const composer = page.locator('[data-ui="composer-input"]')
  await composer.fill('Test overlapping OpenRouter routing changes')
  const releaseRouting = await holdIndexedDbStoreGate(page, ['chats'])
  try {
    await fast.getByRole('checkbox').click()
    await other.click()
    await other.click()
    await section.getByRole('radio', { name: 'Throughput', exact: true }).click()
    await composer.press('Enter')
    await expect(page.getByRole('button', { name: 'Cancel preparing' })).toBeVisible()
    await expect(other).toBeChecked()
    await expect(fast.getByRole('checkbox')).not.toBeChecked()
    await expect(section.getByRole('radio', { name: 'Throughput', exact: true })).toBeChecked()
    await expect(page.getByText('Configuration update is already in progress.')).toHaveCount(0)
    expect(posts).toHaveLength(0)
  } finally {
    await releaseRouting()
  }
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText('OpenRouter reply')
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({
    model: modelId,
    provider: { sort: 'throughput', only: expect.arrayContaining(['baseten/fp8', 'other']) },
  })
  await expect(rows.first()).toContainText('BaseTen (baseten/fast)')
  for (revision = 1; revision <= 2; revision += 1) {
    await section.getByRole('button', { name: 'Reload providers' }).click()
    await expect(normal).toContainText(`${300 + revision} tok/s`)
    await expect(rows).toHaveCount(3)
    await expect(rows.first()).toContainText('BaseTen (baseten/fp8)')
    await expect(fast.getByRole('checkbox')).not.toBeChecked()
  }
  const badge = page.locator('[data-ui="header-privacy-badge"]')
  await badge.locator('button').click()
  await expect(page.locator('[data-ui="header-privacy-row"]')).toHaveCount(3)
  await page.getByRole('button', { name: 'Close privacy summary' }).click()
  await pickModel(page, otherModelId)
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('New Model Provider')
  await expect(section.getByText(/BaseTen/)).toHaveCount(0)
  await pickModel(page, modelId)
  await expect(rows).toHaveCount(3)
  await expect(fast.getByRole('checkbox')).not.toBeChecked()
})

test('NanoGPT uses its own provider choices and keeps the same model across routers', async ({
  page,
}) => {
  const modelId = 'openai/gpt-5.4'
  const fixedModel = 'test/nanogpt-fixed'
  const autoModel = 'test/nanogpt-auto-only'
  const posts: unknown[] = []
  const noLoggingHeaders: (string | undefined)[] = []
  const initialAutoSpeed = 27
  const refreshedAutoSpeed = 61
  let autoSpeed = initialAutoSpeed
  let catalogQuery: string | null = null
  let releaseCatalog = () => {}
  const heldCatalog = new Promise<void>((resolve) => {
    releaseCatalog = resolve
  })
  await page.context().route('https://api.nano-gpt.com/api/**', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'authorization,content-type,x-require-no-logging',
        },
      })
      return
    }
    const url = new URL(route.request().url())
    if (url.pathname === '/api/v1/models') {
      catalogQuery = url.searchParams.get('detailed')
      await heldCatalog
      await route.fulfill({
        json: { data: [modelRow(modelId), modelRow(fixedModel), modelRow(autoModel)] },
        headers: { 'access-control-allow-origin': '*' },
      })
      return
    }
    if (url.pathname === '/api/v1/chat/completions') {
      posts.push(route.request().postDataJSON())
      noLoggingHeaders.push(route.request().headers()['x-require-no-logging'])
      const reply = posts.length === 1 ? 'NanoGPT reply' : 'Anonymized reply'
      await route.fulfill({
        contentType: 'text/event-stream',
        headers: {
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'X-Request-ID',
          'X-Request-ID': 'test-nanogpt-request',
        },
        body: `data: {"choices":[{"index":0,"delta":{"content":"${reply}"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":3,"total_tokens":11,"cost":0,"currency":"USD"}}\n\ndata: [DONE]\n\n`,
      })
      return
    }
    if (url.pathname === `/api/models/${encodeURIComponent(fixedModel)}/providers`) {
      await route.fulfill({
        json: {
          canonicalId: fixedModel,
          supportsProviderSelection: false,
          autoPricing: { anonymized: { inputPer1kTokens: 0.001 } },
          providerDetails: [
            {
              provider: 'fixed',
              displayName: 'Fixed provider',
              available: true,
              privacy: { classification: 'no_training' },
            },
          ],
        },
        headers: { 'access-control-allow-origin': '*' },
      })
      return
    }
    if (url.pathname === `/api/models/${encodeURIComponent(autoModel)}/providers`) {
      await route.fulfill({
        json: {
          canonicalId: autoModel,
          supportsProviderSelection: true,
          providers: [],
          defaultPrice: {
            inputPer1kTokens: 0.002,
            outputPer1kTokens: 0.007,
            cacheReadInputPer1kTokens: 0.0004,
          },
          autoTps: autoSpeed,
          autoTtftMs: 720,
        },
        headers: { 'access-control-allow-origin': '*' },
      })
      return
    }
    const data = url.pathname.endsWith('/providers')
      ? {
          canonicalId: modelId,
          supportsProviderSelection: true,
          autoPricing: {
            zdr: { inputPer1kTokens: 0.0006, outputPer1kTokens: 0.0011 },
            anonymized: { inputPer1kTokens: 0.0005, outputPer1kTokens: 0.001 },
          },
          autoTps: 42,
          providers: [
            {
              provider: 'one',
              displayName: 'One',
              available: true,
              tps: 80,
              pricing: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002 },
              quantization: 'int4',
              privacy: { classification: 'zdr' },
            },
            {
              provider: 'two',
              displayName: 'Two',
              available: true,
              tps: 100,
              pricing: { inputPer1kTokens: 0.002, outputPer1kTokens: 0.003 },
              quantization: 'bf16',
              privacy: { classification: 'zdr' },
            },
            {
              provider: 'other',
              displayName: 'Other',
              available: true,
              privacy: { classification: 'no_training' },
            },
          ],
        }
      : { data: [] }
    await route.fulfill({ json: data, headers: { 'access-control-allow-origin': '*' } })
  })
  await seedFirstRun(page, { model: modelId })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  await page.locator('[data-role="settings-pane-close"]').click()
  await openConnectionDetail(page)
  await page.locator('[data-ui="connection-new"]').click()
  await page.locator('[data-ui="connection-setup-kind"]').selectOption('nanogpt')
  await expect(page.locator('[data-ui="connection-setup-base-url"]')).toHaveCount(0)
  await page.locator('[data-ui="connection-setup-key"]').fill('test-nanogpt-key')
  try {
    await page.locator('[data-ui="connection-setup-submit"]').click()
    await expect(page.locator('[data-ui="connection-setup-modal"]')).toHaveCount(0)
    await expect.poll(() => catalogQuery).toBe('true')
    await expect(page.locator('[data-ui="connection-name"]')).toContainText('NanoGPT')
    await expectStoredModel(page, '')
  } finally {
    releaseCatalog()
  }
  await expect(page.locator('[data-ui="connection-name"]')).toContainText('NanoGPT')
  await expectStoredModel(page, modelId)
  await openSettingsPanel(page)
  const picker = page.getByRole('region', { name: 'NanoGPT providers' })
  const one = picker.getByRole('checkbox', { name: 'Use One', exact: true })
  const two = picker.getByRole('checkbox', { name: 'Use Two', exact: true })
  const names = picker.locator('[data-ui="provider-picker-name"]')
  await expect(one).not.toBeChecked()
  await expect(two).not.toBeChecked()
  const autoZdr = picker.getByRole('radio', { name: 'Use Auto (ZDR)', exact: true })
  const autoAnonymized = picker.getByRole('radio', {
    name: 'Use Auto (Anonymized)',
    exact: true,
  })
  await expect(autoZdr).toBeChecked()
  await expect(autoZdr).toBeEnabled()
  const routeLock = picker.getByRole('img', { name: 'Zero data retention required', exact: true })
  const headerLock = page.getByRole('img', { name: 'NanoGPT requires zero retention' })
  await expect(routeLock).toBeVisible()
  const privateColor = await routeLock.evaluate((element) => getComputedStyle(element).color)
  await expect(headerLock).toHaveCSS('color', privateColor)
  await expect(headerLock).toHaveCSS('opacity', '1')
  await expect(picker.getByRole('listitem').filter({ hasText: 'Auto (ZDR)' })).toContainText(
    '$0.60/M in',
  )
  await expect(picker.getByRole('listitem').filter({ hasText: 'Auto (Anonymized)' })).toContainText(
    'tok/s (Auto)',
  )
  await autoAnonymized.check()
  const standardHeaderLock = page.getByRole('img', { name: 'NanoGPT standard routing' })
  await expect(standardHeaderLock).not.toHaveCSS('color', privateColor)
  await expect(picker.getByRole('checkbox', { name: 'Zero data retention' })).not.toBeChecked()
  await autoZdr.check()
  await expect(picker.getByRole('checkbox', { name: 'Zero data retention' })).toBeChecked()
  await expect(picker.getByRole('checkbox', { name: 'Use Other' })).toBeDisabled()
  await expect(picker.getByText('Web search', { exact: true })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Generation' }).click()
  await page
    .locator('[data-ui-section="hosted-tools"]')
    .getByRole('checkbox', { name: 'Web search' })
    .check()
  await page.getByRole('tab', { name: 'Prompts' }).click()
  await expect(page.locator('[data-control="prefill-capability-control"]')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Model' }).click()
  const composer = page.locator('[data-ui="composer-input"]')
  await composer.fill('Test NanoGPT routing')
  const releaseRouting = await holdIndexedDbStoreGate(page, ['chats'])
  try {
    await two.click()
    await one.click()
    await Promise.all([
      expect(one).toBeChecked(),
      expect(two).toBeChecked(),
      expect(autoAnonymized).not.toBeChecked(),
      expect(autoZdr).not.toBeChecked(),
      expect(names.nth(2)).toHaveText('One'),
    ])
    await picker.getByRole('radio', { name: 'Throughput' }).click()
    await expect(names.nth(2)).toHaveText('Two')
    await picker.getByRole('button', { name: 'Deselect low quant' }).click()
    await expect(one).not.toBeChecked()
    await autoZdr.click()
    await Promise.all([expect(one).not.toBeChecked(), expect(two).not.toBeChecked()])
    await picker.getByRole('button', { name: 'Select all', exact: true }).click()
    await composer.press('Enter')
    await expect(page.getByRole('button', { name: 'Cancel preparing' })).toBeVisible()
    await expect(one).toBeChecked()
    await expect(two).toBeChecked()
    await expect(autoZdr).not.toBeChecked()
    await expect(page.getByText('Configuration update is already in progress.')).toHaveCount(0)
    expect(posts).toHaveLength(0)
  } finally {
    await releaseRouting()
  }
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText('NanoGPT reply')
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({
    model: modelId,
    provider: { only: ['two', 'one'], order: ['two', 'one'], zdr: true },
    stream_options: { include_usage: true },
    web_search: { enabled: true },
  })
  expect(posts[0]).not.toHaveProperty('provider.sort')
  expect(noLoggingHeaders[0]).toBe('true')
  await switchConnectionThroughGui(page, 'OpenRouter')
  await expectStoredModel(page, modelId)
  await expect(
    page.locator('[data-ui="picker-row-id"]').filter({ hasText: fixedModel }),
  ).toHaveCount(0)
  await expect(page.locator('[data-ui="connection-profile-select"]')).not.toContainText(
    'Earlier connections',
  )
  const newChat = page.locator('[data-role="new-chat"]')
  const { profileId } = await readLatestChatSettings(page)
  const newChatHref = `#/new?connection=${encodeURIComponent(profileId)}`
  await expect(newChat).toHaveAttribute('href', newChatHref)
  const sourceUrl = page.url()
  const tab = await page.context().newPage()
  try {
    await tab.goto(new URL(newChatHref, sourceUrl).href, { waitUntil: 'domcontentloaded' })
    await tab.bringToFront()
    await openConnectionDetail(tab)
    await expect(tab.locator('[data-ui="connection-name"]')).toContainText('OpenRouter')
    expect(page.url()).toBe(sourceUrl)
  } finally {
    await tab.close()
    await page.bringToFront()
  }
  await switchConnectionThroughGui(page, 'NanoGPT')
  await expect(headerLock).toBeVisible()
  await expect(picker.getByRole('checkbox', { name: 'Use Two' })).toBeChecked()
  await page.locator('[data-ui="picker-row-pick"]').filter({ hasText: fixedModel }).click()
  await expect(picker.getByRole('checkbox', { name: 'Use Fixed provider' })).toBeDisabled()
  await expect(autoAnonymized).toBeChecked()
  await expect(standardHeaderLock).toBeVisible()
  await composer.fill('Test automatic anonymized routing')
  await composer.press('Enter')
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText('Anonymized reply')
  expect(posts[1]).toHaveProperty('model', fixedModel)
  expect(posts[1]).not.toHaveProperty('provider.zdr')
  expect(noLoggingHeaders[1]).toBeUndefined()
  await page.locator('[data-ui="picker-row-pick"]').filter({ hasText: autoModel }).click()
  const auto = picker.getByRole('radio', { name: 'Use Auto', exact: true })
  await Promise.all([
    expect(picker.locator('[data-ui="provider-picker-name"]')).toHaveText(['Auto']),
    expect(auto).toBeChecked(),
    expect(auto).toBeEnabled(),
    expect(routeLock).toBeVisible(),
    expect(headerLock).toHaveCSS('color', privateColor),
    expect(picker).toContainText('$2.00/M in'),
    expect(picker).toContainText('$7.00/M out'),
    expect(picker).toContainText('$0.40/M cache'),
    expect(picker).toContainText(`${initialAutoSpeed} tok/s`),
    expect(picker).toContainText('720 ms TTFT'),
  ])
  autoSpeed = refreshedAutoSpeed
  await picker.getByRole('button', { name: 'Reload providers' }).click()
  await expect(picker).toContainText(`${refreshedAutoSpeed} tok/s`)
  await expect(picker).not.toContainText(`${initialAutoSpeed} tok/s`)
  await expect(picker.getByRole('button', { name: 'Deselect all' })).toHaveCount(0)
  await page.locator('[data-ui="picker-row-pick"]').filter({ hasText: modelId }).click()
  await expect(autoZdr).toBeChecked()
  await expect(one).not.toBeChecked()
  await expect(two).not.toBeChecked()
})

test('reasoning follows router metadata and checked providers without fetching on edit or Send', async ({
  page,
}) => {
  const model = 'z-ai/glm-5.3'
  const posts: unknown[] = []
  const nanoProviderReads: string[] = []
  await page.context().route('https://openrouter.ai/api/v1/chat/completions', async (route) => {
    posts.push(route.request().postDataJSON())
    await route.fulfill({
      contentType: 'text/event-stream',
      body: buildSseBody([{ content: 'OpenRouter reasoning test' }, { finish: 'stop' }]),
    })
  })
  await page.context().route('https://openrouter.ai/api/v1/models*', async (route) => {
    if (new URL(route.request().url()).pathname !== '/api/v1/models') return route.fallback()
    await route.fulfill({
      json: {
        data: [
          {
            ...modelRow(model),
            reasoning: {
              supported_efforts: ['low', 'high', 'max'],
              default_effort: 'max',
              default_enabled: true,
              mandatory: true,
            },
          },
        ],
      },
    })
  })
  await page.context().route('https://openrouter.ai/api/v1/models/**/endpoints', async (route) => {
    await route.fulfill({
      json: {
        data: {
          id: model,
          endpoints: [
            {
              provider_name: 'OpenRouter test provider',
              tag: 'or-test',
              context_length: 200_000,
              supported_parameters: ['provider', 'reasoning_effort', 'max_tokens'],
              data_policy: {
                training: false,
                trainingOpenRouter: false,
                retainsPrompts: false,
                canPublish: false,
              },
            },
          ],
        },
      },
    })
  })
  await page.context().route('https://api.nano-gpt.com/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization,content-type,x-require-no-logging',
    }
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers })
      return
    }
    if (path === '/api/v1/models') {
      await route.fulfill({
        headers,
        json: { data: [{ ...modelRow(model), reasoning_efforts: ['low', 'high', 'max'] }] },
      })
    } else if (path === '/api/v1/chat/completions') {
      posts.push(route.request().postDataJSON())
      await route.fulfill({
        headers,
        contentType: 'text/event-stream',
        body: buildSseBody([{ content: 'NanoGPT reasoning test' }, { finish: 'stop' }]),
      })
    } else if (path.endsWith('/providers')) {
      nanoProviderReads.push(path)
      await route.fulfill({
        headers,
        json: {
          canonicalId: model,
          supportsProviderSelection: true,
          providers: [
            { provider: 'runinfra', displayName: 'RunInfra', efforts: ['low', 'high', 'max'] },
            { provider: 'sambanova', displayName: 'SambaNova', efforts: ['max'] },
          ].map(({ provider, displayName, efforts }) => ({
            provider,
            displayName,
            available: true,
            privacy: { classification: 'zdr' },
            features: { reasoningAlwaysOn: true, reasoningEfforts: efforts },
          })),
        },
      })
    } else {
      await route.fulfill({ headers, json: { data: [] } })
    }
  })
  await seedFirstRun(page, { model, disablePrivacyFilter: true })
  await openSettingsPanel(page)
  const tab = (name: string) => page.getByRole('tab', { name, exact: true }).click()
  const section = page.locator('[data-ui-section="reasoning"]')
  const option = (name: string) => section.getByRole('button', { name, exact: true })
  await tab('Generation')
  await expect(option('default (max)')).toBeVisible()
  await expect(option('off')).toHaveCount(0)
  await expect(option('enabled')).toHaveCount(0)
  await expect(option('budget')).toHaveCount(0)
  await expect(section.getByText('Summary output')).toHaveCount(0)
  await option('effort').click()
  await expect(option('high')).toBeVisible()
  await expect(option('low')).toBeVisible()
  await expect(option('medium')).toHaveCount(0)
  await option('low').click()
  await sendMessage(page, 'OpenRouter catalog reasoning test')
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText(
    'OpenRouter reasoning test',
  )
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ reasoning: { enabled: true, effort: 'low' } })
  expect(posts[0]).not.toHaveProperty('reasoning.max_tokens')

  await page.locator('[data-role="settings-pane-close"]').click()
  await addConnectionThroughGui(page, 'nanogpt', { key: 'test-nano', expectedName: 'NanoGPT' })
  await openSettingsPanel(page)
  const providers = page.getByRole('region', { name: 'NanoGPT providers' })
  await providers.getByRole('checkbox', { name: 'Use RunInfra' }).check()
  await providers.getByRole('checkbox', { name: 'Use SambaNova' }).check()
  await tab('Generation')
  await option('effort').click()
  await expect(option('high')).toBeVisible()
  await expect(option('low')).toBeVisible()
  await expect(option('max')).toBeVisible()
  await expect(option('budget')).toHaveCount(0)
  await option('low').click()
  await tab('Model')
  await providers.getByRole('checkbox', { name: 'Strict mode' }).check()
  await tab('Generation')
  await expect(option('max')).toBeVisible()
  await expect(option('low')).toHaveCount(0)
  await expect(option('high')).toHaveCount(0)
  await sendMessage(page, 'Strict reasoning test')
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText(
    'NanoGPT reasoning test',
  )
  expect(posts).toHaveLength(2)
  expect(posts[1]).toMatchObject({
    reasoning: { enabled: true, effort: 'max' },
    provider: { only: ['runinfra', 'sambanova'], require_parameters: true },
  })
  expect(posts[1]).not.toHaveProperty('reasoning.max_tokens')
  expect(nanoProviderReads).toEqual([`/api/models/${encodeURIComponent(model)}/providers`])
})

for (const gesture of ['Save', 'Shift-click'] as const) {
  test(`${gesture} overwrites an OpenRouter preset with a NanoGPT-only model and connection`, async ({
    page,
  }) => {
    const sharedModel = 'openai/gpt-5.4'
    const nanoOnly = 'test/nanogpt-preset-only'
    await page.context().route('https://api.nano-gpt.com/api/**', async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      await route.fulfill({
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'authorization,content-type',
        },
        json: {
          data: path === '/api/v1/models' ? [modelRow(sharedModel), modelRow(nanoOnly)] : [],
        },
      })
    })
    await seedFirstRun(page, { model: sharedModel })
    await openSettingsPanel(page)
    const breadcrumb = page.locator('[data-ui="preset-breadcrumb-button"]')
    const presetName = (await breadcrumb.locator('strong').textContent())?.trim()
    if (!presetName || presetName === 'none') throw new Error('Default preset missing')
    const openRouter = await readLatestChatSettings(page)
    await page.locator('[data-role="settings-pane-close"]').click()
    await addConnectionThroughGui(page, 'nanogpt', {
      key: 'test-nanogpt-key',
      expectedName: 'NanoGPT',
    })
    await openSettingsPanel(page)
    await expect(breadcrumb).toContainText(presetName)
    await expect(page.locator('[data-ui="preset-diverged"]')).toBeVisible()

    if (gesture === 'Save') {
      await pickModel(page, nanoOnly)
      await breadcrumb.click()
      await page.getByTitle('Save current settings to this preset', { exact: true }).click()
    } else {
      await page
        .locator('[data-ui="picker-row-pick"]')
        .filter({ hasText: nanoOnly })
        .click({
          modifiers: ['Shift'],
        })
    }
    await expect(page.locator('[data-ui="preset-diverged"]')).toHaveCount(0)
    await expectStoredModel(page, nanoOnly)
    const saved = await readLatestChatSettings(page)
    expect(saved.profileId).not.toBe(openRouter.profileId)

    await pickModel(page, sharedModel)
    await expectStoredModel(page, sharedModel)
    await page.reload()
    await openSettingsPanel(page)
    await breadcrumb.click()
    await page
      .locator('[data-ui="preset-breadcrumb-menu"]')
      .getByRole('button', { name: presetName, exact: true })
      .click()
    await expect(page.locator('[data-ui="preset-breadcrumb-menu"]')).toHaveCount(0)
    await expect.poll(() => readLatestChatSettings(page)).toEqual(saved)
    await openConnectionDetail(page)
    await expect(page.locator('[data-ui="connection-name"]')).toContainText('NanoGPT')
    await expect(page.locator('[data-ui="picker-row"][data-current="true"]')).toContainText(
      nanoOnly,
    )
  })
}

test('UI crosswalks Claude between OpenRouter and Anthropic in both directions', async ({
  page,
}) => {
  await seedFirstRun(page, { model: 'anthropic/claude-opus-4.6' })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  await expectNoUnavailableBanner(page)

  await addConnectionThroughGui(page, 'anthropic', {
    key: 'sk-ant-test',
    expectedName: 'Anthropic',
  })
  await expectStoredModel(page, 'claude-opus-4.6')
  await expectNoUnavailableBanner(page)

  await switchConnectionThroughGui(page, 'OpenRouter')
  await expectStoredModel(page, 'anthropic/claude-opus-4.6')
  await expectNoUnavailableBanner(page)
})

test('UI crosswalks Gemini between OpenRouter and Google in both directions', async ({ page }) => {
  await seedFirstRun(page, { model: 'google/gemini-3.1-pro-preview' })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  await expectNoUnavailableBanner(page)

  await addConnectionThroughGui(page, 'google', {
    key: 'AIza-test',
    expectedName: 'Google',
  })
  await expectStoredModel(page, 'models/gemini-3.1-pro-preview')
  await expectNoUnavailableBanner(page)

  await switchConnectionThroughGui(page, 'OpenRouter')
  await expectStoredModel(page, 'google/gemini-3.1-pro-preview')
  await expectNoUnavailableBanner(page)
})

test('UI crosswalks GPT between OpenRouter and OpenAI in both directions', async ({ page }) => {
  await seedFirstRun(page, { model: 'openai/gpt-5.4' })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  await expectNoUnavailableBanner(page)

  await addConnectionThroughGui(page, 'openai-compatible', {
    key: 'sk-test-openai',
    expectedName: 'OpenAI',
  })
  await expectStoredModel(page, 'gpt-5.4')
  await expectNoUnavailableBanner(page)

  await switchConnectionThroughGui(page, 'OpenRouter')
  await expectStoredModel(page, 'openai/gpt-5.4')
  await expectNoUnavailableBanner(page)
})

test('UI does not flash an unavailable warning while clearing a non-equivalent model', async ({
  page,
}) => {
  await seedFirstRun(page, { model: 'openai/gpt-5.4' })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  await expectNoUnavailableBanner(page)

  await startUnavailableWarningRecorder(page)
  await addConnectionThroughGui(page, 'anthropic', {
    key: 'sk-ant-test',
    expectedName: 'Anthropic',
  })
  await expectStoredModel(page, '')
  await expect(page.locator('[data-ui="notice-banner"][data-tone="info"]')).toContainText(
    'Pick a model for',
  )
  await expectNoRecordedUnavailableWarnings(page)
})

test('OpenRouter model switches show target-local privacy through pending and failed discovery', async ({
  browserName,
  expectRuntimeDiagnostic,
  page,
}) => {
  if (browserName === 'chromium') {
    expectRuntimeDiagnostic({
      category: 'console-other',
      source: 'console',
      level: 'error',
      message:
        '^Failed to load resource: the server responded with a status of 503 \\(Service Unavailable\\)$',
      count: 1,
    })
  }
  const oldModelId = 'openai/gpt-5.4'
  const newModelId = 'anthropic/claude-opus-4.6'
  const privacyGate = await mockOpenRouterRouting(page, newModelId)
  await seedFirstRun(page, {
    model: oldModelId,
    disablePrivacyFilter: false,
    corsProxyUrl: '/_or_scrape',
  })
  await createChatAndOpen(page)
  await openSettingsPanel(page)

  await expect(page.getByText('Old Model Provider', { exact: true })).toBeVisible()
  await expect(page.locator('[data-ui="picker-row"]').filter({ hasText: newModelId })).toBeVisible()
  const privacyBadge = page.locator('[data-ui="header-privacy-badge"]')
  let recorderStarted = false
  try {
    await startModelSwitchRecorder(page, newModelId)
    recorderStarted = true
    await pickModel(page, newModelId)
    await privacyGate.waitForRequest()
    await expectStoredModel(page, newModelId)
    await expect(page.locator('[data-ui="model-routing-dependent"]')).toHaveAttribute(
      'data-routing-presentation',
      'current',
    )
    const providerSection = page.locator('[data-ui-section="provider-picker"]')
    await expect(providerSection).toHaveAttribute('data-routing-presentation', 'current')
    await expect(providerSection).not.toHaveAttribute('inert', '')
    await expect(page.getByText('Old Model Provider', { exact: true })).toHaveCount(0)
    await expect(privacyBadge).toHaveAttribute('data-routing-presentation', 'current')
    await expect(privacyBadge.locator('[data-ui="icon-button"]')).toHaveAttribute(
      'data-privacy-tier',
      'unavailable',
    )
    expect(await readModelSwitchRecorder(page)).toMatchObject({
      staleProviderPublications: 0,
      modelOrderChanges: [],
      providerSectionDisconnected: false,
      providerListDisconnected: false,
      privacyBadgeDisconnected: false,
    })

    await privacyGate.fail()
    await expect(providerSection).toHaveAttribute('aria-busy', 'false')
    await expect(providerSection).toHaveAttribute('data-routing-presentation', 'current')
    await expect(page.getByText('Old Model Provider', { exact: true })).toHaveCount(0)
    await expect(page.getByText('New Model Provider', { exact: true })).toBeVisible()
    await privacyBadge.locator('[data-ui="icon-button"]').click()
    await expect(page.locator('[data-ui="header-privacy-popover"]')).not.toContainText(
      'Old Model Provider',
    )
    const record = await stopModelSwitchRecorder(page)
    recorderStarted = false
    expect(record).toMatchObject({
      staleProviderPublications: 0,
      modelOrderChanges: [],
      providerSectionDisconnected: false,
      providerListDisconnected: false,
      sameModelRow: true,
      sameProviderSection: true,
      sameProviderList: true,
      privacyBadgeDisconnected: false,
      samePrivacyBadge: true,
    })
    expect(Math.abs(record.modelRowTopDelta)).toBeLessThan(1)
  } finally {
    await privacyGate.fail()
    if (recorderStarted) await stopModelSwitchRecorder(page).catch(() => undefined)
  }
})

test('OpenRouter Send skips routine endpoint refresh and keeps the per-model privacy deadline', async ({
  page,
}) => {
  const modelId = 'anthropic/claude-opus-4.6'
  const posts: unknown[] = []
  await mockOpenRouterRouting(page, '')
  await page.route('**/chat/completions', async (route) => {
    posts.push(route.request().postDataJSON())
    await route.fulfill({
      contentType: 'text/event-stream',
      body: buildSseBody([{ content: `Reply ${posts.length}` }, { finish: 'stop' }]),
    })
  })
  await seedFirstRun(page, {
    model: modelId,
    disablePrivacyFilter: false,
    corsProxyUrl: '/_or_scrape',
  })
  await openSettingsPanel(page)
  await expect(page.locator('[data-ui="header-privacy-badge"] button')).toHaveAttribute(
    'data-privacy-tier',
    'green',
  )
  const initialTime = await page.evaluate(() => Date.now())
  await page.clock.setFixedTime(initialTime + 10 * 60 * 1000)
  let releaseEndpoints!: () => void
  const endpointsHeld = new Promise<void>((resolve) => {
    releaseEndpoints = resolve
  })
  const endpointPattern = 'https://openrouter.ai/api/v1/models/**/endpoints'
  const pendingEndpoints = page.waitForRequest(endpointPattern)
  await page.route(endpointPattern, async (route) => {
    await endpointsHeld
    await route.fallback()
  })
  const composer = page.locator('[data-ui="composer-input"]')
  try {
    await page.getByRole('button', { name: 'Reload providers' }).click()
    await pendingEndpoints
    await composer.fill('Send while endpoints refresh')
    await composer.press('Enter')
    await expect(page.locator('[data-ui="message-body"]').last()).toContainText('Reply 1')
  } finally {
    releaseEndpoints()
  }
  await expect(page.locator('[data-ui-section="provider-picker"]')).toHaveAttribute(
    'aria-busy',
    'false',
  )
  expect(posts[0]).toMatchObject({ model: modelId, provider: { data_collection: 'deny' } })

  await page.clock.setFixedTime(initialTime + 25 * 60 * 60 * 1000)
  let releasePrivacy!: () => void
  const privacyHeld = new Promise<void>((resolve) => {
    releasePrivacy = resolve
  })
  const privacyPattern = `**/_or_scrape/**/${modelId}/providers`
  const pendingPrivacy = page.waitForRequest(privacyPattern)
  await page.route(privacyPattern, async (route) => {
    await privacyHeld
    await route.fallback()
  })
  try {
    await sendMessage(page, 'Refresh expired privacy for this model', 'enter')
    await pendingPrivacy
    expect(posts).toHaveLength(1)
  } finally {
    releasePrivacy()
  }
  await expect(page.locator('[data-ui="message-body"]').last()).toContainText('Reply 2')
  expect(posts[1]).toMatchObject({ model: modelId, provider: { data_collection: 'deny' } })
})

test('a failed OpenRouter reload retains stale rows, stays settled across remount, and retries manually', async ({
  browserName,
  expectRuntimeDiagnostic,
  page,
}) => {
  if (browserName === 'chromium') {
    expectRuntimeDiagnostic({
      category: 'console-other',
      source: 'console',
      level: 'error',
      message:
        '^Failed to load resource: the server responded with a status of 503 \\(Service Unavailable\\)$',
      count: 1,
    })
  }
  const staleModelId = 'test/stale-catalog-model'
  const recoveredModelId = 'test/recovered-catalog-model'
  let response: 'initial' | 'failed' | 'recovered' = 'initial'
  let modelRequestCount = 0
  await page.context().route('https://openrouter.ai/api/v1/models*', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/api/v1/models') {
      await route.fallback()
      return
    }
    modelRequestCount += 1
    if (response === 'failed') {
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data:
          response === 'initial'
            ? [modelRow(staleModelId)]
            : [modelRow(staleModelId), modelRow(recoveredModelId)],
      }),
    })
  })

  await seedFirstRun(page, { model: staleModelId })
  await createChatAndOpen(page)
  await openSettingsPanel(page)
  const picker = page.locator('[data-ui="model-picker"]')
  const staleRow = picker.locator('[data-ui="picker-row"]').filter({ hasText: staleModelId })
  await expect(staleRow).toBeVisible()
  await expect(picker.getByText('Loading…', { exact: true })).toHaveCount(0)

  await page.evaluate((modelId) => {
    type RecorderWindow = Window & {
      __catalogRefreshRecorder?: {
        observer: MutationObserver
        blankPublications: number
        list: Element
        row: Element
      }
    }
    const picker = document.querySelector('[data-ui="model-picker"]')
    const list = picker?.querySelector('[data-ui="model-picker-list"]')
    const row = [...(picker?.querySelectorAll('[data-ui="picker-row"]') ?? [])].find(
      (candidate) =>
        candidate.querySelector('[data-ui="picker-row-id"]')?.textContent.trim() === modelId,
    )
    if (!picker || !list || !row) throw new Error('CatalogRefreshRecorderTargetMissing')
    const record = {
      observer: null as unknown as MutationObserver,
      blankPublications: 0,
      list,
      row,
    }
    const sample = () => {
      if (
        !record.list.isConnected ||
        !record.row.isConnected ||
        !picker.querySelector('[data-ui="picker-row"]') ||
        picker.textContent.includes('Loading…')
      ) {
        record.blankPublications += 1
      }
    }
    record.observer = new MutationObserver(sample)
    record.observer.observe(picker, { attributes: true, childList: true, subtree: true })
    ;(window as RecorderWindow).__catalogRefreshRecorder = record
    sample()
  }, staleModelId)

  response = 'failed'
  const failedRequest = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === '/api/v1/models' && candidate.status() === 503,
  )
  await page.getByRole('button', { name: 'Reload models' }).click()
  await failedRequest
  await expect(picker).toHaveAttribute('aria-busy', 'false')
  await expect(staleRow).toBeVisible()
  await expect(picker.getByText('Loading…', { exact: true })).toHaveCount(0)
  const refreshRecord = await page.evaluate(() => {
    const record = (
      window as Window & {
        __catalogRefreshRecorder?: {
          observer: MutationObserver
          blankPublications: number
          list: Element
          row: Element
        }
      }
    ).__catalogRefreshRecorder
    if (!record) throw new Error('CatalogRefreshRecorderMissing')
    record.observer.disconnect()
    return {
      blankPublications: record.blankPublications,
      sameList: record.list === document.querySelector('[data-ui="model-picker-list"]'),
      sameRow:
        record.row ===
        [...document.querySelectorAll('[data-ui="picker-row"]')].find(
          (candidate) =>
            candidate.querySelector('[data-ui="picker-row-id"]')?.textContent.trim() ===
            'test/stale-catalog-model',
        ),
    }
  })
  expect(refreshRecord).toEqual({ blankPublications: 0, sameList: true, sameRow: true })

  const requestsAfterFailure = modelRequestCount
  await page.locator('[data-role="settings-pane-close"]').click()
  await expect(page.locator('[data-ui="chat-model-panel"]')).toHaveCount(0)
  await openSettingsPanel(page)
  await expect(staleRow).toBeVisible()
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
  expect(modelRequestCount).toBe(requestsAfterFailure)

  response = 'recovered'
  const recoveredRequest = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === '/api/v1/models' && candidate.status() === 200,
  )
  await page.getByRole('button', { name: 'Reload models' }).click()
  await recoveredRequest
  const recoveredRow = picker
    .locator('[data-ui="picker-row"]')
    .filter({ hasText: recoveredModelId })
  await expect(recoveredRow).toBeVisible()
  await expect(staleRow).toBeVisible()
  await expect(picker).toHaveAttribute('aria-busy', 'false')
  await expect(picker.getByText('Loading…', { exact: true })).toHaveCount(0)
})

async function mockModelLists(page: Page): Promise<void> {
  await page.context().route('https://openrouter.ai/api/v1/models*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          modelRow('anthropic/claude-opus-4.6'),
          modelRow('google/gemini-3.1-pro-preview'),
          modelRow('openai/gpt-5.4'),
        ],
      }),
    })
  })
  await page.context().route('https://api.anthropic.com/v1/models*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    })
  })
  await page
    .context()
    .route('https://generativelanguage.googleapis.com/v1beta/openai/models*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            { id: 'models/gemini-3.1-pro-preview', object: 'model', created: 0 },
            { id: 'models/gemini-3.1-flash-lite-preview', object: 'model', created: 0 },
          ],
        }),
      })
    })
  await page.context().route('https://api.openai.com/v1/models*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          { id: 'gpt-5.4', object: 'model', created: 0 },
          { id: 'gpt-4o', object: 'model', created: 0 },
        ],
      }),
    })
  })
}

async function mockOpenRouterRouting(
  page: Page,
  delayedPrivacyModelId: string,
): Promise<{ waitForRequest(): Promise<void>; fail(): Promise<void> }> {
  let markRequested: () => void = () => undefined
  const requested = new Promise<void>((resolve) => {
    markRequested = resolve
  })
  let releaseFailure: () => void = () => undefined
  const failed = new Promise<void>((resolve) => {
    releaseFailure = resolve
  })
  await page.context().route('https://openrouter.ai/api/v1/models/**/endpoints', async (route) => {
    const path = new URL(route.request().url()).pathname
    const modelId = decodeURIComponent(
      path.slice('/api/v1/models/'.length, path.length - '/endpoints'.length),
    )
    const providerName = modelId === 'openai/gpt-5.4' ? 'Old Model Provider' : 'New Model Provider'
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          id: modelId,
          name: modelId,
          context_length: 200_000,
          architecture: {
            input_modalities: ['text'],
            output_modalities: ['text'],
            tokenizer: 'unknown',
          },
          endpoints: [
            {
              provider_name: providerName,
              provider_slug: providerName.toLowerCase().replaceAll(' ', '-'),
              supported_parameters: ['provider', 'max_tokens'],
              context_length: 200_000,
              max_prompt_tokens: 190_000,
              max_completion_tokens: 10_000,
              pricing: { prompt: '0.000001', completion: '0.000002' },
            },
          ],
        },
      }),
    })
  })
  await page.context().route('**/_or_scrape/**', async (route) => {
    if (new URL(route.request().url()).pathname.endsWith(`/${delayedPrivacyModelId}/providers`)) {
      markRequested()
      await failed
      await route.fulfill({ status: 503, contentType: 'text/plain', body: 'offline' })
      return
    }
    const providerRows = ['Old Model Provider', 'New Model Provider'].map((provider_name) => ({
      provider_name,
      data_policy: {
        training: false,
        trainingOpenRouter: false,
        retainsPrompts: false,
        canPublish: false,
        termsOfServiceURL: '',
        privacyPolicyURL: '',
      },
    }))
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { providers: providerRows } },
      })}</script>`,
    })
  })
  return {
    waitForRequest: () => requested,
    fail: async () => {
      releaseFailure()
    },
  }
}

async function pickModel(page: Page, modelId: string): Promise<void> {
  await page.locator('[data-ui="picker-row-pick"]').filter({ hasText: modelId }).first().click()
  await expect(page.locator(`[data-ui="picker-row"][data-current="true"]`)).toContainText(modelId)
}

type ModelSwitchRecord = {
  blankRoutingPublications: number
  staleProviderPublications: number
  modelOrderChanges: string[]
  providerSectionDisconnected: boolean
  providerListDisconnected: boolean
  privacyBadgeDisconnected: boolean
  sameModelRow: boolean
  sameProviderSection: boolean
  sameProviderList: boolean
  samePrivacyBadge: boolean
  modelRowTopDelta: number
}

async function startModelSwitchRecorder(page: Page, modelId: string): Promise<void> {
  await page.evaluate((nextModelId) => {
    type Recorder = ModelSwitchRecord & {
      initialModelOrder: string
      initialModelRow: Element
      initialModelRowTop: number
      initialProviderSection: Element
      initialProviderList: Element
      initialPrivacyBadge: Element
      observer: MutationObserver
      summarize: () => ModelSwitchRecord
    }
    type RecorderWindow = Window & { __modelSwitchRecorder?: Recorder }
    const modelRows = () =>
      [...document.querySelectorAll('[data-ui="picker-row"]')]
        .map((row) => row.querySelector('[data-ui="picker-row-id"]')?.textContent.trim() ?? '')
        .join('|')
    const initialModelRow = [...document.querySelectorAll('[data-ui="picker-row"]')].find(
      (row) => row.querySelector('[data-ui="picker-row-id"]')?.textContent.trim() === nextModelId,
    )
    const initialProviderSection = document.querySelector('[data-ui-section="provider-picker"]')
    const initialProviderList = initialProviderSection?.querySelector(
      '[data-ui="provider-picker-list"]',
    )
    const initialPrivacyBadge = document.querySelector('[data-ui="header-privacy-badge"]')
    if (
      !initialModelRow ||
      !initialProviderSection ||
      !initialProviderList ||
      !initialPrivacyBadge
    ) {
      throw new Error('ModelSwitchRecorderTargetMissing')
    }
    const record = {
      blankRoutingPublications: 0,
      staleProviderPublications: 0,
      modelOrderChanges: [] as string[],
      providerSectionDisconnected: false,
      providerListDisconnected: false,
      privacyBadgeDisconnected: false,
      sameModelRow: true,
      sameProviderSection: true,
      sameProviderList: true,
      samePrivacyBadge: true,
      modelRowTopDelta: 0,
      initialModelOrder: modelRows(),
      initialModelRow,
      initialModelRowTop: initialModelRow.getBoundingClientRect().top,
      initialProviderSection,
      initialProviderList,
      initialPrivacyBadge,
      observer: null as unknown as MutationObserver,
      summarize: null as unknown as () => ModelSwitchRecord,
    }
    const sample = () => {
      const providerSection = document.querySelector('[data-ui-section="provider-picker"]')
      const providerList = providerSection?.querySelector('[data-ui="provider-picker-list"]')
      const currentModel = document.querySelector('[data-ui="picker-row"][data-current="true"]')
      if (
        currentModel?.textContent.includes(nextModelId) &&
        providerList?.textContent.includes('Old Model Provider')
      ) {
        record.staleProviderPublications += 1
      }
      const order = modelRows()
      if (order !== record.initialModelOrder && !record.modelOrderChanges.includes(order)) {
        record.modelOrderChanges.push(order)
      }
      if (!record.initialProviderSection.isConnected) record.providerSectionDisconnected = true
      if (!record.initialProviderList.isConnected) record.providerListDisconnected = true
      if (!record.initialPrivacyBadge.isConnected) record.privacyBadgeDisconnected = true
      if (
        !providerSection ||
        !providerList ||
        providerList.children.length === 0 ||
        providerSection.textContent.includes('Loading…')
      ) {
        record.blankRoutingPublications += 1
      }
    }
    record.observer = new MutationObserver(sample)
    record.observer.observe(
      document.querySelector('[data-ui="chat-model-panel"]') ?? document.body,
      {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      },
    )
    record.summarize = () => {
      const currentModelRow = document.querySelector('[data-ui="picker-row"][data-current="true"]')
      const currentProviderSection = document.querySelector('[data-ui-section="provider-picker"]')
      const currentProviderList = currentProviderSection?.querySelector(
        '[data-ui="provider-picker-list"]',
      )
      const currentPrivacyBadge = document.querySelector('[data-ui="header-privacy-badge"]')
      return {
        blankRoutingPublications: record.blankRoutingPublications,
        staleProviderPublications: record.staleProviderPublications,
        modelOrderChanges: [...record.modelOrderChanges],
        providerSectionDisconnected: record.providerSectionDisconnected,
        providerListDisconnected: record.providerListDisconnected,
        privacyBadgeDisconnected: record.privacyBadgeDisconnected,
        sameModelRow: currentModelRow === record.initialModelRow,
        sameProviderSection: currentProviderSection === record.initialProviderSection,
        sameProviderList: currentProviderList === record.initialProviderList,
        samePrivacyBadge: currentPrivacyBadge === record.initialPrivacyBadge,
        modelRowTopDelta:
          (currentModelRow?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY) -
          record.initialModelRowTop,
      }
    }
    ;(window as RecorderWindow).__modelSwitchRecorder = record
    sample()
  }, modelId)
}

async function readModelSwitchRecorder(page: Page): Promise<ModelSwitchRecord> {
  return page.evaluate(() => {
    const record = (
      window as Window & { __modelSwitchRecorder?: { summarize: () => ModelSwitchRecord } }
    ).__modelSwitchRecorder
    if (!record) throw new Error('ModelSwitchRecorderMissing')
    return record.summarize()
  })
}

async function stopModelSwitchRecorder(page: Page): Promise<ModelSwitchRecord> {
  return page.evaluate(() => {
    const stored = (
      window as Window & {
        __modelSwitchRecorder?: {
          observer: MutationObserver
          summarize: () => ModelSwitchRecord
        }
      }
    ).__modelSwitchRecorder
    if (!stored) throw new Error('ModelSwitchRecorderMissing')
    const record = stored.summarize()
    stored.observer.disconnect()
    delete (
      window as Window & {
        __modelSwitchRecorder?: unknown
      }
    ).__modelSwitchRecorder
    return record
  })
}

function modelRow(id: string): Record<string, unknown> {
  return {
    id,
    name: id,
    context_length: 200000,
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: id.includes('gpt') ? 'o200k_base' : 'unknown',
    },
    supported_parameters: ['provider', 'max_tokens'],
  }
}

async function openSettingsPanel(page: Page): Promise<void> {
  const panel = page.locator('[data-ui="chat-model-panel"]')
  if ((await panel.count()) === 0) {
    await page.locator('[data-role="settings-cog"]').click()
  }
  await expect(panel).toBeVisible()
  await page.getByRole('tab', { name: 'Model' }).click()
}

async function expectNoUnavailableBanner(page: Page): Promise<void> {
  await openSettingsPanel(page)
  await expect(page.locator('[data-ui="notice-banner"][data-tone="warning"]')).toHaveCount(0)
}

async function startUnavailableWarningRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    type RecorderWindow = Window & {
      __providerCrosswalkWarnings?: string[]
      __providerCrosswalkObserver?: MutationObserver
    }
    const w = window as RecorderWindow
    const warnings: string[] = []
    w.__providerCrosswalkWarnings = warnings
    w.__providerCrosswalkObserver?.disconnect()
    const record = () => {
      for (const el of document.querySelectorAll(
        '[data-ui="notice-banner"][data-tone="warning"]',
      )) {
        const text = el.textContent.trim()
        if (text.includes("isn't served")) warnings.push(text)
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    w.__providerCrosswalkObserver = observer
    record()
  })
}

async function expectNoRecordedUnavailableWarnings(page: Page): Promise<void> {
  const warnings = await page.evaluate(() => {
    type RecorderWindow = Window & {
      __providerCrosswalkWarnings?: string[]
      __providerCrosswalkObserver?: MutationObserver
    }
    const w = window as RecorderWindow
    w.__providerCrosswalkObserver?.disconnect()
    return w.__providerCrosswalkWarnings ?? []
  })
  expect(warnings).toEqual([])
}

async function addConnectionThroughGui(
  page: Page,
  kind: 'anthropic' | 'google' | 'openai-compatible' | 'nanogpt',
  opts: { key: string; expectedName: string },
): Promise<void> {
  await openConnectionDetail(page)
  await page.locator('[data-ui="connection-new"]').click()
  await page.locator('[data-ui="connection-setup-kind"]').selectOption(kind)
  await page.locator('[data-ui="connection-setup-key"]').fill(opts.key)
  await page.locator('[data-ui="connection-setup-submit"]').click()
  await page.locator('[data-ui="connection-setup-modal"]').waitFor({ state: 'detached' })
  await expect(page.locator('[data-ui="connection-name"]')).toContainText(opts.expectedName)
}

async function switchConnectionThroughGui(page: Page, profileName: string): Promise<void> {
  await openConnectionDetail(page)
  const select = page.locator('[data-ui="connection-profile-select"]')
  const profileId = await select
    .locator('option')
    .filter({ hasText: profileName })
    .getAttribute('value')
  if (!profileId) throw new Error(`ConnectionProfileOptionMissing:${profileName}`)
  await select.selectOption({ label: profileName })
  await expect(select).toHaveValue(profileId)
  await expect(page.locator('[data-ui="connection-name"]')).toContainText(profileName)
  await expect(select).toHaveAttribute('data-state', 'settled')
  await expect(page.locator('[data-ui="connection-switch-error"]')).toHaveCount(0)
}

async function openConnectionDetail(page: Page): Promise<void> {
  const detailAction = page.locator('[data-ui="connection-new"]')
  if (await detailAction.isVisible()) return
  const row = page.locator('[data-ui="connection-row"]')
  if ((await row.count()) === 0) {
    await page.locator('[data-ui="connection-provider-button"]').click()
    await expect(row).toBeVisible()
  }
  if ((await row.getAttribute('aria-expanded')) !== 'true') {
    await row.click()
  }
  await expect(detailAction).toBeVisible()
}

async function expectStoredModel(page: Page, expected: string): Promise<void> {
  await expect
    .poll(async () => {
      const settings = await readLatestChatSettings(page)
      return settings.model
    })
    .toBe(expected)
}

async function readLatestChatSettings(page: Page): Promise<{ model: string; profileId: string }> {
  const chatId = await firstChatId(page)
  const row = (await readChatRow(page, chatId)) as {
    settings?: { model?: string; profileId?: string }
  }
  const settings = row.settings ?? {}
  return { model: settings.model ?? '', profileId: settings.profileId ?? '' }
}
