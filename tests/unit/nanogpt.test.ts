import { describe, expect, it, vi } from 'vitest'
import { chatCompletions } from '../../src/api/chat-completions'
import { normalizeEndpointsResponse, normalizeModelsResponse } from '../../src/api/providers'
import { cloneDefaultChatSettings } from '../../src/core/defaults'
import { resolveEffectiveEndpointRouting } from '../../src/core/effective-endpoint-routing'
import {
  pickNanoGptEquivalentModelId,
  resolveModelIdFromCatalog,
} from '../../src/core/model-selection'
import {
  applyNanoGptRequestOptions,
  nanoGptCatalogCapability,
  resolveNanoGptEndpointSelection,
} from '../../src/core/provider-defaults'
import { EMPTY_MESSAGE_CONTEXT_ROUTE_FACTS } from '../../src/core/reasoning'
import type { ConnectionProfile } from '../../src/core/types'

const modelId = 'vendor/model'
const profile: ConnectionProfile = {
  id: 'nano',
  name: 'NanoGPT',
  kind: 'nanogpt',
  baseUrl: 'https://api.nano-gpt.com/api/v1',
  defaultHeaders: {},
  appTitle: '',
  appUrl: '',
  supportsEndpointsApi: true,
  supportsGenerationApi: false,
  supportsPrivacyScrape: false,
  createdAt: 0,
  updatedAt: 0,
}
const endpoints = normalizeEndpointsResponse(
  {
    canonicalId: modelId,
    supportsProviderSelection: true,
    providers: [
      {
        provider: 'first',
        available: true,
        privacy: { classification: 'zdr' },
        pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0.003 },
      },
      {
        provider: 'unknown',
        available: true,
        privacy: { classification: 'retention_training_unknown' },
      },
      { provider: 'second', available: true, privacy: { classification: 'zdr' } },
      { provider: 'paused', available: false, privacy: { classification: 'zdr' } },
    ],
  },
  'nanogpt',
)

it('keeps published Auto metadata separate from selectable NanoGPT providers', () => {
  const response = normalizeEndpointsResponse(
    {
      canonicalId: 'test/auto-routing',
      supportsProviderSelection: true,
      providers: [],
      defaultPrice: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.015 },
      autoPricing: {
        zdr: { inputPer1kTokens: 0.004 },
        anonymized: { inputPer1kTokens: 0.003, cacheReadInputPer1kTokens: 0.00015 },
      },
      autoTps: 27,
      autoTtftMs: 720,
    },
    'nanogpt',
  )
  expect(response).toMatchObject({
    endpoints: [],
    nanogpt: {
      supportsProviderSelection: true,
      auto: {
        pricing: { prompt: '0.000003', completion: String(0.015 / 1000) },
        zdrPricing: { prompt: '0.000004' },
        anonymizedPricing: { prompt: '0.000003', input_cache_read: '1.5e-7' },
        tps: 27,
        ttftMs: 720,
      },
    },
  })
})

