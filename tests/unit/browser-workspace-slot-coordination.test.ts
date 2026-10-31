import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __resetBrowserWorkspaceSlotCoordinatorForTests,
  acquireBrowserWorkspaceSlotLease,
  awaitBrowserWorkspaceSlotCoordinatorIdle,
  type BrowserWorkspaceSlotLeaseHandle,
  browserWorkspaceSlotSwitchingSupported,
  disposeBrowserWorkspaceSlotCoordinator,
  installBrowserWorkspaceSlotCoordinator as installSlotCoordinator,
  releaseBrowserWorkspaceSlotLease,
  tryWithBrowserWorkspaceSelectionGate,
  withBrowserWorkspaceSelectionGate,
  withBrowserWorkspaceSlotOperation,
  withBrowserWorkspaceSlotRound,
  withExclusiveBrowserWorkspaceSlots,
} from '../../src/store/browser-workspace-slot-coordination'
import { TestWebLockManager } from '../helpers/web-locks'

const originalBroadcastChannel = globalThis.BroadcastChannel
const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
let activeSlotLease: BrowserWorkspaceSlotLeaseHandle | null = null

function installBrowserWorkspaceSlotCoordinator(
  lifecycle: Omit<
    Parameters<typeof installSlotCoordinator>[0],
    'validateQuiesce' | 'foregroundDemandSignal' | 'preemptMaintenance'
  >,
) {
  return installSlotCoordinator({
    foregroundDemandSignal: () => new AbortController().signal,
    preemptMaintenance: () => undefined,
    validateQuiesce: async () => true,
    ...lifecycle,
  })
}

class ImmediateLockManager {
  private readonly rounds = new Map<
    string,
    { readonly finished: Promise<void>; readonly release: () => void }
  >()

  holdRound(id: string): () => void {
    const name = `natter:workspace-slot-round:${id}`
    if (this.rounds.has(name)) throw new Error('RoundAlreadyHeld')
    let finish!: () => void
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    const release = () => {
      this.rounds.delete(name)
      finish()
    }
    this.rounds.set(name, { finished, release })
    return release
  }

  releaseRounds(): void {
    for (const round of this.rounds.values()) round.release()
  }

  request<T>(
    name: string,
    options: { mode: 'shared' | 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: Lock | null) => Promise<T> | T,
  ): Promise<T> {
    if (options.ifAvailable && options.signal) {
      throw new DOMException('signal and ifAvailable cannot be combined', 'NotSupportedError')
    }
    if (!name.startsWith('natter:workspace-slot-round:')) {
      return Promise.resolve(callback({ name, mode: options.mode }))
    }
    if (options.signal?.aborted) return Promise.reject(options.signal.reason)
    const held = this.rounds.get(name)
    if (options.ifAvailable)
      return Promise.resolve(callback(held ? null : { name, mode: options.mode }))
    if (options.mode === 'exclusive') {
      const release = this.holdRound(name.slice('natter:workspace-slot-round:'.length))
      return Promise.resolve()
        .then(() => callback({ name, mode: options.mode }))
        .finally(release)
    }
    if (!held) return Promise.resolve(callback({ name, mode: options.mode }))
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(options.signal?.reason)
      options.signal?.addEventListener('abort', abort, { once: true })
      void held.finished.then(() => {
        options.signal?.removeEventListener('abort', abort)
        resolve()
      })
    }).then(() => callback({ name, mode: options.mode }))
  }
}

let roundManager: ImmediateLockManager

class SerialLockManager {
  readonly requested: string[] = []
  private gateBusy = false
  private readonly gateQueue: Array<() => void> = []

