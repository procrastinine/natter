import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchEndpoints, fetchModels } from '../../src/api/models'
import {
  normalizeEndpoint,
  normalizeEndpointsResponse,
  normalizeModelsResponse,
  readOpenRouterModelReasoning,
} from '../../src/api/providers'
import type { ConnectionProfile } from '../../src/core/types'

function makeProfile(overrides: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return {
    id: 'p',
    name: 'OpenRouter',
    kind: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyRef: 'k',
    defaultHeaders: {},
    appTitle: 'llm-api-frontend',
    appUrl: 'http://localhost:5173',
    supportsEndpointsApi: true,
    supportsGenerationApi: true,
    supportsPrivacyScrape: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('normalizeEndpoint', () => {
  it('returns null for rows missing required fields', () => {
    expect(normalizeEndpoint(null)).toBeNull()
    expect(normalizeEndpoint({ provider_name: 'x' })).toBeNull()
    expect(normalizeEndpoint({ provider_name: 'x', context_length: 1 })).toBeNull()
  })

  it('normalizes a fully-populated row', () => {
    const normalized = normalizeEndpoint({
      provider_name: 'Azure',
      provider_display_name: 'Microsoft Azure',
      provider_slug: 'azure',
      provider_model_id: 'gpt-5.4',
      supported_parameters: ['temperature'],
      context_length: 128000,
      data_policy: {
        training: false,
        trainingOpenRouter: false,
        retainsPrompts: false,
        canPublish: false,
      },
      max_prompt_tokens: 120000,
      max_completion_tokens: 16000,
      pricing: { prompt: '0.0000025', completion: '0.00001' },
      supports_implicit_caching: true,
      latency_last_30m: { p50: 1.2, p99: 5.4 },
      architecture: {
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        tokenizer: 'cl100k_base',
      },
    })
    expect(normalized).toMatchObject({
      provider_name: 'Azure',
      provider_display_name: 'Microsoft Azure',
      provider_slug: 'azure',
      provider_model_id: 'gpt-5.4',
      context_length: 128000,
      data_policy: {
        training: false,
        trainingOpenRouter: false,
        retainsPrompts: false,
        canPublish: false,
        termsOfServiceURL: '',
        privacyPolicyURL: '',
      },
      supports_implicit_caching: true,
      latency_last_30m: { p50: 1.2, p99: 5.4 },
    })
    expect(normalized?.architecture?.input_modalities).toEqual(['text', 'image'])
  })

  it('uses OpenRouter endpoint tag as provider_slug when provider_slug is absent', () => {
    const normalized = normalizeEndpoint({
      name: 'Anthropic | anthropic/claude-4.7-opus-20260416',
      provider_name: 'Anthropic',
      tag: 'anthropic/2',
      supported_parameters: ['reasoning'],
      context_length: 1_000_000,
      pricing: { prompt: '0.000005', completion: '0.000025' },
    })
    expect(normalized?.provider_name).toBe('Anthropic')
    expect(normalized?.provider_slug).toBe('anthropic/2')
  })
})

describe('normalizeEndpointsResponse', () => {
  it('unwraps the `data` envelope', () => {
    const desc = normalizeEndpointsResponse({
      data: {
        id: 'openai/gpt-4o',
        name: 'GPT-4o',
        context_length: 128000,
        endpoints: [
          {
            provider_name: 'Azure',
            supported_parameters: ['temperature'],
            context_length: 128000,
            pricing: {},
          },
        ],
      },
    })
    expect(desc?.modelId).toBe('openai/gpt-4o')
    expect(desc?.endpoints).toHaveLength(1)
  })

  it('returns null when id is missing', () => {
    expect(normalizeEndpointsResponse({})).toBeNull()
  })

  it('skips endpoint rows that fail to normalize', () => {
    const desc = normalizeEndpointsResponse({
      id: 'x',
      endpoints: [
        null,
        {
          provider_name: 'OK',
          supported_parameters: ['temperature'],
          context_length: 1,
          pricing: {},
        },
      ],
    })
    expect(desc?.endpoints).toHaveLength(1)
  })

  it('does not expose top-level zero context as a usable context cap', () => {
    const desc = normalizeEndpointsResponse({
      data: {
        id: 'google/veo-3.1-lite',
        context_length: 0,
        endpoints: [
          {
            provider_name: 'Google',
            supported_parameters: ['seed'],
            context_length: 0,
          },
        ],
      },
    })
    expect(desc?.contextLength).toBeUndefined()
    expect(desc?.endpoints[0]?.context_length).toBe(0)
  })
})

describe('normalizeModelsResponse', () => {
  it('disambiguates model-level reasoning options, a null effort list, and an absent field', () => {
    const raw = {
      data: [
        {
          id: 'z-ai/glm-5.3',
          reasoning: {
            mandatory: true,
            default_enabled: true,
            default_effort: 'max',
            supported_efforts: ['low', 'high', 'max'],
          },
        },
        { id: 'test/all', reasoning: { supported_efforts: null, supports_max_tokens: true } },
        { id: 'test/always', reasoning: { mandatory: true } },
        { id: 'test/unknown' },
      ],
    }
    const rows = normalizeModelsResponse(raw, 'openrouter')
    expect(rows[0]?.reasoning).toEqual({
      canDisable: false,
      defaultEnabled: true,
      defaultEffort: 'max',
      efforts: ['low', 'high', 'max'],
      supportsBudget: false,
    })
    expect(rows[1]?.reasoning).toMatchObject({
      efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      supportsBudget: true,
    })
    expect(rows[2]?.reasoning?.efforts).toEqual([])
    expect(rows[3]?.reasoning).toBeUndefined()
    expect(readOpenRouterModelReasoning(raw, 'z-ai/glm-5.3')).toEqual(rows[0]?.reasoning)
    expect(readOpenRouterModelReasoning(raw, 'z-ai/glm-5.3:thinking')).toBeUndefined()
  })

  it('extracts model ids + capability fields', () => {
    const models = normalizeModelsResponse({
      data: [
        {
          id: 'openai/gpt-4o',
          name: 'GPT-4o',
          context_length: 128000,
          supported_parameters: ['temperature', 'top_p'],
          architecture: { input_modalities: ['text', 'image'] },
          pricing: { prompt: '0.0000025' },
          default_parameters: { temperature: 0.7 },
        },
        { id: 'anthropic/claude-opus-4.7' },
        { bogus: true },
      ],
    })
    expect(models).toHaveLength(2)
    expect(models[0]?.supportedParameters).toEqual(['temperature', 'top_p'])
    expect(models[0]?.architecture?.inputModalities).toEqual(['text', 'image'])
    expect(models[0]?.defaultParameters).toEqual({ temperature: 0.7 })
    expect(models[1]?.id).toBe('anthropic/claude-opus-4.7')
  })

  it('returns [] for malformed input', () => {
    expect(normalizeModelsResponse(null)).toEqual([])
    expect(normalizeModelsResponse({ data: 'nope' })).toEqual([])
  })
})

describe('fetch adapters', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('adds usable NanoGPT media models when another media catalog cannot be loaded', async () => {
    const text = { id: 'text-model' }
    const image = { id: 'image-model', capabilities: { image_generation: true } }
    const video = { id: 'video-model', capabilities: { text_to_video: true } }
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ data: [text] }))
      .mockResolvedValueOnce(jsonResponse({ data: [null, 23, { capabilities: 'invalid' }, image] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ data: [video] }))
    const profile = makeProfile({
      kind: 'nanogpt',
      baseUrl: 'https://provider.example/api/v1',
    })

    await expect(fetchModels({ profile, apiKey: 'synthetic' })).resolves.toEqual({
      data: [text, image, video],
    })
  })

  it('fetchModels builds the right URL and passes auth', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ data: [] }))
    await fetchModels(
      { profile: makeProfile(), apiKey: 'sk-test' },
      { output_modalities: 'text,image' },
    )
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] ?? []
    expect(url).toBe('https://openrouter.ai/api/v1/models?output_modalities=text%2Cimage')
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sk-test')
  })

  it('normalizes legacy Google compatibility profiles onto /openai/models', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ data: [] }))
    await fetchModels({
      profile: makeProfile({
        kind: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      apiKey: 'gemini-key',
    })
    const [url, init] = fetchSpy.mock.calls[0] ?? []
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models')
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer gemini-key')
    expect(headers['X-OpenRouter-Title']).toBeUndefined()
  })

  it('uses native Anthropic authentication for model discovery', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ data: [] }))
    await fetchModels({
      profile: makeProfile({
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
      }),
      apiKey: 'anthropic-key',
    })
    const [url, init] = fetchSpy.mock.calls[0] ?? []
    expect(url).toBe('https://api.anthropic.com/v1/models')
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers['x-api-key']).toBe('anthropic-key')
    expect(headers['anthropic-version']).toBe('2023-06-01')
    expect(headers.Authorization).toBeUndefined()
  })

  it('fetchEndpoints uses the model id in the URL', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ data: { id: 'x' } }))
    await fetchEndpoints({ profile: makeProfile(), apiKey: 'sk-test' }, 'anthropic/claude-opus-4.7')
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://openrouter.ai/api/v1/models/anthropic/claude-opus-4.7/endpoints',
    )
  })

  it('raises an ApiError on non-2xx', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 429, message: 'slow down' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await expect(fetchModels({ profile: makeProfile(), apiKey: 'sk-test' })).rejects.toThrow()
  })
})
