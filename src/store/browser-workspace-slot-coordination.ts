import { raceWithAbortSignal } from '../lib/abort'
import { browserLocalStorage } from '../lib/browser-storage'
import {
  BROWSER_WORKSPACE_DATABASE_NAMES,
  type BrowserWorkspaceDatabaseName,
} from '../lib/origin-storage-names'
import { newId } from '../lib/ulid'

const SLOT_CHANNEL_NAME = 'natter-workspace-slot-control:v1'
const SLOT_SIGNAL_KEY = 'natter:workspace-slot-control:v1'
const SLOT_LOCK_PREFIX = 'natter:workspace-slot:'
const SLOT_SELECTION_GATE_LOCK = 'natter:workspace-slot-selection:v1'
const SLOT_ROUND_LOCK_PREFIX = 'natter:workspace-slot-round:'

interface WorkspaceSlotQuiesceMessage extends BrowserWorkspaceSlotTransition {
  readonly kind: 'quiesce'
  readonly senderId: string
  readonly nonce: string
  readonly sourceDatabaseName: BrowserWorkspaceDatabaseName
  readonly destinationDatabaseName: BrowserWorkspaceDatabaseName
}

interface WorkspaceSlotForegroundDemandMessage extends BrowserWorkspaceSlotTransition {
  readonly kind: 'foreground-demand'
  readonly senderId: string
}

interface WorkspaceSlotAccessRequestMessage {
  readonly kind: 'access-request'
  readonly senderId: string
  readonly requestId: string
  readonly databaseName: BrowserWorkspaceDatabaseName
}

interface WorkspaceSlotAccessBlockedMessage extends BrowserWorkspaceSlotTransition {
  readonly kind: 'access-blocked'
  readonly senderId: string
  readonly recipientId: string
  readonly requestId: string
}

type WorkspaceSlotMessage =
  | WorkspaceSlotQuiesceMessage
  | WorkspaceSlotForegroundDemandMessage
  | WorkspaceSlotAccessRequestMessage
  | WorkspaceSlotAccessBlockedMessage

export interface BrowserWorkspaceSlotTransition {
  readonly roundId: string
  readonly nonce: string
  readonly sourceDatabaseName: BrowserWorkspaceDatabaseName
  readonly destinationDatabaseName: BrowserWorkspaceDatabaseName
}

export interface BrowserWorkspaceSlotRoundObservation {
  readonly signal: AbortSignal
  readonly finished: Promise<void>
}

interface WorkspaceSlotLifecycle {
  foregroundDemandSignal(): AbortSignal
  preemptMaintenance(): void
  validateQuiesce(transition: BrowserWorkspaceSlotTransition, signal: AbortSignal): Promise<boolean>
  reconcile(
    transition: BrowserWorkspaceSlotTransition,
    signal: AbortSignal,
    round: BrowserWorkspaceSlotRoundObservation,
  ): Promise<void>
}

declare const browserWorkspaceSlotCoordinatorOwnerBrand: unique symbol

export interface BrowserWorkspaceSlotCoordinatorOwner {
  readonly [browserWorkspaceSlotCoordinatorOwnerBrand]: true
}

interface BrowserWorkspaceSlotCoordinatorOwnerRecord {
  readonly lifecycle: WorkspaceSlotLifecycle
  readonly controller: AbortController
  readonly disposalReason: Error
  inbound: Promise<void>
  outboundTransition: BrowserWorkspaceSlotTransition | null
  readonly pendingAccess: Map<string, WorkspaceSlotAccess>
  channel: BroadcastChannel | null
  channelUnavailable: boolean
  storageListener: ((event: StorageEvent) => void) | null
  active: boolean
}

interface WorkspaceSlotAccess {
  readonly databaseName: BrowserWorkspaceDatabaseName
  readonly controller: AbortController
  blockedBy: BrowserWorkspaceSlotTransition | null
}

interface WorkspaceSlotLockManager {
  request<T>(
    name: string,
    options: {
      mode: 'shared' | 'exclusive'
      ifAvailable?: boolean
      signal?: AbortSignal
    },
    callback: (lock: Lock | null) => Promise<T> | T,
  ): Promise<T>
}