  request<T>(
    name: string,
    options: { mode: 'shared' | 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: Lock) => Promise<T> | T,
  ): Promise<T> {
    this.requested.push(name)
    if (name !== 'natter:workspace-slot-selection:v1') {
      return Promise.resolve(callback({ name, mode: options.mode }))
    }
    let acquired = false
    return new Promise<void>((resolve, reject) => {
      const enter = () => {
        if (options.signal?.aborted) {
          reject(options.signal.reason)
          return
        }
        acquired = true
        options.signal?.removeEventListener('abort', abort)
        this.gateBusy = true
        resolve()
      }
      const abort = () => {
        if (acquired) return
        const index = this.gateQueue.indexOf(enter)
        if (index >= 0) this.gateQueue.splice(index, 1)
        reject(options.signal?.reason)
      }
      if (options.signal?.aborted) {
        reject(options.signal.reason)
        return
      }
      options.signal?.addEventListener('abort', abort, { once: true })
      if (this.gateBusy) this.gateQueue.push(enter)
      else enter()
    })
      .then(() => callback({ name, mode: options.mode }))
      .finally(() => {
        if (!acquired) return
        this.gateBusy = false
        this.gateQueue.shift()?.()
      })
  }
}

class FairSelectionLockManager {
  readonly requested: Array<{ readonly name: string; readonly mode: 'shared' | 'exclusive' }> = []
  private activeExclusive = false
  private activeShared = 0
  private readonly queue: Array<{
    readonly mode: 'shared' | 'exclusive'
    readonly enter: () => void
  }> = []

  request<T>(
    name: string,
    options: { mode: 'shared' | 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: Lock | null) => Promise<T> | T,
  ): Promise<T> {
    this.requested.push({ name, mode: options.mode })
    if (name !== 'natter:workspace-slot-selection:v1') {
      return Promise.resolve(callback({ name, mode: options.mode }))
    }
    if (options.ifAvailable) {
      const available =
        this.queue.length === 0 &&
        !this.activeExclusive &&
        (options.mode === 'shared' || this.activeShared === 0)
      return Promise.resolve(callback(available ? { name, mode: options.mode } : null))
    }
    return new Promise<void>((resolve, reject) => {
      const queued = {
        mode: options.mode,
        enter: () => {
          if (options.signal?.aborted) {
            reject(options.signal.reason)
            return
          }
          options.signal?.removeEventListener('abort', abort)
          if (options.mode === 'exclusive') this.activeExclusive = true
          else this.activeShared += 1
          resolve()
        },
      }
      const abort = () => {
        const index = this.queue.indexOf(queued)
        if (index >= 0) this.queue.splice(index, 1)
        reject(options.signal?.reason)
      }
      if (options.signal?.aborted) {
        reject(options.signal.reason)
        return
      }
      options.signal?.addEventListener('abort', abort, { once: true })
      this.queue.push(queued)
      this.drain()
    })
      .then(() => callback({ name, mode: options.mode }))
      .finally(() => {
        if (options.mode === 'exclusive') this.activeExclusive = false
        else this.activeShared -= 1
        this.drain()
      })
  }

  private drain(): void {
    if (this.activeExclusive || this.queue.length === 0) return
    const first = this.queue[0]
    if (!first) return
    if (first.mode === 'exclusive') {
      if (this.activeShared > 0) return
      this.queue.shift()?.enter()
      return
    }
    while (this.queue[0]?.mode === 'shared') {
      this.queue.shift()?.enter()
    }
  }
}

class FakeBroadcastChannel extends EventTarget {
  static instances: FakeBroadcastChannel[] = []
  readonly name: string

  constructor(name: string) {
    super()
    this.name = name
    FakeBroadcastChannel.instances.push(this)
  }

  close(): void {}

  readonly messages: unknown[] = []

