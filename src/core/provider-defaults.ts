import type { WireProviderPrivacy } from './privacy-filter'
import { providerRoutingRef } from './provider-identity'
import type {
  ApiVariant,
  CapabilityDescriptor,
  ChatSettings,
  ConnectionProfile,
  EndpointsDescriptor,
  ModelEndpoint,
  ModelListEntry,
  NanoGptProviderRouting,
  SortBy,
} from './types'

export const DEFAULT_OPENROUTER_PROVIDER_SORT: SortBy = 'price'

function withOpenRouterProviderDefaults(settings: ChatSettings): ChatSettings {
  if (settings.providerPrefs?.sort !== undefined) return settings
  return {
    ...settings,
    providerPrefs: {
      ...(settings.providerPrefs ?? {}),
      sort: DEFAULT_OPENROUTER_PROVIDER_SORT,
    },
  }
}

export function isOpenAiDirectBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.openai.com'
  } catch {
    return /^https?:\/\/api\.openai\.com(\/|$)/u.test(baseUrl)
  }
}

export function defaultApiForProfile(
  profile: Pick<ConnectionProfile, 'kind' | 'baseUrl'>,
): ApiVariant {
  if (profile.kind === 'openai-compatible' && isOpenAiDirectBaseUrl(profile.baseUrl)) {
    return 'responses'
  }
  if (profile.kind === 'google') return 'gemini-native'
  if (profile.kind === 'anthropic') return 'anthropic-messages'
  return 'auto'
}

export function withProfileApiDefaults(
  settings: ChatSettings,
  profile: ConnectionProfile,
): ChatSettings {
  const api = settings.api === 'auto' ? defaultApiForProfile(profile) : settings.api
  const next = api === settings.api ? settings : { ...settings, api }
  return profile.kind === 'openrouter' ? withOpenRouterProviderDefaults(next) : next
}

export function nanoGptModelEntry(
  modelId: string,
  entries: readonly ModelListEntry[],
): ModelListEntry | undefined {
  return (
    entries.find((entry) => entry.id === modelId) ??
    entries.find((entry) => entry.nanogpt?.aliases.includes(modelId))
  )
}

export function nanoGptCatalogCapability(entry: ModelListEntry): CapabilityDescriptor {
  const inputModalities = entry.architecture?.inputModalities?.filter(
    (modality) =>
      modality === 'text' ||
      modality === 'image' ||
      modality === 'audio' ||
      modality === 'video' ||
      modality === 'file',
  )
  const outputModalities = entry.architecture?.outputModalities?.filter(
    (modality) =>
      modality === 'text' || modality === 'image' || modality === 'audio' || modality === 'video',
  )
  const maxOutput = entry.nanogpt?.maxOutputTokens
  const efforts = entry.nanogpt?.reasoningEfforts
  return {
    supportedParameters: entry.supportedParameters ?? [],
    streaming: 'supported',
    ...(entry.contextLength !== undefined ? { contextLength: entry.contextLength } : {}),
    ...(maxOutput !== undefined ? { maxCompletionTokens: maxOutput } : {}),
    ...(efforts ? { reasoningEfforts: efforts } : {}),
    ...(entry.nanogpt?.speechVoice ? { speechVoice: entry.nanogpt.speechVoice } : {}),
    ...(entry.pricing ? { pricing: entry.pricing } : {}),
    architecture: {
      ...(inputModalities ? { inputModalities } : {}),
      ...(outputModalities ? { outputModalities } : {}),
    },
    prefill: { kind: 'unsupported' },
  }
}

export function nanoGptProviderRouting(settings: ChatSettings): NanoGptProviderRouting | undefined {
  const routing = settings.nanogpt?.routing
  return routing?.profileId === settings.profileId && routing.modelId === settings.model
    ? routing
    : undefined
}

export function nanoGptPrivateRouting(
  settings: ChatSettings,
  descriptor?: EndpointsDescriptor | null,
): boolean {
  const auto = descriptor?.nanogpt?.auto
  return settings.nanogpt?.privateRouting ?? (!auto?.anonymizedPricing || !!auto.zdrPricing)
}