declare const browserWorkspaceSelectionGrantBrand: unique symbol

export interface BrowserWorkspaceSelectionGrant {
  readonly mode: 'exclusive'
  readonly [browserWorkspaceSelectionGrantBrand]: true
}

export type BrowserWorkspaceSlotOperation<T> =
  | { readonly kind: 'transient-probe'; readonly run: () => Promise<T> }
  | { readonly kind: 'retained'; readonly run: () => Promise<T> }

declare const browserWorkspaceSlotLeaseBrand: unique symbol

export interface BrowserWorkspaceSlotLeaseHandle {
  readonly databaseName: BrowserWorkspaceDatabaseName
  readonly [browserWorkspaceSlotLeaseBrand]: true
}

interface WorkspaceSlotLease {
  readonly databaseName: BrowserWorkspaceDatabaseName
  readonly release: () => void
  readonly done: Promise<void>
  released: boolean
}

const senderId = newId()
let coordinatorOwner: BrowserWorkspaceSlotCoordinatorOwnerRecord | null = null
let activeLease: WorkspaceSlotLease | null = null

export function installBrowserWorkspaceSlotCoordinator(
  lifecycle: WorkspaceSlotLifecycle,
): BrowserWorkspaceSlotCoordinatorOwner {
  if (coordinatorOwner) throw new Error('BrowserWorkspaceSlotCoordinatorAlreadyInstalled')
  const owner: BrowserWorkspaceSlotCoordinatorOwnerRecord = {
    lifecycle,
    controller: new AbortController(),
    disposalReason: new Error('BrowserWorkspaceSlotCoordinatorDisposed'),
    inbound: Promise.resolve(),
    outboundTransition: null,
    pendingAccess: new Map(),
    channel: null,
    channelUnavailable: false,
    storageListener: null,
    active: true,
  }
  ensureSlotTransport(owner)
  coordinatorOwner = owner
  return owner as unknown as BrowserWorkspaceSlotCoordinatorOwner
}

export function disposeBrowserWorkspaceSlotCoordinator(
  handle: BrowserWorkspaceSlotCoordinatorOwner,
): void {
  const owner = handle as unknown as BrowserWorkspaceSlotCoordinatorOwnerRecord
  if (!owner.active) return
  if (coordinatorOwner !== owner) throw new Error('BrowserWorkspaceSlotCoordinatorOwnerMismatch')
  owner.active = false
  owner.outboundTransition = null
  owner.pendingAccess.clear()
  coordinatorOwner = null
  owner.controller.abort(owner.disposalReason)
  const failures: unknown[] = []
  const channel = owner.channel
  owner.channel = null
  owner.channelUnavailable = false
  try {
    channel?.close()
  } catch (error) {
    failures.push(error)
  }
  const storageListener = owner.storageListener
  owner.storageListener = null
  if (storageListener && typeof window !== 'undefined') {
    try {
      window.removeEventListener('storage', storageListener)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'BrowserWorkspaceSlotCoordinatorDisposalFailed')
  }
}

export async function awaitBrowserWorkspaceSlotCoordinatorIdle(
  handle: BrowserWorkspaceSlotCoordinatorOwner,
): Promise<void> {
  const owner = handle as unknown as BrowserWorkspaceSlotCoordinatorOwnerRecord
  await owner.inbound
}

export function browserWorkspaceSlotSwitchingSupported(): boolean {
  return slotLockManager() !== null && slotTransportSupported()
}

export function withBrowserWorkspaceSelectionGate<T>(
  operation: (grant: BrowserWorkspaceSelectionGrant) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const manager = slotLockManager()
  if (!manager) return operation({ mode: 'exclusive' } as BrowserWorkspaceSelectionGrant)
  return manager.request(
    SLOT_SELECTION_GATE_LOCK,
    { mode: 'exclusive', ...(signal ? { signal } : {}) },
    (lock) => {
      if (!lock) throw new Error('BrowserWorkspaceSelectionGateUnavailable')
      if (signal?.aborted) throw signal.reason
      return operation({ mode: 'exclusive' } as BrowserWorkspaceSelectionGrant)
    },
  )
}

