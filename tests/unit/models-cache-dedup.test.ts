import Dexie from 'dexie'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ModelsModule from '../../src/api/models'
import { fetchEndpoints, fetchModels } from '../../src/api/models'
import type { ConnectionProfile, ModelsQuery } from '../../src/core/types'
import { __resetBroadcastForTests } from '../../src/store/broadcast'
import { __resetBrowserRepositoryForTests } from '../../src/store/browser-repo'
import { configurationRequestRevisionFor } from '../../src/store/configuration-domain-contract'
import { __resetDbForTests, getDb } from '../../src/store/db'
import {
  configurationDiscoveryApplication,
  DiscoveryPublicationRejectedError,
  resolveEndpointsDiscovery,
} from '../../src/store/discovery-service'
import { getCachedEndpoints, getCachedModels } from '../../src/store/models-cache'
import { __resetWorkspaceRepositoryForTests } from '../../src/store/workspace-repository'
import { runWorkspaceAction } from '../../src/store/workspace-runtime'
import { ownBrowserWorkspaceSuite } from '../helpers/browser-workspace-suite'
import {
  clearEndpointsCacheForProfile,
  clearModelsCacheForProfile,
} from '../helpers/discovery-cache'
import { TestWebLockManager } from '../helpers/web-locks'

vi.mock('../../src/api/models', async () => {
  const actual = await vi.importActual<typeof ModelsModule>('../../src/api/models')
  return { ...actual, fetchModels: vi.fn(), fetchEndpoints: vi.fn() }
})

const DB_NAME = 'natter'
const workspaceSuite = ownBrowserWorkspaceSuite()
const fetchModelsMock = vi.mocked(fetchModels)
const fetchEndpointsMock = vi.mocked(fetchEndpoints)
let sequence = 0