export function nanoGptProviderIsPrivate(endpoint: ModelEndpoint): boolean {
  const privacy = endpoint.nanogpt?.privacy
  return (
    privacy?.classification === 'zdr' &&
    privacy.training !== true &&
    privacy.retainsPrompts !== true
  )
}

export function nanoGptEndpointAvailable(
  endpoint: ModelEndpoint,
  privateRouting: boolean,
): boolean {
  return (
    endpoint.nanogpt?.available === true && (!privateRouting || nanoGptProviderIsPrivate(endpoint))
  )
}

export function sortNanoGptEndpoints(
  endpoints: readonly ModelEndpoint[],
  sort: SortBy,
): ModelEndpoint[] {
  return [...endpoints].sort(
    (left, right) => nanoGptSortValue(left, sort) - nanoGptSortValue(right, sort),
  )
}

function nanoGptSortValue(endpoint: ModelEndpoint, sort: SortBy): number {
  if (sort === 'latency') return endpoint.nanogpt?.ttftMs ?? Infinity
  if (sort === 'throughput') return -(endpoint.nanogpt?.tps ?? -Infinity)
  const { prompt, completion } = endpoint.pricing
  return prompt === undefined || completion === undefined
    ? Infinity
    : Number(prompt) + Number(completion)
}

export function resolveNanoGptEndpointSelection(
  settings: ChatSettings,
  descriptor: EndpointsDescriptor | null | undefined,
  neededTokens?: number,
  excludedProviders: readonly string[] = [],
) {
  const prefs = nanoGptProviderRouting(settings)
  const privateRouting = nanoGptPrivateRouting(settings, descriptor)
  const endpoints = descriptor?.endpoints ?? []
  const eligible = endpoints.filter((endpoint) =>
    nanoGptEndpointAvailable(endpoint, privateRouting),
  )
  const checked = prefs?.order === undefined ? undefined : [...new Set(prefs.order)]
  const requested = prefs?.allowFallbacks === false ? checked?.slice(0, 1) : checked
  const permitted = requested ? new Set(requested) : undefined
  const selected = eligible.filter(
    (endpoint) => !permitted || permitted.has(providerRoutingRef(endpoint)),
  )
  const excluded = new Set(excludedProviders)
  const budget = settings.maxCompletionTokens
  const hasCapacity = (endpoint: ModelEndpoint) => {
    const maxInput = endpoint.max_prompt_tokens ?? endpoint.context_length
    const maxOutput = endpoint.max_completion_tokens
    return (
      !excluded.has(providerRoutingRef(endpoint)) &&
      !(neededTokens && maxInput > 0 && neededTokens > maxInput) &&
      !(budget && budget > 0 && maxOutput && budget > maxOutput)
    )
  }
  const fits = selected.filter(hasCapacity)
  const allManualFit = requested === undefined || fits.length === requested.length
  const blocked =
    (requested !== undefined &&
      (!descriptor?.nanogpt?.supportsProviderSelection || !allManualFit || !requested.length)) ||
    (selected.length > 0 && fits.length === 0)
  return { prefs, requested, eligible, selected: fits, blocked, privateRouting }
}