export function withBrowserWorkspaceSlotOperation<T>(
  databaseName: BrowserWorkspaceDatabaseName,
  operation: BrowserWorkspaceSlotOperation<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  if (operation.kind === 'transient-probe') {
    return withBrowserWorkspacePhysicalSlotProbe(databaseName, operation.run, signal)
  }
  const manager = slotLockManager()
  if (!manager) return operation.run()
  return manager.request(
    SLOT_SELECTION_GATE_LOCK,
    { mode: 'shared', ...(signal ? { signal } : {}) },
    (lock) => {
      if (!lock) throw new Error('BrowserWorkspaceSlotProbeAdmissionUnavailable')
      if (signal?.aborted) throw signal.reason
      return withBrowserWorkspacePhysicalSlotProbe(databaseName, operation.run, signal)
    },
  )
}

function withBrowserWorkspacePhysicalSlotProbe<T>(
  databaseName: BrowserWorkspaceDatabaseName,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const manager = slotLockManager()
  if (!manager) return operation()
  return requestSharedBrowserWorkspaceSlot(
    manager,
    databaseName,
    (lock) => {
      if (!lock) throw new Error('BrowserWorkspaceSlotProbeUnavailable')
      if (signal?.aborted) throw signal.reason
      return operation()
    },
    signal,
  )
}

async function requestSharedBrowserWorkspaceSlot<T>(
  manager: WorkspaceSlotLockManager,
  databaseName: BrowserWorkspaceDatabaseName,
  operation: (lock: Lock | null) => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  const owner = coordinatorOwner
  if (!owner?.active) {
    return manager.request(
      slotLockName(databaseName),
      { mode: 'shared', ...(signal ? { signal } : {}) },
      operation,
    )
  }
  const lifetime = signal
    ? AbortSignal.any([signal, owner.controller.signal])
    : owner.controller.signal
  for (;;) {
    lifetime.throwIfAborted()
    const requestId = newId()
    const access: WorkspaceSlotAccess = {
      databaseName,
      controller: new AbortController(),
      blockedBy: null,
    }
    const admission = AbortSignal.any([lifetime, access.controller.signal])
    const release = () => {
      owner.pendingAccess.delete(requestId)
      admission.removeEventListener('abort', release)
    }
    owner.pendingAccess.set(requestId, access)
    admission.addEventListener('abort', release, { once: true })
    try {
      postSlotMessage({ kind: 'access-request', senderId, requestId, databaseName })
      return await manager.request(
        slotLockName(databaseName),
        { mode: 'shared', signal: admission },
        (lock) => {
          release()
          return operation(lock)
        },
      )
    } catch (error) {
      lifetime.throwIfAborted()
      if (!access.blockedBy || error !== access.blockedBy) throw error
      await observeBrowserWorkspaceSlotRound(access.blockedBy, lifetime, (round) => round.finished)
    } finally {
      release()
    }
  }
}