beforeAll(async () => {
  ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory()
  __resetWorkspaceRepositoryForTests()
  __resetBrowserRepositoryForTests()
  __resetBroadcastForTests()
  __resetDbForTests()
  await Dexie.delete(DB_NAME)
  await workspaceSuite.open()
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('unified model discovery single-flight', () => {
  const query: ModelsQuery = { outputModalities: ['text'] }

  it('shares one models fetch for the same profile revision and normalized query', async () => {
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof modelsPayload>>()
    fetchModelsMock.mockReturnValueOnce(gate.promise)

    const first = configurationDiscoveryApplication.refreshModels(selected, query)
    const second = configurationDiscoveryApplication.refreshModels(selected, {
      outputModalities: ['text'],
    })
    await vi.waitFor(() => expect(fetchModelsMock).toHaveBeenCalledOnce())
    gate.resolve(modelsPayload('model-a'))
    await Promise.all([first, second])

    expect(fetchModelsMock).toHaveBeenCalledOnce()
    expect((await getCachedModels(selected.id, query))?.payload).toEqual(modelsPayload('model-a'))
  })

  it('normalizes reordered array query fields to the same cache owner', async () => {
    const selected = await seedProfile()
    const firstQuery: ModelsQuery = { supportedParameters: ['tools', 'response_format'] }
    const secondQuery: ModelsQuery = { supportedParameters: ['response_format', 'tools'] }
    fetchModelsMock.mockResolvedValueOnce(modelsPayload('model-a'))

    await configurationDiscoveryApplication.refreshModels(selected, firstQuery)
    await configurationDiscoveryApplication.refreshModels(selected, secondQuery)

    expect(fetchModelsMock).toHaveBeenCalledOnce()
    expect(await getCachedModels(selected.id, secondQuery)).toBeDefined()
  })

  it('force refresh replaces a fresh row through the same service', async () => {
    const selected = await seedProfile()
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    fetchModelsMock
      .mockResolvedValueOnce(modelsPayload('model-a'))
      .mockResolvedValueOnce(modelsPayload('model-b'))
    try {
      await configurationDiscoveryApplication.refreshModels(selected, query)
      const first = await getCachedModels(selected.id, query)
      await configurationDiscoveryApplication.refreshModels(selected, query, { force: true })
      const second = await getCachedModels(selected.id, query)

      expect(fetchModelsMock).toHaveBeenCalledTimes(2)
      expect(second?.payload).toEqual(modelsPayload('model-b'))
      expect(second?.fetchedAt).toBe((first?.fetchedAt ?? 0) + 1)
    } finally {
      now.mockRestore()
    }
  })

  it('releases the coordination flight after a failed fetch', async () => {
    const selected = await seedProfile()
    fetchModelsMock
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(modelsPayload('recovered'))

    await expect(configurationDiscoveryApplication.refreshModels(selected, query)).rejects.toThrow(
      'network',
    )
    await configurationDiscoveryApplication.refreshModels(selected, query)

    expect(fetchModelsMock).toHaveBeenCalledTimes(2)
  })

  it('force refresh does not treat a missing models row as a completed refresh', async () => {
    const selected = await seedProfile()
    fetchModelsMock.mockResolvedValue(modelsPayload('model-a'))
    await configurationDiscoveryApplication.refreshModels(selected, query)
    const baseline = await getCachedModels(selected.id, query)
    expect(baseline).toBeDefined()
    await clearModelsCacheForProfile(selected.id)

    await configurationDiscoveryApplication.refreshModels(selected, query, {
      force: true,
      forceBaselineFetchedAt: baseline?.fetchedAt ?? null,
    })

    expect(fetchModelsMock).toHaveBeenCalledTimes(2)
    expect(await getCachedModels(selected.id, query)).toBeDefined()
  })

  it.each(['missing', 'refreshed'] as const)(
    'force refresh distinguishes a %s endpoints row from its captured baseline',
    async (state) => {
      const selected = await seedProfile()
      const model = 'openai/gpt-5.4'
      fetchEndpointsMock.mockResolvedValue(endpointsPayload(model))
      const baseline = await resolveEndpointsDiscovery(selected, model)
      if (state === 'missing') await clearEndpointsCacheForProfile(selected.id)
      else await resolveEndpointsDiscovery(selected, model, { force: true })

      const resolved = await resolveEndpointsDiscovery(selected, model, {
        force: true,
        forceBaselineFetchedAt: baseline.fetchedAt,
      })

      expect(fetchEndpointsMock).toHaveBeenCalledTimes(2)
      expect(resolved).toBeDefined()
      expect(await getCachedEndpoints(selected.id, model)).toEqual(resolved)
    },
  )

  it('keeps distinct profiles and query keys independent', async () => {
    const firstProfile = await seedProfile()
    const secondProfile = await seedProfile()
    fetchModelsMock.mockImplementation(async (_input, queryString) =>
      modelsPayload(`${_input.profile.baseUrl}:${queryString?.output_modalities ?? 'all'}`),
    )

    await Promise.all([
      configurationDiscoveryApplication.refreshModels(firstProfile, {
        outputModalities: ['text'],
      }),
      configurationDiscoveryApplication.refreshModels(firstProfile, {
        outputModalities: ['image'],
      }),
      configurationDiscoveryApplication.refreshModels(secondProfile, {
        outputModalities: ['text'],
      }),
    ])

    expect(fetchModelsMock).toHaveBeenCalledTimes(3)
  })

  it('shares one endpoints fetch and then reuses the committed descriptor', async () => {
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof endpointsPayload>>()
    fetchEndpointsMock.mockReturnValueOnce(gate.promise)

    const first = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4')
    const second = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4')
    await vi.waitFor(() => expect(fetchEndpointsMock).toHaveBeenCalledOnce())
    gate.resolve(endpointsPayload('openai/gpt-5.4'))
    await Promise.all([first, second])
    await resolveEndpointsDiscovery(selected, 'openai/gpt-5.4')

    expect(fetchEndpointsMock).toHaveBeenCalledOnce()
    expect(await getCachedEndpoints(selected.id, 'openai/gpt-5.4')).toBeDefined()
  })

  it('rejects models discovery captured for an obsolete profile revision', async () => {
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof modelsPayload>>()
    fetchModelsMock.mockReturnValueOnce(gate.promise)
    const pending = configurationDiscoveryApplication.refreshModels(selected, query)
    await vi.waitFor(() => expect(fetchModelsMock).toHaveBeenCalledOnce())

    await getDb().profiles.put({ ...selected, requestRevision: 1, updatedAt: 2 })
    gate.resolve(modelsPayload('stale'))
    await expect(pending).rejects.toBeInstanceOf(DiscoveryPublicationRejectedError)

    expect(fetchModelsMock).toHaveBeenCalledOnce()
    expect(await getCachedModels(selected.id, query)).toBeUndefined()
  })

  it.each(['missing', 'stale'] as const)(
    'coalesces endpoint refreshes whose callers captured the same %s baseline',
    async (state) => {
      const selected = await seedProfile()
      let baseline = null
      if (state === 'stale') {
        fetchEndpointsMock.mockResolvedValueOnce(endpointsPayload('openai/gpt-5.4'))
        const previous = await resolveEndpointsDiscovery(selected, 'openai/gpt-5.4')
        await getDb().endpoints.update([selected.id, 'openai/gpt-5.4'], { fetchedAt: 0 })
        baseline = { ...previous, fetchedAt: 0 }
        fetchEndpointsMock.mockClear()
      }
      const gate = deferred<ReturnType<typeof endpointsPayload>>()
      fetchEndpointsMock.mockReturnValue(gate.promise)
      const options = {
        expectedRevision: configurationRequestRevisionFor(selected, undefined),
        apiKey: '',
        baseline,
      }
      const pending = Array.from({ length: 8 }, () =>
        resolveEndpointsDiscovery(selected, 'openai/gpt-5.4', options),
      )
      await vi.waitFor(() => expect(fetchEndpointsMock).toHaveBeenCalledOnce())
      gate.resolve(endpointsPayload('openai/gpt-5.4'))
      const rows = await Promise.all(pending)
      expect(fetchEndpointsMock).toHaveBeenCalledOnce()
      for (const row of rows) expect(row).toEqual(rows[0])
    },
  )

  it('passes caller cancellation to endpoint discovery under an inherited authority', async () => {
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof endpointsPayload>>()
    fetchEndpointsMock.mockReturnValue(gate.promise)
    await runWorkspaceAction('conversation-generation', async (authority) => {
      const controller = new AbortController()
      const pending = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4', {
        authority,
        signal: controller.signal,
      })
      void pending.catch(() => undefined)
      try {
        await vi.waitFor(() => expect(fetchEndpointsMock).toHaveBeenCalledOnce())
        controller.abort(new Error('CancelledDiscovery'))
        expect(fetchEndpointsMock.mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
      } finally {
        gate.resolve(endpointsPayload('openai/gpt-5.4'))
        await pending.catch(() => undefined)
      }
      await expect(pending).rejects.toThrow('CancelledDiscovery')
      expect(await getCachedEndpoints(selected.id, 'openai/gpt-5.4')).toBeUndefined()
    })
  })

  it('cancels a queued inherited-authority discovery without waiting for the fetching peer', async () => {
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
    const locks = new TestWebLockManager()
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof endpointsPayload>>()
    fetchEndpointsMock.mockReturnValue(gate.promise)
    const first = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4')
    try {
      await vi.waitFor(() => expect(fetchEndpointsMock).toHaveBeenCalledOnce())
      await runWorkspaceAction('conversation-generation', async (authority) => {
        const controller = new AbortController()
        const pending = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4', {
          authority,
          signal: controller.signal,
        })
        void pending.catch(() => undefined)
        await vi.waitFor(async () =>
          expect((await locks.query()).pending).toContainEqual(
            expect.objectContaining({ name: expect.stringContaining('discovery:') as string }),
          ),
        )
        controller.abort(new Error('QueuedDiscoveryCancelled'))
        await expect(pending).rejects.toThrow('QueuedDiscoveryCancelled')
        expect(fetchEndpointsMock).toHaveBeenCalledOnce()
        expect((await locks.query()).pending).toEqual([])
      })
    } finally {
      gate.resolve(endpointsPayload('openai/gpt-5.4'))
      await first
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks)
      else Reflect.deleteProperty(navigator, 'locks')
    }
  })

  it('rejects endpoints discovery captured for an obsolete profile revision', async () => {
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof endpointsPayload>>()
    fetchEndpointsMock.mockReturnValueOnce(gate.promise)
    const pending = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4')
    await vi.waitFor(() => expect(fetchEndpointsMock).toHaveBeenCalledOnce())

    await getDb().profiles.put({ ...selected, requestRevision: 1, updatedAt: 2 })
    gate.resolve(endpointsPayload('openai/gpt-5.4'))
    await expect(pending).rejects.toBeInstanceOf(DiscoveryPublicationRejectedError)

    expect(fetchEndpointsMock).toHaveBeenCalledOnce()
    expect(await getCachedEndpoints(selected.id, 'openai/gpt-5.4')).toBeUndefined()
  })

  it('rejects an obsolete generation-captured endpoint revision without publishing it', async () => {
    const selected = await seedProfile()
    const gate = deferred<ReturnType<typeof endpointsPayload>>()
    fetchEndpointsMock.mockReturnValueOnce(gate.promise)
    const pending = resolveEndpointsDiscovery(selected, 'openai/gpt-5.4', {
      expectedRevision: configurationRequestRevisionFor(selected, undefined),
      apiKey: '',
    })
    await vi.waitFor(() => expect(fetchEndpointsMock).toHaveBeenCalledOnce())

    await getDb().profiles.put({ ...selected, requestRevision: 1, updatedAt: 2 })
    gate.resolve(endpointsPayload('openai/gpt-5.4'))
    await expect(pending).rejects.toBeInstanceOf(DiscoveryPublicationRejectedError)

    expect(await getCachedEndpoints(selected.id, 'openai/gpt-5.4')).toBeUndefined()
  })
})

async function seedProfile(): Promise<ConnectionProfile> {
  sequence += 1
  const selected: ConnectionProfile = {
    id: `model-profile-${sequence}`,
    name: `Models ${sequence}`,
    kind: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyRef: `model-key-${sequence}`,
    defaultHeaders: {},
    appTitle: 'natter',
    appUrl: '',
    supportsEndpointsApi: true,
    supportsGenerationApi: true,
    supportsPrivacyScrape: true,
    createdAt: 1,
    updatedAt: 1,
    requestRevision: 0,
  }
  await getDb().profiles.put(selected)
  return selected
}

function modelsPayload(id: string) {
  return { data: [{ id, name: id }] }
}

function endpointsPayload(modelId: string) {
  return { modelId, endpoints: [] }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve(value: T): void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => {
    resolve = next
  })
  return { promise, resolve }
}