describe('NanoGPT discovery and routing', () => {
  it('combines only checked reasoning efforts, with exact singleton and strict sets', () => {
    const model = 'z-ai/glm-5.3'
    const rows = [
      {
        provider: 'runinfra',
        features: { reasoningEfforts: ['low', 'high', 'max'], reasoningAlwaysOn: true },
      },
      { provider: 'sambanova', features: { reasoningEfforts: ['max'], reasoningAlwaysOn: true } },
      { provider: 'mixlayer', features: { reasoningEfforts: [], reasoningAlwaysOn: true } },
      { provider: 'unknown', features: { reasoningAlwaysOn: true } },
    ]
    const descriptor = normalizeEndpointsResponse(
      {
        canonicalId: model,
        supportsProviderSelection: true,
        providers: rows.map((row) => ({
          ...row,
          available: true,
          privacy: { classification: 'zdr' },
        })),
      },
      'nanogpt',
    )
    const capability = nanoGptCatalogCapability({
      id: model,
      supportedParameters: ['reasoning'],
      nanogpt: { aliases: [], available: true, reasoningEfforts: ['low', 'high', 'max'] },
    })
    const read = (order: string[], requireParameters: boolean) =>
      resolveEffectiveEndpointRouting({
        settings: {
          ...cloneDefaultChatSettings(),
          profileId: profile.id,
          model,
          nanogpt: { routing: { profileId: profile.id, modelId: model, order, requireParameters } },
        },
        profile,
        capability,
        descriptor,
        contextFacts: EMPTY_MESSAGE_CONTEXT_ROUTE_FACTS,
      })
    const union = read(['runinfra', 'sambanova'], false).capability
    expect(union?.allowedEffort).toEqual(['low', 'high', 'max'])
    expect(union?.reasoning).toMatchObject({
      supportsBudget: false,
      canDisable: false,
      defaultEnabled: true,
    })
    expect(read(['runinfra', 'sambanova'], true).capability?.allowedEffort).toEqual(['max'])
    expect(read(['sambanova'], false).capability?.allowedEffort).toEqual(['max'])
    for (const provider of ['mixlayer', 'unknown']) {
      expect(read(['runinfra', provider], true).capability?.allowedEffort).toEqual([])
      expect(read(['runinfra', provider], false).capability?.allowedEffort).toEqual([
        'low',
        'high',
        'max',
      ])
    }
  })

  it('keeps fixed-route evidence and normalizes the two price units', () => {
    expect(endpoints?.endpoints[0]?.pricing).toEqual({ prompt: '0', completion: '0.000003' })
    expect(
      normalizeEndpointsResponse(
        {
          canonicalId: 'gemini-2.5-flash',
          supportsProviderSelection: false,
          providerDetails: [{ provider: 'googlenative', available: true }],
        },
        'nanogpt',
      )?.endpoints[0]?.provider_slug,
    ).toBe('googlenative')
    expect(
      normalizeModelsResponse(
        {
          data: [
            {
              id: modelId,
              available: false,
              pricing: { prompt: 1, completion: 3, cacheReadInputPer1kTokens: 0.001 },
            },
          ],
        },
        'nanogpt',
      )[0],
    ).toMatchObject({
      pricing: { prompt: '0.000001', completion: '0.000003', input_cache_read: '0.000001' },
      nanogpt: { available: false },
    })
  })

  it('sends a hard list in visible order and guards empty, stale and unverified choices', () => {
    const settings = cloneDefaultChatSettings()
    settings.profileId = 'test-profile'
    settings.model = modelId
    const routing = { profileId: settings.profileId, modelId, order: ['second', 'first'] }
    settings.nanogpt = { routing }
    const selection = resolveNanoGptEndpointSelection(settings, endpoints)
    expect(selection.requested).toEqual(['second', 'first'])
    expect(selection.blocked).toBe(false)
    const wire: Record<string, unknown> = { stream: true, plugins: [{ id: 'file-parser' }] }
    applyNanoGptRequestOptions(wire, settings, 'chat', {
      only: selection.requested ?? [],
      order: selection.requested ?? [],
      zdr: true,
    })
    expect(wire).toEqual({
      stream: true,
      provider: { only: ['second', 'first'], order: ['second', 'first'], zdr: true },
      usage: { include: true },
      stream_options: { include_usage: true },
    })
    routing.order = ['unknown']
    expect(resolveNanoGptEndpointSelection(settings, endpoints).blocked).toBe(true)
    routing.order = []
    expect(resolveNanoGptEndpointSelection(settings, endpoints).blocked).toBe(true)
    settings.model = 'different'
    expect(resolveNanoGptEndpointSelection(settings, endpoints).requested).toBeUndefined()

    settings.model = modelId
    settings.nanogpt.routing = {
      profileId: settings.profileId,
      modelId,
      dynamicSort: true,
      sort: 'throughput',
    }
    expect(resolveNanoGptEndpointSelection(settings, endpoints).requested).toBeUndefined()
    const automaticWire = {}
    applyNanoGptRequestOptions(automaticWire, settings, 'chat', null)
    expect(automaticWire).toHaveProperty('provider', { zdr: true, sort: 'throughput' })
  })

  it('defaults to the published automatic privacy mode and honors explicit preset privacy', () => {
    const settings = cloneDefaultChatSettings()
    const anonymized = { inputPer1kTokens: 1 }
    const zdr = { inputPer1kTokens: 2 }
    const discover = (autoPricing: { anonymized?: typeof anonymized; zdr?: typeof zdr }) =>
      normalizeEndpointsResponse(
        { canonicalId: modelId, supportsProviderSelection: true, providers: [], autoPricing },
        'nanogpt',
      )
    const anonymizedOnly = discover({ anonymized })
    const both = discover({ anonymized, zdr })

    expect(resolveNanoGptEndpointSelection(settings, anonymizedOnly).privateRouting).toBe(false)
    expect(resolveNanoGptEndpointSelection(settings, both).privateRouting).toBe(true)
    expect(resolveNanoGptEndpointSelection(settings, discover({ zdr })).privateRouting).toBe(true)
    expect(resolveNanoGptEndpointSelection(settings, null).privateRouting).toBe(true)

    settings.nanogpt = { privateRouting: true }
    expect(resolveNanoGptEndpointSelection(settings, anonymizedOnly).privateRouting).toBe(true)
    settings.nanogpt = { privateRouting: false }
    expect(resolveNanoGptEndpointSelection(settings, both).privateRouting).toBe(false)
  })

  it('compares exact catalog entries, reviewed bindings and aliases', () => {
    expect(
      resolveModelIdFromCatalog('test/source', 'nanogpt', [{ id: 'test/unrelated' }], 'openrouter'),
    ).toBe('')
    expect(
      pickNanoGptEquivalentModelId('google/gemini-2.5-flash', 'openrouter', 'nanogpt', [
        { id: 'gemini-2.5-flash', nanogpt: { aliases: [], available: true } },
      ]),
    ).toBe('gemini-2.5-flash')
    expect(
      pickNanoGptEquivalentModelId('gemini-2.5-flash', 'nanogpt', 'google', [
        { id: 'models/gemini-2.5-flash' },
      ]),
    ).toBe('models/gemini-2.5-flash')
    expect(
      pickNanoGptEquivalentModelId('gpt-5.4-nano', 'openai-compatible', 'nanogpt', [
        { id: 'openai/gpt-5.4-nano', nanogpt: { aliases: [], available: false } },
        { id: 'openai/gpt-5.4-mini' },
      ]),
    ).toBeNull()
    expect(
      pickNanoGptEquivalentModelId('openai/gpt-5.4-nano', 'nanogpt', 'openai-compatible', [
        { id: 'gpt-5.4-nano' },
      ]),
    ).toBe('gpt-5.4-nano')
  })
})