export async function tryWithBrowserWorkspaceSelectionGate<T>(
  operation: (grant: BrowserWorkspaceSelectionGrant) => Promise<T>,
  signal?: AbortSignal,
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  if (signal?.aborted) throw signal.reason
  const manager = slotLockManager()
  if (!manager) return { acquired: false }
  return new Promise((resolve, reject) => {
    let callbackStarted = false
    let settled = false
    const finish = (publish: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      publish()
    }
    const abort = () => {
      if (callbackStarted) return
      finish(() => reject(signal?.reason))
    }
    signal?.addEventListener('abort', abort, { once: true })
    let request: Promise<{ acquired: false } | { acquired: true; value: T }>
    try {
      request = manager.request(
        SLOT_SELECTION_GATE_LOCK,
        { mode: 'exclusive', ifAvailable: true },
        async (lock) => {
          callbackStarted = true
          signal?.removeEventListener('abort', abort)
          if (!lock) return { acquired: false }
          if (signal?.aborted) throw signal.reason
          return {
            acquired: true,
            value: await operation({ mode: 'exclusive' } as BrowserWorkspaceSelectionGrant),
          }
        },
      )
    } catch (error) {
      finish(() => reject(error))
      return
    }
    void request.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}

export async function acquireBrowserWorkspaceSlotLease(
  databaseName: BrowserWorkspaceDatabaseName,
  signal?: AbortSignal,
): Promise<BrowserWorkspaceSlotLeaseHandle> {
  if (signal?.aborted) throw signal.reason
  if (activeLease?.databaseName === databaseName) {
    return activeLease as unknown as BrowserWorkspaceSlotLeaseHandle
  }
  if (activeLease) throw new Error('BrowserWorkspaceSlotLeaseAlreadyHeld')
  const manager = slotLockManager()
  if (!manager) {
    const lease: WorkspaceSlotLease = {
      databaseName,
      release: () => undefined,
      done: Promise.resolve(),
      released: false,
    }
    activeLease = lease
    return lease as unknown as BrowserWorkspaceSlotLeaseHandle
  }
  let release!: () => void
  let resolveReady!: () => void
  let rejectReady!: (error: unknown) => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const done = requestSharedBrowserWorkspaceSlot<void>(
    manager,
    databaseName,
    async (lock) => {
      if (!lock) throw new Error('BrowserWorkspaceSlotSharedLockUnavailable')
      if (signal?.aborted) throw signal.reason
      resolveReady()
      await hold
    },
    signal,
  ).catch((error: unknown) => {
    rejectReady(error)
    throw error
  })
  const lease: WorkspaceSlotLease = { databaseName, release, done, released: false }
  activeLease = lease
  try {
    await ready
    return lease as unknown as BrowserWorkspaceSlotLeaseHandle
  } catch (error) {
    if (activeLease === lease) activeLease = null
    lease.released = true
    void done.catch(() => {})
    throw error
  }
}

export async function releaseBrowserWorkspaceSlotLease(
  handle: BrowserWorkspaceSlotLeaseHandle,
): Promise<void> {
  const lease = handle as unknown as WorkspaceSlotLease
  if (lease.released) return
  if (activeLease !== lease) throw new Error('BrowserWorkspaceSlotLeaseOwnerMismatch')
  activeLease = null
  lease.released = true
  lease.release()
  await lease.done
}

export async function withBrowserWorkspaceSlotRound<T>(
  message: Omit<BrowserWorkspaceSlotTransition, 'roundId'>,
  operation: (quiesce: () => void) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw signal.reason
  const owner = coordinatorOwner
  if (!owner?.active) throw new Error('BrowserWorkspaceSlotCoordinatorUnavailable')
  const manager = slotLockManager()
  if (!manager) throw new Error('BrowserWorkspaceSlotLocksUnavailable')
  const transition = { ...message, roundId: newId() }
  return manager.request(
    `${SLOT_ROUND_LOCK_PREFIX}${transition.roundId}`,
    { mode: 'exclusive', ...(signal ? { signal } : {}) },
    async (lock) => {
      if (!lock) throw new Error('BrowserWorkspaceSlotRoundUnavailable')
      if (signal?.aborted) throw signal.reason
      assertSlotCoordinatorOwnerActive(owner)
      const quiesce = () => {
        if (owner.outboundTransition) throw new Error('BrowserWorkspaceSlotTransitionAlreadyOwned')
        owner.outboundTransition = transition
        postSlotMessage({ kind: 'quiesce', senderId, ...transition })
      }
      try {
        return await operation(quiesce)
      } finally {
        if (owner.outboundTransition === transition) owner.outboundTransition = null
      }
    },
  )
}

async function observeBrowserWorkspaceSlotRound<T>(
  transition: BrowserWorkspaceSlotTransition,
  signal: AbortSignal,
  operation: (round: BrowserWorkspaceSlotRoundObservation) => Promise<T>,
): Promise<void> {
  const manager = slotLockManager()
  if (!manager) throw new Error('BrowserWorkspaceSlotLocksUnavailable')
  const name = `${SLOT_ROUND_LOCK_PREFIX}${transition.roundId}`
  const ended = await manager.request(name, { mode: 'shared', ifAvailable: true }, (lock) => !!lock)
  if (signal.aborted) throw signal.reason
  if (ended) return
  const lifetime = new AbortController()
  const pendingRound = new AbortController()
  const onAbort = () => {
    lifetime.abort(signal.reason)
    pendingRound.abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  const finished = manager
    .request(name, { mode: 'shared', signal: lifetime.signal }, () => {
      pendingRound.abort(new DOMException('Workspace slot round ended', 'AbortError'))
    })
    .catch((error: unknown) => {
      pendingRound.abort(error)
      throw error
    })
  void finished.catch(() => undefined)
  try {
    await operation({ signal: pendingRound.signal, finished })
  } finally {
    signal.removeEventListener('abort', onAbort)
    lifetime.abort(new DOMException('Workspace slot round observation ended', 'AbortError'))
    await finished.catch((error: unknown) => {
      if (error !== lifetime.signal.reason) throw error
    })
  }
}

export async function withExclusiveBrowserWorkspaceSlots<T>(
  _selection: BrowserWorkspaceSelectionGrant,
  databaseNames: readonly BrowserWorkspaceDatabaseName[],
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw signal.reason
  const manager = slotLockManager()
  if (!manager) throw new Error('BrowserWorkspaceSlotLocksUnavailable')
  const names = [...new Set(databaseNames)].sort((left, right) => left.localeCompare(right))
  const acquire = (index: number): Promise<T> => {
    if (index >= names.length) return operation()
    const databaseName = names[index] as BrowserWorkspaceDatabaseName
    return manager.request(
      slotLockName(databaseName),
      { mode: 'exclusive', ...(signal ? { signal } : {}) },
      (lock) => {
        if (!lock) throw new Error('BrowserWorkspaceSlotExclusiveLockUnavailable')
        if (signal?.aborted) throw signal.reason
        return acquire(index + 1)
      },
    )
  }
  return acquire(0)
}

export async function tryWithExclusiveBrowserWorkspaceSlot<T>(
  _selection: BrowserWorkspaceSelectionGrant,
  databaseName: BrowserWorkspaceDatabaseName,
  operation: () => Promise<T>,
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  const manager = slotLockManager()
  if (!manager) return { acquired: false }
  return manager.request(
    slotLockName(databaseName),
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) return { acquired: false }
      return { acquired: true, value: await operation() }
    },
  )
}

export function __resetBrowserWorkspaceSlotCoordinatorForTests(): void {
  const owner = coordinatorOwner
  if (owner) {
    disposeBrowserWorkspaceSlotCoordinator(owner as unknown as BrowserWorkspaceSlotCoordinatorOwner)
  }
  const lease = activeLease
  activeLease = null
  if (!lease || lease.released) return
  lease.released = true
  lease.release()
  void lease.done.catch(() => {})
}

function ensureSlotTransport(owner: BrowserWorkspaceSlotCoordinatorOwnerRecord): void {
  const previousChannel = owner.channel
  const previousChannelUnavailable = owner.channelUnavailable
  const previousStorageListener = owner.storageListener
  try {
    if (!owner.channel && !owner.channelUnavailable && typeof BroadcastChannel !== 'undefined') {
      let nextChannel: BroadcastChannel | null = null
      try {
        const openedChannel = new BroadcastChannel(SLOT_CHANNEL_NAME)
        nextChannel = openedChannel
        openedChannel.addEventListener('message', (event) => receiveSlotMessage(owner, event.data))
        openedChannel.addEventListener('messageerror', () => {
          if (owner.channel !== openedChannel) return
          openedChannel.close()
          owner.channel = null
          owner.channelUnavailable = true
        })
        owner.channel = openedChannel
      } catch {
        nextChannel?.close()
        owner.channel = null
        owner.channelUnavailable = true
      }
    }
    if (!owner.storageListener && typeof window !== 'undefined') {
      const listener = (event: StorageEvent) => receiveStorageSignal(owner, event)
      window.addEventListener('storage', listener)
      owner.storageListener = listener
    }
  } catch (error) {
    if (!previousStorageListener && owner.storageListener && typeof window !== 'undefined') {
      window.removeEventListener('storage', owner.storageListener)
    }
    owner.storageListener = previousStorageListener
    if (owner.channel !== previousChannel) owner.channel?.close()
    owner.channel = previousChannel
    owner.channelUnavailable = previousChannelUnavailable
    throw error
  }
}

function slotTransportSupported(): boolean {
  if (typeof BroadcastChannel !== 'undefined') return true
  try {
    const storage = browserLocalStorage()
    if (!storage) return false
    storage.getItem(SLOT_SIGNAL_KEY)
    return true
  } catch {
    return false
  }
}

function postSlotMessage(message: WorkspaceSlotMessage): void {
  const owner = coordinatorOwner
  if (!owner?.active) throw new Error('BrowserWorkspaceSlotCoordinatorUnavailable')
  ensureSlotTransport(owner)
  let delivered = false
  try {
    owner.channel?.postMessage(message)
    delivered = owner.channel !== null
  } catch {
    owner.channel?.close()
    owner.channel = null
    owner.channelUnavailable = true
  }
  if (delivered) return
  try {
    const storage = browserLocalStorage()
    if (!storage) throw new Error('BrowserWorkspaceSlotTransportUnavailable')
    storage.setItem(SLOT_SIGNAL_KEY, JSON.stringify(message))
  } catch {
    throw new Error('BrowserWorkspaceSlotTransportUnavailable')
  }
}

function receiveStorageSignal(
  owner: BrowserWorkspaceSlotCoordinatorOwnerRecord,
  event: StorageEvent,
): void {
  if (event.key !== SLOT_SIGNAL_KEY || event.newValue === null) return
  try {
    receiveSlotMessage(owner, JSON.parse(event.newValue))
  } catch {
    return
  }
}

function receiveSlotMessage(
  owner: BrowserWorkspaceSlotCoordinatorOwnerRecord,
  value: unknown,
): void {
  if (!isSlotMessage(value) || value.senderId === senderId) return
  if (!owner.active || coordinatorOwner !== owner) return
  if (value.kind === 'access-request') {
    const transition = owner.outboundTransition
    if (transition?.sourceDatabaseName === value.databaseName) {
      postSlotMessage({
        kind: 'access-blocked',
        senderId,
        recipientId: value.senderId,
        requestId: value.requestId,
        ...transition,
      })
    }
    return
  }
  if (value.kind === 'access-blocked') {
    const access = owner.pendingAccess.get(value.requestId)
    if (value.recipientId === senderId && access?.databaseName === value.sourceDatabaseName) {
      access.blockedBy = transitionFromMessage(value)
      access.controller.abort(access.blockedBy)
      postSlotMessage({ kind: 'foreground-demand', senderId, ...transitionFromMessage(value) })
    }
    return
  }
  if (value.kind === 'foreground-demand') {
    const owned = owner.outboundTransition
    if (
      owned?.roundId === value.roundId &&
      owned.nonce === value.nonce &&
      owned.sourceDatabaseName === value.sourceDatabaseName &&
      owned.destinationDatabaseName === value.destinationDatabaseName
    ) {
      owner.lifecycle.preemptMaintenance()
    }
    return
  }
  let interruptedAccess = false
  for (const access of owner.pendingAccess.values()) {
    if (access.databaseName !== value.sourceDatabaseName) continue
    access.blockedBy = transitionFromMessage(value)
    access.controller.abort(access.blockedBy)
    interruptedAccess = true
  }
  if (interruptedAccess) {
    postSlotMessage({ kind: 'foreground-demand', senderId, ...transitionFromMessage(value) })
  }
  owner.inbound = owner.inbound
    .then(async () => {
      assertSlotCoordinatorOwnerActive(owner)
      const target = owner.lifecycle
      if (activeLease?.databaseName !== value.sourceDatabaseName) return
      const transition = transitionFromMessage(value)
      const valid = await raceWithAbortSignal(
        () => target.validateQuiesce(transition, owner.controller.signal),
        owner.controller.signal,
      )
      assertSlotCoordinatorOwnerActive(owner)
      if (!valid) return
      await observeBrowserWorkspaceSlotRound(transition, owner.controller.signal, async (round) => {
        const foregroundDemand = target.foregroundDemandSignal()
        const onForegroundDemand = () => {
          if (!owner.active || coordinatorOwner !== owner) return
          try {
            postSlotMessage({ kind: 'foreground-demand', senderId, ...transition })
          } catch (error) {
            failSlotTransition(owner, error)
          }
        }
        if (foregroundDemand.aborted) onForegroundDemand()
        else foregroundDemand.addEventListener('abort', onForegroundDemand, { once: true })
        try {
          await raceWithAbortSignal(
            () => target.reconcile(transition, owner.controller.signal, round),
            owner.controller.signal,
          )
          assertSlotCoordinatorOwnerActive(owner)
        } finally {
          foregroundDemand.removeEventListener('abort', onForegroundDemand)
        }
      })
    })
    .catch((error: unknown) => failSlotTransition(owner, error))
}

function failSlotTransition(
  owner: BrowserWorkspaceSlotCoordinatorOwnerRecord,
  error: unknown,
): void {
  if (!owner.active || coordinatorOwner !== owner) return
  console.error('Browser workspace slot transition failed', error)
  queueMicrotask(() => {
    const location = (globalThis as unknown as { readonly location?: Location }).location
    location?.reload()
  })
}

function assertSlotCoordinatorOwnerActive(owner: BrowserWorkspaceSlotCoordinatorOwnerRecord): void {
  if (owner.active && coordinatorOwner === owner && !owner.controller.signal.aborted) {
    return
  }
  throw owner.disposalReason
}

function isSlotMessage(value: unknown): value is WorkspaceSlotMessage {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.senderId !== 'string') return false
  if (candidate.kind === 'access-request') {
    return (
      typeof candidate.requestId === 'string' &&
      candidate.requestId.length > 0 &&
      BROWSER_WORKSPACE_DATABASE_NAMES.includes(
        candidate.databaseName as BrowserWorkspaceDatabaseName,
      )
    )
  }
  return (
    (candidate.kind === 'quiesce' ||
      candidate.kind === 'foreground-demand' ||
      (candidate.kind === 'access-blocked' &&
        typeof candidate.recipientId === 'string' &&
        typeof candidate.requestId === 'string' &&
        candidate.requestId.length > 0)) &&
    typeof candidate.roundId === 'string' &&
    candidate.roundId.length > 0 &&
    typeof candidate.nonce === 'string' &&
    candidate.nonce.length > 0 &&
    BROWSER_WORKSPACE_DATABASE_NAMES.includes(
      candidate.sourceDatabaseName as BrowserWorkspaceDatabaseName,
    ) &&
    BROWSER_WORKSPACE_DATABASE_NAMES.includes(
      candidate.destinationDatabaseName as BrowserWorkspaceDatabaseName,
    ) &&
    candidate.sourceDatabaseName !== candidate.destinationDatabaseName
  )
}

function transitionFromMessage(
  message: BrowserWorkspaceSlotTransition,
): BrowserWorkspaceSlotTransition {
  return {
    roundId: message.roundId,
    nonce: message.nonce,
    sourceDatabaseName: message.sourceDatabaseName,
    destinationDatabaseName: message.destinationDatabaseName,
  }
}

function slotLockManager(): WorkspaceSlotLockManager | null {
  if (typeof navigator === 'undefined') return null
  const manager = (navigator as unknown as { readonly locks?: WorkspaceSlotLockManager }).locks
  return manager && typeof manager.request === 'function' ? manager : null
}

function slotLockName(databaseName: BrowserWorkspaceDatabaseName): string {
  return `${SLOT_LOCK_PREFIX}${databaseName}`
}