  postMessage(message: unknown): void {
    this.messages.push(message)
  }

  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

describe('browser workspace slot coordination', () => {
  it.each([new DOMException('selection cancelled', 'AbortError'), { caller: 'test' }, null])(
    'preserves exact cancellation and callback rejection through selection: %s',
    async (reason: unknown) => {
      const signal = AbortSignal.abort(reason)
      const start = vi.fn(async () => undefined)
      await expect(withBrowserWorkspaceSelectionGate(start, signal)).rejects.toBe(reason)
      await expect(tryWithBrowserWorkspaceSelectionGate(start, signal)).rejects.toBe(reason)
      expect(start).not.toHaveBeenCalled()
      await expect(
        tryWithBrowserWorkspaceSelectionGate(async () => {
          throw reason
        }),
      ).rejects.toBe(reason)
    },
  )

  beforeEach(() => {
    __resetBrowserWorkspaceSlotCoordinatorForTests()
    activeSlotLease = null
    FakeBroadcastChannel.instances = []
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: FakeBroadcastChannel,
    })
    roundManager = new ImmediateLockManager()
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: roundManager,
    })
  })

  afterEach(async () => {
    roundManager.releaseRounds()
    if (activeSlotLease) await releaseBrowserWorkspaceSlotLease(activeSlotLease)
    activeSlotLease = null
    __resetBrowserWorkspaceSlotCoordinatorForTests()
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: originalBroadcastChannel,
    })
    if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
    else Reflect.deleteProperty(navigator, 'locks')
    vi.restoreAllMocks()
  })

  it('routes foreground demand only to the exact owned replacement round', async () => {
    const preemptMaintenance = vi.fn()
    installSlotCoordinator({
      foregroundDemandSignal: () => new AbortController().signal,
      preemptMaintenance,
      validateQuiesce: async () => true,
      reconcile: async () => undefined,
    })
    const transition = {
      nonce: 'owned-replacement',
      sourceDatabaseName: 'natter' as const,
      destinationDatabaseName: 'natter-workspace-a' as const,
    }
    const channel = FakeBroadcastChannel.instances[0]
    if (!channel) throw new Error('slot channel missing')
    let previousRound: unknown
    for (let index = 0; index < 2; index += 1) {
      await withBrowserWorkspaceSlotRound(transition, async (quiesce) => {
        quiesce()
        const current = channel.messages.at(-1) as typeof transition & { roundId: string }
        channel.receive({ ...current, kind: 'foreground-demand', senderId: 'peer', nonce: 'old' })
        channel.receive({
          ...current,
          kind: 'foreground-demand',
          senderId: 'peer',
          roundId: 'old-round',
        })
        if (previousRound) channel.receive(previousRound)
        expect(preemptMaintenance).toHaveBeenCalledTimes(index)
        const demand = { ...current, kind: 'foreground-demand', senderId: 'peer' }
        channel.receive(demand)
        expect(preemptMaintenance).toHaveBeenCalledTimes(index + 1)
        previousRound = demand
      })
      channel.receive(previousRound)
      expect(preemptMaintenance).toHaveBeenCalledTimes(index + 1)
    }
  })

  it.each(['granted', 'cancelled', 'disposed'] as const)(
    'scopes opening demand to its pending admission until %s',
    async (terminal) => {
      const locks = new TestWebLockManager()
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
      const owner = installBrowserWorkspaceSlotCoordinator({ reconcile: async () => undefined })
      const channel = FakeBroadcastChannel.instances[0]
      if (!channel) throw new Error('slot channel missing')
      let release!: () => void
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      const holder = locks.request(
        'natter:workspace-slot:natter',
        { mode: 'exclusive' },
        () => hold,
      )
      const controller = new AbortController()
      const opening = withBrowserWorkspaceSlotOperation(
        'natter',
        {
          kind: 'transient-probe',
          run: async () => 'opened',
        },
        controller.signal,
      )
      void opening.catch(() => undefined)
      const request = channel.messages.at(-1) as { requestId: string; senderId: string }
      const reply = {
        kind: 'access-blocked',
        senderId: 'peer',
        recipientId: request.senderId,
        requestId: request.requestId,
        roundId: 'current-round',
        nonce: 'replacement',
        sourceDatabaseName: 'natter',
        destinationDatabaseName: 'natter-workspace-a',
      }
      const demands = () =>
        channel.messages.filter(
          (message) => (message as { kind: string }).kind === 'foreground-demand',
        )
      try {
        channel.receive({ ...reply, requestId: 'other-request' })
        channel.receive({ ...reply, recipientId: 'other-tab' })
        channel.receive({ ...reply, sourceDatabaseName: 'natter-workspace-b' })
        expect(demands()).toHaveLength(0)
        channel.receive(reply)
        expect(demands()).toEqual([
          expect.objectContaining({ roundId: 'current-round', nonce: 'replacement' }),
        ])
        channel.receive({ ...reply, kind: 'quiesce', roundId: 'next-round' })
        expect(demands()).toHaveLength(1)
        if (terminal === 'granted') {
          release()
          await expect(opening).resolves.toBe('opened')
        } else if (terminal === 'cancelled') {
          controller.abort(new Error('OpeningCancelled'))
          await expect(opening).rejects.toThrow('OpeningCancelled')
        } else {
          disposeBrowserWorkspaceSlotCoordinator(owner)
          await expect(opening).rejects.toThrow('BrowserWorkspaceSlotCoordinatorDisposed')
        }
        channel.receive(reply)
        channel.receive({ ...reply, kind: 'quiesce', roundId: 'late-round' })
        expect(demands()).toHaveLength(1)
      } finally {
        release()
        await holder
        await opening.catch(() => undefined)
        await awaitBrowserWorkspaceSlotCoordinatorIdle(owner)
        disposeBrowserWorkspaceSlotCoordinator(owner)
      }
    },
  )

  it.each(['completed', 'cancelled', 'disposed'] as const)(
    'withdraws a blocked reader and observes the exact round until %s',
    async (terminal) => {
      const locks = new TestWebLockManager()
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
      const owner = installBrowserWorkspaceSlotCoordinator({ reconcile: async () => undefined })
      const channel = FakeBroadcastChannel.instances[0]
      if (!channel) throw new Error('slot channel missing')
      let releaseSource!: () => void
      let releaseRound!: () => void
      const source = locks.request(
        'natter:workspace-slot:natter',
        { mode: 'shared' },
        () =>
          new Promise<void>((resolve) => {
            releaseSource = resolve
          }),
      )
      const round = locks.request(
        'natter:workspace-slot-round:blocked-round',
        { mode: 'exclusive' },
        () =>
          new Promise<void>((resolve) => {
            releaseRound = resolve
          }),
      )
      const writerController = new AbortController()
      const writer = locks.request(
        'natter:workspace-slot:natter',
        { mode: 'exclusive', signal: writerController.signal },
        () => {
          throw new Error('writer must stay pending')
        },
      )
      void writer.catch(() => undefined)
      const caller = new AbortController()
      const run = vi.fn(async () => 'opened')
      const opening = withBrowserWorkspaceSlotOperation(
        'natter',
        { kind: 'transient-probe', run },
        caller.signal,
      )
      void opening.catch(() => undefined)
      const request = channel.messages.at(-1) as { requestId: string; senderId: string }
      try {
        channel.receive({
          kind: 'access-blocked',
          senderId: 'peer',
          recipientId: request.senderId,
          requestId: request.requestId,
          roundId: 'blocked-round',
          nonce: 'replacement',
          sourceDatabaseName: 'natter',
          destinationDatabaseName: 'natter-workspace-a',
        })
        await vi.waitFor(async () => {
          const pending = (await locks.query()).pending ?? []
          expect(pending.filter(({ name }) => name === 'natter:workspace-slot:natter')).toEqual([
            expect.objectContaining({ mode: 'exclusive' }),
          ])
          expect(
            pending.some(({ name }) => name === 'natter:workspace-slot-round:blocked-round'),
          ).toBe(true)
        })
        writerController.abort(new Error('MaintenancePreempted'))
        await expect(writer).rejects.toThrow('MaintenancePreempted')
        expect(run).not.toHaveBeenCalled()
        if (terminal === 'completed') {
          releaseRound()
          await expect(opening).resolves.toBe('opened')
          expect(run).toHaveBeenCalledOnce()
          expect((await locks.query()).held).toEqual([
            expect.objectContaining({ name: 'natter:workspace-slot:natter', mode: 'shared' }),
          ])
        } else if (terminal === 'cancelled') {
          caller.abort(new Error('OpeningCancelled'))
          await expect(opening).rejects.toThrow('OpeningCancelled')
        } else {
          disposeBrowserWorkspaceSlotCoordinator(owner)
          await expect(opening).rejects.toThrow('BrowserWorkspaceSlotCoordinatorDisposed')
        }
      } finally {
        writerController.abort()
        releaseSource()
        releaseRound()
        await Promise.allSettled([source, round, writer, opening])
        disposeBrowserWorkspaceSlotCoordinator(owner)
      }
    },
  )

  it('answers a late opener only with the current source round', async () => {
    installBrowserWorkspaceSlotCoordinator({ reconcile: async () => undefined })
    const channel = FakeBroadcastChannel.instances[0]
    if (!channel) throw new Error('slot channel missing')
    const request = {
      kind: 'access-request',
      senderId: 'opener',
      requestId: 'request',
      databaseName: 'natter',
    }
    channel.receive(request)
    expect(channel.messages).toHaveLength(0)
    await withBrowserWorkspaceSlotRound(
      {
        nonce: 'replacement',
        sourceDatabaseName: 'natter',
        destinationDatabaseName: 'natter-workspace-a',
      },
      async (quiesce) => {
        quiesce()
        const round = channel.messages.at(-1) as { roundId: string }
        channel.receive({ ...request, databaseName: 'natter-workspace-b' })
        expect(channel.messages).toHaveLength(1)
        channel.receive(request)
        expect(channel.messages.at(-1)).toMatchObject({
          kind: 'access-blocked',
          recipientId: 'opener',
          requestId: 'request',
          roundId: round.roundId,
        })
      },
    )
    channel.receive(request)
    expect(channel.messages).toHaveLength(2)
  })

  it.each(['before', 'during'] as const)(
    'reports foreground demand %s peer reconciliation without waiting for it to finish',
    async (when) => {
      const demand = new AbortController()
      if (when === 'before') demand.abort()
      let entered!: () => void
      const entering = new Promise<void>((resolve) => {
        entered = resolve
      })
      let finish!: () => void
      const blocked = new Promise<void>((resolve) => {
        finish = resolve
      })
      const owner = installSlotCoordinator({
        foregroundDemandSignal: () => demand.signal,
        preemptMaintenance: () => undefined,
        validateQuiesce: async () => true,
        reconcile: async () => {
          entered()
          await blocked
        },
      })
      activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
      const channel = FakeBroadcastChannel.instances[0]
      if (!channel) throw new Error('slot channel missing')
      const transition = {
        nonce: 'peer-replacement',
        roundId: 'peer-round',
        sourceDatabaseName: 'natter',
        destinationDatabaseName: 'natter-workspace-a',
      }
      const releaseRound = roundManager.holdRound(transition.roundId)
      channel.receive({ ...transition, kind: 'quiesce', senderId: 'peer' })
      await entering
      if (when === 'during') demand.abort()
      expect(channel.messages).toEqual([
        expect.objectContaining({ kind: 'access-request', databaseName: 'natter' }),
        expect.objectContaining({ ...transition, kind: 'foreground-demand' }),
      ])
      finish()
      releaseRound()
      await awaitBrowserWorkspaceSlotCoordinatorIdle(owner)
    },
  )

  it('reconciles a quiesced peer once for the matching durable transition', async () => {
    const transitions: string[] = []
    installSlotCoordinator({
      foregroundDemandSignal: () => new AbortController().signal,
      preemptMaintenance: () => undefined,
      validateQuiesce: async (transition) => transition.nonce === 'current-transition',
      reconcile: async (transition) => {
        transitions.push(`reconcile:${transition.nonce}`)
        if (activeSlotLease) await releaseBrowserWorkspaceSlotLease(activeSlotLease)
        activeSlotLease = null
      },
    })
    activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
    const channel = FakeBroadcastChannel.instances[0]
    if (!channel) throw new Error('slot channel missing')

    channel.receive({
      kind: 'quiesce',
      senderId: 'peer',
      nonce: 'stale-transition',
      roundId: 'stale-round',
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(transitions).toEqual([])

    roundManager.holdRound('current-round')
    channel.receive({
      kind: 'quiesce',
      senderId: 'peer',
      nonce: 'current-transition',
      roundId: 'current-round',
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })
    await expect.poll(() => transitions).toEqual(['reconcile:current-transition'])

    channel.receive({
      kind: 'quiesce',
      senderId: 'peer',
      nonce: 'current-transition',
      roundId: 'current-round',
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(transitions).toEqual(['reconcile:current-transition'])
  })

  it('ignores an ended round even when its durable preparation remains current', async () => {
    const reconcile = vi.fn(async () => undefined)
    const owner = installSlotCoordinator({
      foregroundDemandSignal: () => new AbortController().signal,
      preemptMaintenance: () => undefined,
      validateQuiesce: async () => true,
      reconcile,
    })
    activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
    const channel = FakeBroadcastChannel.instances[0]
    if (!channel) throw new Error('slot channel missing')
    const release = roundManager.holdRound('ended-round')
    release()
    channel.receive({
      kind: 'quiesce',
      senderId: 'peer',
      nonce: 'still-preparing',
      roundId: 'ended-round',
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })
    await awaitBrowserWorkspaceSlotCoordinatorIdle(owner)
    expect(reconcile).not.toHaveBeenCalled()
    expect(channel.messages).toEqual([
      expect.objectContaining({ kind: 'access-request', databaseName: 'natter' }),
    ])
  })

  it('ends peer quiescence at its round boundary while preparation remains owned', async () => {
    let entered!: () => void
    const entering = new Promise<void>((resolve) => {
      entered = resolve
    })
    const observed: string[] = []
    const owner = installSlotCoordinator({
      foregroundDemandSignal: () => new AbortController().signal,
      preemptMaintenance: () => undefined,
      validateQuiesce: async () => true,
      reconcile: async (_transition, _signal, round) => {
        observed.push('round-active')
        expect(round.signal.aborted).toBe(false)
        entered()
        await round.finished
        expect(round.signal.aborted).toBe(true)
        observed.push('source-ready')
      },
    })
    activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
    const channel = FakeBroadcastChannel.instances[0]
    if (!channel) throw new Error('slot channel missing')
    const release = roundManager.holdRound('round-one')
    try {
      channel.receive({
        kind: 'quiesce',
        senderId: 'peer',
        nonce: 'same-preparation',
        roundId: 'round-one',
        sourceDatabaseName: 'natter',
        destinationDatabaseName: 'natter-workspace-a',
      })
      await entering
      expect(observed).toEqual(['round-active'])
    } finally {
      release()
    }
    await awaitBrowserWorkspaceSlotCoordinatorIdle(owner)
    expect(observed).toEqual(['round-active', 'source-ready'])
  })

  it('ignores a quiesce message not admitted by the durable slot journal', async () => {
    const reconcile = vi.fn(async () => undefined)
    const validateQuiesce = vi.fn(async () => false)
    installSlotCoordinator({
      foregroundDemandSignal: () => new AbortController().signal,
      preemptMaintenance: () => undefined,
      validateQuiesce,
      reconcile,
    })
    activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
    const channel = FakeBroadcastChannel.instances[0]
    if (!channel) throw new Error('slot channel missing')
    const transition = {
      nonce: 'foreign-storage-partition',
      roundId: 'foreign-round',
      sourceDatabaseName: 'natter' as const,
      destinationDatabaseName: 'natter-workspace-a' as const,
    }

    channel.receive({ kind: 'quiesce', senderId: 'peer', ...transition })
    await expect.poll(() => validateQuiesce.mock.calls.length).toBe(1)
    expect(validateQuiesce).toHaveBeenCalledWith(transition, expect.any(AbortSignal))
    await Promise.resolve()

    expect(reconcile).not.toHaveBeenCalled()
  })

  it('keeps installation failure-atomic and releases only the exact coordinator owner', () => {
    const addEventListener = vi.spyOn(window, 'addEventListener').mockImplementationOnce(() => {
      throw new Error('storage-listener-failed')
    })

    expect(() =>
      installBrowserWorkspaceSlotCoordinator({
        reconcile: async () => {},
      }),
    ).toThrow('storage-listener-failed')
    addEventListener.mockRestore()

    const ownerA = installBrowserWorkspaceSlotCoordinator({
      reconcile: async () => {},
    })
    expect(() =>
      installBrowserWorkspaceSlotCoordinator({
        reconcile: async () => {},
      }),
    ).toThrow('BrowserWorkspaceSlotCoordinatorAlreadyInstalled')
    disposeBrowserWorkspaceSlotCoordinator(ownerA)

    const ownerB = installBrowserWorkspaceSlotCoordinator({
      reconcile: async () => {},
    })
    disposeBrowserWorkspaceSlotCoordinator(ownerA)
    disposeBrowserWorkspaceSlotCoordinator(ownerB)
  })

  it('does not allocate transport while only checking slot support', () => {
    expect(browserWorkspaceSlotSwitchingSupported()).toBe(true)
    expect(FakeBroadcastChannel.instances).toHaveLength(0)
  })

  it('keeps abort ownership outside an if-available Web Lock request', async () => {
    const controller = new AbortController()
    const value = await tryWithBrowserWorkspaceSelectionGate(
      async () => 'acquired',
      controller.signal,
    )

    expect(value).toEqual({ acquired: true, value: 'acquired' })
    controller.abort()
  })

  it('releases producer cancellation ownership when the selection callback starts', async () => {
    const controller = new AbortController()
    let markStarted!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const selected = tryWithBrowserWorkspaceSelectionGate(async () => {
      markStarted()
      await held
      return 'transferred'
    }, controller.signal)

    await started
    controller.abort(new Error('producer-closed-after-transfer'))
    release()

    await expect(selected).resolves.toEqual({ acquired: true, value: 'transferred' })
  })

  it('cannot deliver an old owner queued transition to its successor', async () => {
    let releaseOwnerA!: () => void
    const ownerAGate = new Promise<void>((resolve) => {
      releaseOwnerA = resolve
    })
    let ownerACalls = 0
    let ownerBCalls = 0
    const ownerA = installBrowserWorkspaceSlotCoordinator({
      reconcile: async () => {
        ownerACalls += 1
        await ownerAGate
      },
    })
    activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
    const channelA = FakeBroadcastChannel.instances[0]
    if (!channelA) throw new Error('owner A slot channel missing')
    const message = (nonce: string) => ({
      kind: 'quiesce',
      senderId: 'peer',
      nonce,
      roundId: nonce,
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })

    roundManager.holdRound('owner-a-active')
    channelA.receive(message('owner-a-active'))
    await expect.poll(() => ownerACalls).toBe(1)
    channelA.receive(message('owner-a-queued'))
    disposeBrowserWorkspaceSlotCoordinator(ownerA)
    const ownerB = installBrowserWorkspaceSlotCoordinator({
      reconcile: async () => {
        ownerBCalls += 1
      },
    })
    channelA.receive(message('owner-a-stale-channel'))

    releaseOwnerA()
    await Promise.resolve()
    await Promise.resolve()
    expect(ownerACalls).toBe(1)
    expect(ownerBCalls).toBe(0)

    const channelB = FakeBroadcastChannel.instances.at(-1)
    if (!channelB) throw new Error('owner B slot channel missing')
    roundManager.holdRound('owner-b-active')
    channelB.receive(message('owner-b-active'))
    await expect.poll(() => ownerBCalls).toBe(1)
    disposeBrowserWorkspaceSlotCoordinator(ownerB)
  })

  it('aborts and drains an already-started owner transition before terminal disposal completes', async () => {
    const neverSettles = new Promise<void>(() => {})
    const capturedSignals: AbortSignal[] = []
    let ownerACalls = 0
    let ownerBCalls = 0
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ownerA = installBrowserWorkspaceSlotCoordinator({
      reconcile: async (_transition, signal) => {
        ownerACalls += 1
        capturedSignals.push(signal)
        await neverSettles
      },
    })
    activeSlotLease = await acquireBrowserWorkspaceSlotLease('natter')
    const channelA = FakeBroadcastChannel.instances[0]
    if (!channelA) throw new Error('owner A slot channel missing')
    roundManager.holdRound('owner-a-started')
    channelA.receive({
      kind: 'quiesce',
      senderId: 'peer',
      nonce: 'owner-a-started',
      roundId: 'owner-a-started',
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })
    await expect.poll(() => ownerACalls).toBe(1)

    disposeBrowserWorkspaceSlotCoordinator(ownerA)
    await awaitBrowserWorkspaceSlotCoordinatorIdle(ownerA)
    expect(capturedSignals[0]?.aborted).toBe(true)

    const ownerB = installBrowserWorkspaceSlotCoordinator({
      reconcile: async () => {
        ownerBCalls += 1
      },
    })
    channelA.receive({
      kind: 'quiesce',
      senderId: 'peer',
      nonce: 'owner-a-after-dispose',
      roundId: 'owner-a-after-dispose',
      sourceDatabaseName: 'natter',
      destinationDatabaseName: 'natter-workspace-a',
    })
    await Promise.resolve()
    expect(ownerBCalls).toBe(0)
    expect(consoleError).not.toHaveBeenCalled()
    disposeBrowserWorkspaceSlotCoordinator(ownerB)
    consoleError.mockRestore()
  })

  it('serializes selection and replacement and nests sorted slot locks under the gate', async () => {
    const manager = new SerialLockManager()
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: manager,
    })
    const events: string[] = []
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const first = withBrowserWorkspaceSelectionGate(async () => {
      events.push('first:start')
      await firstHeld
      events.push('first:end')
    })
    const second = withBrowserWorkspaceSelectionGate(async (selection) => {
      events.push('second:start')
      await withExclusiveBrowserWorkspaceSlots(
        selection,
        ['natter-workspace-b', 'natter-workspace-a'],
        async () => {
          events.push('second:slots')
        },
      )
      events.push('second:end')
    })

    await Promise.resolve()
    expect(events).toEqual(['first:start'])
    releaseFirst()
    await Promise.all([first, second])

    expect(events).toEqual([
      'first:start',
      'first:end',
      'second:start',
      'second:slots',
      'second:end',
    ])
    expect(manager.requested).toEqual([
      'natter:workspace-slot-selection:v1',
      'natter:workspace-slot-selection:v1',
      'natter:workspace-slot:natter-workspace-a',
      'natter:workspace-slot:natter-workspace-b',
    ])
  })

  it('keeps the runtime live for admitted bounded slot work and fences later probes', async () => {
    const manager = new FairSelectionLockManager()
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: manager,
    })
    const events: string[] = []
    let releaseProbe!: () => void
    let releaseReplacement!: () => void
    let markProbeStarted!: () => void
    let markReplacementStarted!: () => void
    const probeHeld = new Promise<void>((resolve) => {
      releaseProbe = resolve
    })
    const replacementHeld = new Promise<void>((resolve) => {
      releaseReplacement = resolve
    })
    const probeStarted = new Promise<void>((resolve) => {
      markProbeStarted = resolve
    })
    const replacementStarted = new Promise<void>((resolve) => {
      markReplacementStarted = resolve
    })

    const admittedProbe = withBrowserWorkspaceSlotOperation('natter', {
      kind: 'retained',
      run: async () => {
        events.push('probe:start')
        markProbeStarted()
        await probeHeld
        events.push('probe:end')
      },
    })
    await probeStarted
    const replacement = withBrowserWorkspaceSelectionGate(async () => {
      events.push('replacement:start')
      markReplacementStarted()
      await replacementHeld
      events.push('replacement:end')
    })
    const laterProbe = withBrowserWorkspaceSlotOperation('natter', {
      kind: 'retained',
      run: async () => {
        events.push('later-probe')
      },
    })

    await Promise.resolve()
    expect(events).toEqual(['probe:start'])
    releaseProbe()
    await replacementStarted
    expect(events).toEqual(['probe:start', 'probe:end', 'replacement:start'])
    releaseReplacement()
    await Promise.all([admittedProbe, replacement, laterProbe])

    expect(events).toEqual([
      'probe:start',
      'probe:end',
      'replacement:start',
      'replacement:end',
      'later-probe',
    ])
    expect(manager.requested).toEqual([
      { name: 'natter:workspace-slot-selection:v1', mode: 'shared' },
      { name: 'natter:workspace-slot:natter', mode: 'shared' },
      { name: 'natter:workspace-slot-selection:v1', mode: 'exclusive' },
      { name: 'natter:workspace-slot-selection:v1', mode: 'shared' },
      { name: 'natter:workspace-slot:natter', mode: 'shared' },
    ])
  })

  it('aborts a queued selection owner before its callback can enter', async () => {
    const manager = new SerialLockManager()
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: manager,
    })
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const first = withBrowserWorkspaceSelectionGate(async () => firstHeld)
    const controller = new AbortController()
    const reason = new Error('selection-owner-cancelled')
    let secondCalls = 0
    const second = withBrowserWorkspaceSelectionGate(async () => {
      secondCalls += 1
    }, controller.signal)

    controller.abort(reason)
    await expect(second).rejects.toBe(reason)
    expect(secondCalls).toBe(0)
    releaseFirst()
    await first
  })
})