export function applyNanoGptRequestOptions(
  wire: Record<string, unknown>,
  settings: ChatSettings,
  api:
    | 'chat'
    | 'responses'
    | 'anthropic-messages'
    | 'completion'
    | 'gemini-native'
    | 'video-generation'
    | 'image-generation'
    | 'audio-generation',
  providerWire: Pick<WireProviderPrivacy, 'only' | 'order' | 'zdr'> | null,
): void {
  const prefs = nanoGptProviderRouting(settings)
  const opts = settings.nanogpt
  const privateRouting = providerWire ? providerWire.zdr === true : nanoGptPrivateRouting(settings)
  const provider = {
    ...(privateRouting ? { zdr: true } : {}),
    ...(providerWire?.only ? { only: providerWire.only, order: providerWire.order } : {}),
    ...(!providerWire?.only && prefs?.dynamicSort ? { sort: prefs.sort ?? 'price' } : {}),
    ...(prefs?.allowFallbacks === false ? { allow_fallbacks: false } : {}),
    ...(prefs?.requireParameters ? { require_parameters: true } : {}),
    ...(prefs?.quantizations?.length ? { quantizations: prefs.quantizations } : {}),
    ...(prefs?.minQuantization ? { min_quantization: prefs.minQuantization } : {}),
    ...(prefs?.maxPrice ? { max_price: prefs.maxPrice } : {}),
    ...(prefs?.preferredMinThroughput !== undefined
      ? { preferred_min_throughput: prefs.preferredMinThroughput }
      : {}),
    ...(prefs?.preferredMaxLatency !== undefined
      ? { preferred_max_latency: prefs.preferredMaxLatency }
      : {}),
  }
  if (Object.keys(provider).length) wire.provider = provider
  if (opts?.payAsYouGo) wire.billing_mode = 'paygo'
  delete wire.plugins
  delete wire.transforms
  delete wire.user
  delete wire.metadata
  if (api === 'responses') wire.store = false
  if (api === 'chat') {
    wire.usage = { include: true }
    if (wire.stream === true) wire.stream_options = { include_usage: true }
    if (opts?.webSearch) wire.web_search = { enabled: true }
    if (opts?.byok) wire.byok = { enabled: true, disableFallbacks: true }
    if (opts?.cacheCapableOnly) {
      wire.caching = true
      if (opts.stickyCacheProvider) wire.stickyProvider = true
    }
  }
  if (api === 'chat' || api === 'anthropic-messages') {
    applyNanoGptClaudeCache(wire, settings, api)
  }
  const fallbacks = [...new Set(opts?.fallbackModels ?? [])].filter(
    (model) => model !== settings.model,
  )
  if (fallbacks.length && (api === 'chat' || api === 'responses' || api === 'anthropic-messages')) {
    if (fallbacks.length > 3) throw new Error('NanoGPT can try up to four models per request.')
    if (
      opts?.webSearch ||
      [settings.model, ...fallbacks].some((id) =>
        /^(?:private\/|tee\/|presets\/|auto-model$)|:online\b/iu.test(id),
      )
    ) {
      throw new Error(
        'NanoGPT model fallback does not support the selected model or search add-on.',
      )
    }
    wire.models = fallbacks
  }
}

export function supportsNanoGptClaudeCache(model: string): boolean {
  return /^(?:anthropic\/)?claude-/iu.test(model)
}

function applyNanoGptClaudeCache(
  wire: Record<string, unknown>,
  { model, anthropicCache }: ChatSettings,
  api: 'chat' | 'anthropic-messages',
): void {
  const { mode, ttl, breakpointIndex = -2 } = anthropicCache
  if (mode === 'off' || !supportsNanoGptClaudeCache(model) || !Array.isArray(wire.messages)) return
  const boundary =
    breakpointIndex < 0 ? wire.messages.length + breakpointIndex : breakpointIndex - 1
  const message = wire.messages[boundary] as { content?: unknown } | undefined
  if (!message) return
  if (api === 'chat' && mode === 'automatic') {
    wire.prompt_caching = { enabled: true, ttl, cut_after_message_index: boundary }
    return
  }

  const blocks: unknown[] =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content)
        ? message.content
        : []
  const text = [...blocks].reverse().find((block): block is { type: 'text'; text: string } => {
    if (!block || typeof block !== 'object') return false
    const part = block as { type?: unknown; text?: unknown }
    return part.type === 'text' && typeof part.text === 'string' && part.text.length > 0
  })
  if (!text) return
  const marker = { type: 'ephemeral', ...(ttl === '1h' ? { ttl } : {}) }
  message.content = blocks.map((block) =>
    block === text ? { ...text, cache_control: marker } : block,
  )
  if (api === 'chat') wire.prompt_caching = { enabled: true, ttl, explicit_cache_control: true }
}