it('reuses the configured Claude TTL and preserves implicit caching defaults', () => {
  const settings = cloneDefaultChatSettings()
  settings.model = 'anthropic/claude-sonnet-5.5'
  const wire: Record<string, unknown> = { messages: [{}, {}, {}] }
  applyNanoGptRequestOptions(wire, settings, 'chat', null)
  expect(wire).not.toHaveProperty('prompt_caching')
  expect(wire).not.toHaveProperty('caching')
  settings.nanogpt = { cacheCapableOnly: true, stickyCacheProvider: true }
  settings.anthropicCache = { mode: 'automatic', ttl: '1h', breakpointIndex: -2 }
  applyNanoGptRequestOptions(wire, settings, 'chat', null)
  expect(wire).toMatchObject({
    prompt_caching: { enabled: true, ttl: '1h', cut_after_message_index: 1 },
    caching: true,
    stickyProvider: true,
  })
})

it('marks the exact NanoGPT Claude cache boundary in Chat and Messages', () => {
  const settings = cloneDefaultChatSettings()
  settings.model = 'anthropic/claude-haiku-4.5'
  settings.anthropicCache = { mode: 'manual', ttl: '1h', breakpointIndex: 1 }
  const text = { type: 'text', text: 'A stable prefix' }
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }
  const wire = {
    messages: [
      { role: 'user', content: [text, image] },
      { role: 'user', content: 'The changing question' },
    ],
  }
  const messagesWire = structuredClone(wire)
  applyNanoGptRequestOptions(wire, settings, 'chat', null)
  applyNanoGptRequestOptions(messagesWire, settings, 'anthropic-messages', null)
  expect(wire).toMatchObject({
    prompt_caching: { enabled: true, ttl: '1h', explicit_cache_control: true },
  })
  expect(messagesWire).not.toHaveProperty('prompt_caching')
  for (const request of [wire, messagesWire]) {
    expect(request.messages).toEqual([
      {
        role: 'user',
        content: [{ ...text, cache_control: { type: 'ephemeral', ttl: '1h' } }, image],
      },
      { role: 'user', content: 'The changing question' },
    ])
  }
})

it('normalizes NanoGPT streaming cache reads separately from cache writes', async () => {
  const usage = { prompt_tokens: 100, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 }
  const frame = JSON.stringify({ choices: [], usage })
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ),
  )
  try {
    const chunks = chatCompletions(
      { apiKey: 'synthetic', profile },
      { model: modelId, messages: [{ role: 'user', content: 'test' }], stream: true },
    )
    const first = await chunks.next()
    expect(first.value).toMatchObject({
      chunk: {
        usage: { prompt_tokens_details: { cached_tokens: 80 }, cache_creation_input_tokens: 10 },
      },
    })
    await chunks.return()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('preserves the request ID and cancels an unread NanoGPT response on Stop', async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({ cancel }), {
    headers: { 'Content-Type': 'text/event-stream', 'X-Request-ID': 'req_test' },
  })
  const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response)
  vi.stubGlobal('fetch', fetcher)
  try {
    const chunks = chatCompletions(
      { apiKey: 'synthetic', profile },
      {
        model: modelId,
        messages: [{ role: 'user', content: 'test' }],
        stream: true,
        provider: { zdr: true },
      },
    )
    expect((await chunks.next()).value).toMatchObject({ generationId: 'req_test' })
    await chunks.return()
    expect(cancel).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledOnce()
    const init = fetcher.mock.calls[0]?.[1]
    expect(new Headers(init?.headers).get('X-Require-No-Logging')).toBe('true')
  } finally {
    vi.unstubAllGlobals()
  }
})
