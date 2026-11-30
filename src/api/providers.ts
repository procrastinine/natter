// OpenRouter `/endpoints` + `/models` response normalizers.
//
// Wire payloads are snake_case and can include fields outside the consumer's
// concern. The normalizer reduces them to a compact TypeScript shape defined
// in `src/core/types.ts` (`ModelEndpoint`, `ModelListEntry`) so downstream
// consumers don't have to defensively check random fields.
//
// Non-OpenRouter `/v1/models` responses are OpenAI-compatible bare lists:
// `{ data: [{ id, object, created, owned_by }, ...] }`. No capability data;
// the hooks layer merges with bundled capability tables.

import { FULL_EFFORT } from '../core/quirks'
import type {
  ConnectionKind,
  EffortLevel,
  EndpointsDescriptor,
  ModelEndpoint,
  ModelListEntry,
  PercentileBucket,
  ReasoningCapability,
} from '../core/types'
import { normalizeDataPolicy } from './privacy-scrape'

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: string[] = []
  for (const item of v) {
    if (typeof item === 'string') out.push(item)
  }
  return out.length ? out : undefined
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, unknown>
  }
  return undefined
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asPositiveNumber(v: unknown): number | undefined {
  const n = asNumber(v)
  return n !== undefined && n > 0 ? n : undefined
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function asEfforts(v: unknown): EffortLevel[] | undefined {
  const names = asStringArray(v)
  return names && FULL_EFFORT.filter((effort) => names.includes(effort))
}

function openRouterReasoningCapability(value: unknown): ReasoningCapability | undefined {
  const reasoning = asRecord(value)
  if (!reasoning) return undefined
  const defaultEffort = FULL_EFFORT.find((effort) => effort === reasoning.default_effort)
  const mandatory = asBoolean(reasoning.mandatory)
  const defaultEnabled =
    asBoolean(reasoning.default_enabled) ?? (mandatory === true ? true : undefined)
  return {
    efforts:
      reasoning.supported_efforts === null
        ? FULL_EFFORT
        : (asEfforts(reasoning.supported_efforts) ?? []),
    supportsBudget: reasoning.supports_max_tokens === true,
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(defaultEnabled !== undefined ? { defaultEnabled } : {}),
    ...(mandatory !== undefined ? { canDisable: !mandatory } : {}),
  }
}

export function readOpenRouterModelReasoning(
  raw: unknown,
  modelId: string,
): ReasoningCapability | undefined {
  const data = asRecord(raw)?.data
  if (!Array.isArray(data)) return undefined
  const model: unknown = data.find((row) => asRecord(row)?.id === modelId)
  return openRouterReasoningCapability(asRecord(model)?.reasoning)
}

function nanoGptPricing(
  value: unknown,
  scale: 'million' | 'thousand',
): NonNullable<ModelListEntry['pricing']> {
  const raw = asRecord(value)
  const rates: NonNullable<ModelListEntry['pricing']> = {}
  const tokenScale = scale === 'million' ? 1_000_000 : 1_000
  const prompt = asNumber(raw?.prompt ?? raw?.inputPer1kTokens)
  const completion = asNumber(raw?.completion ?? raw?.outputPer1kTokens)
  const cacheRead = asNumber(raw?.cacheReadInputPer1kTokens)
  const cacheWrite = asNumber(raw?.cacheWriteInputPer1kTokens)
  const cacheWriteLong = asNumber(raw?.cacheWriteInputPer1kTokens1h)
  if (prompt !== undefined) rates.prompt = String(prompt / tokenScale)
  if (completion !== undefined) rates.completion = String(completion / tokenScale)
  if (cacheRead !== undefined) rates.input_cache_read = String(cacheRead / 1_000)
  if (cacheWrite !== undefined) rates.input_cache_write = String(cacheWrite / 1_000)
  if (cacheWriteLong !== undefined) rates.input_cache_write_1h = String(cacheWriteLong / 1_000)
  return rates
}

function nanoGptParameters(features: Record<string, unknown>): string[] {
  const parameters = ['temperature', 'top_p', 'max_tokens', 'stop']
  if (
    features.reasoning === true ||
    features.reasoningAlwaysOn === true ||
    features.reasoningEfforts
  ) {
    parameters.push('reasoning', 'include_reasoning')
  }
  if (features.tool_calling === true || features.toolCalling === true) {
    parameters.push('tools', 'tool_choice')
  }
  if (features.parallel_tool_calls === true) parameters.push('parallel_tool_calls')
  if (features.structured_output === true || features.structuredOutput === true) {
    parameters.push('response_format', 'structured_outputs')
  }
  return parameters
}

function normalizeNanoGptEndpoint(raw: unknown): ModelEndpoint | null {
  const row = asRecord(raw)
  const provider = asString(row?.provider)
  if (!row || !provider) return null
  const features = asRecord(row.features) ?? {}
  const privacy = asRecord(row.privacy)
  const reasoningEfforts = asEfforts(features.reasoningEfforts ?? row.supportedReasoningEfforts)
  const available = row.available === true
  const maxInput = asPositiveNumber(row.maxInputTokens)
  const maxOutput = asPositiveNumber(row.maxOutputTokens)
  const imageSupport = asBoolean(features.imageInput)
  const endpoint: ModelEndpoint = {
    provider_name: provider,
    provider_slug: provider,
    context_length: maxInput ?? 0,
    supported_parameters: nanoGptParameters({
      ...features,
      toolCalling: features.toolCalling ?? row.supportsTools,
      reasoningEfforts,
    }),
    pricing: nanoGptPricing(
      asRecord(row.effectivePricing)?.effective_price ?? row.pricing,
      'thousand',
    ),
    ...(maxInput !== undefined ? { max_prompt_tokens: maxInput } : {}),
    ...(maxOutput !== undefined ? { max_completion_tokens: maxOutput } : {}),
    ...(imageSupport === undefined
      ? {}
      : { architecture: { input_modalities: imageSupport ? ['text', 'image'] : ['text'] } }),
  }
  const displayName = asString(row.displayName)
  const quantization = asString(row.quantization)
  const caching = asBoolean(features.promptCaching ?? row.supportsPromptCaching)
  if (displayName) endpoint.provider_display_name = displayName
  if (quantization) endpoint.quantization = quantization
  if (caching !== undefined) endpoint.supports_implicit_caching = caching
  endpoint.nanogpt = {
    available,
    ...(privacy
      ? {
          privacy: {
            classification: asString(privacy.classification),
            training: asBoolean(privacy.training),
            retainsPrompts: asBoolean(privacy.retainsPrompts),
          },
        }
      : {}),
    region: asString(asRecord(row.region)?.label),
    tps: asNumber(row.tps),
    ttftMs: asNumber(row.ttftMs),
    uptimePct: asNumber(asRecord(row.uptime)?.uptimePct),
    reasoningEfforts,
    reasoningAlwaysOn: asBoolean(features.reasoningAlwaysOn),
  }
  return endpoint
}

function normalizeNanoGptEndpoints(raw: unknown): EndpointsDescriptor | null {
  const root = asRecord(raw)
  const modelId = asString(root?.canonicalId)
  const supportsProviderSelection = asBoolean(root?.supportsProviderSelection)
  if (!root || !modelId || supportsProviderSelection === undefined) return null
  const rows = supportsProviderSelection ? root.providers : root.providerDetails
  const endpoints = Array.isArray(rows)
    ? rows.map(normalizeNanoGptEndpoint).filter((row) => row !== null)
    : []
  const name = asString(root.displayName)
  const autoPricing = asRecord(root.autoPricing)
  const pricing = nanoGptPricing(
    asRecord(root.defaultEffectivePricing)?.effective_price ??
      root.defaultPrice ??
      autoPricing?.anonymized,
    'thousand',
  )
  const zdrPricing = nanoGptPricing(autoPricing?.zdr, 'thousand')
  const anonymizedPricing = nanoGptPricing(autoPricing?.anonymized, 'thousand')
  const tps = asNumber(root.autoTps)
  const ttftMs = asNumber(root.autoTtftMs)
  const auto =
    endpoints.length ||
    Object.keys(pricing).length ||
    Object.keys(zdrPricing).length ||
    Object.keys(anonymizedPricing).length ||
    tps !== undefined ||
    ttftMs !== undefined
      ? {
          pricing,
          ...(Object.keys(zdrPricing).length ? { zdrPricing } : {}),
          ...(Object.keys(anonymizedPricing).length ? { anonymizedPricing } : {}),
          ...(tps === undefined ? {} : { tps }),
          ...(ttftMs === undefined ? {} : { ttftMs }),
        }
      : undefined
  return {
    modelId,
    ...(name ? { name } : {}),
    endpoints,
    nanogpt: { supportsProviderSelection, ...(auto ? { auto } : {}) },
  }
}

function normalizePricing(v: unknown): Record<string, string | undefined> | undefined {
  const obj = asRecord(v)
  if (!obj) return undefined
  const out: Record<string, string | undefined> = {}
  let found = false
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'string' || typeof val === 'number') {
      out[k] = String(val)
      found = true
    }
  }
  return found ? out : undefined
}

function normalizePercentile(v: unknown): PercentileBucket | undefined {
  const obj = asRecord(v)
  if (!obj) return undefined
  const out: PercentileBucket = {}
  let found = false
  for (const key of ['p50', 'p75', 'p90', 'p99'] as const) {
    const n = asNumber(obj[key])
    if (n !== undefined) {
      out[key] = n
      found = true
    }
  }
  return found ? out : undefined
}

function normalizeArchitecture(v: unknown): ModelEndpoint['architecture'] | undefined {
  const obj = asRecord(v)
  if (!obj) return undefined
  const out: NonNullable<ModelEndpoint['architecture']> = {}
  const im = asStringArray(obj.input_modalities) ?? asStringArray(obj.inputModalities)
  const om = asStringArray(obj.output_modalities) ?? asStringArray(obj.outputModalities)
  const tok = asString(obj.tokenizer)
  if (im) out.input_modalities = im
  if (om) out.output_modalities = om
  if (tok) out.tokenizer = tok
  return Object.keys(out).length > 0 ? out : undefined
}

// Normalize one endpoint row from the /endpoints payload.
export function normalizeEndpoint(raw: unknown): ModelEndpoint | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const provider_name = asString(obj.provider_name)
  const supported_parameters = asStringArray(obj.supported_parameters)
  const context_length = asNumber(obj.context_length)
  if (!provider_name || !supported_parameters || context_length === undefined) {
    return null
  }
  const endpoint: ModelEndpoint = {
    provider_name,
    supported_parameters,
    context_length,
    pricing: normalizePricing(obj.pricing) ?? {},
  }
  const id = asString(obj.id)
  if (id) endpoint.id = id
  const providerDisplayName =
    asString(obj.provider_display_name) ?? asString(asRecord(obj.provider_info)?.displayName)
  if (providerDisplayName) endpoint.provider_display_name = providerDisplayName
  const providerSlug =
    asString(obj.provider_slug) ?? asString(obj.tag) ?? asString(asRecord(obj.provider_info)?.slug)
  if (providerSlug) endpoint.provider_slug = providerSlug
  const providerModelId = asString(obj.provider_model_id)
  if (providerModelId) endpoint.provider_model_id = providerModelId
  const rawPolicy = asRecord(obj.data_policy) ?? asRecord(asRecord(obj.provider_info)?.dataPolicy)
  const dataPolicy = rawPolicy ? normalizeDataPolicy(rawPolicy) : null
  if (dataPolicy) endpoint.data_policy = dataPolicy
  const mpt = asNumber(obj.max_prompt_tokens)
  if (mpt !== undefined) endpoint.max_prompt_tokens = mpt
  const mct = asNumber(obj.max_completion_tokens)
  if (mct !== undefined) endpoint.max_completion_tokens = mct
  const sic = obj.supports_implicit_caching
  if (typeof sic === 'boolean') endpoint.supports_implicit_caching = sic
  const q = asString(obj.quantization)
  if (q) endpoint.quantization = q
  const status = asString(obj.status)
  if (status) endpoint.status = status
  const u5 = asNumber(obj.uptime_last_5m)
  if (u5 !== undefined) endpoint.uptime_last_5m = u5
  const u30 = asNumber(obj.uptime_last_30m)
  if (u30 !== undefined) endpoint.uptime_last_30m = u30
  const u1d = asNumber(obj.uptime_last_1d)
  if (u1d !== undefined) endpoint.uptime_last_1d = u1d
  const lat = normalizePercentile(obj.latency_last_30m)
  if (lat) endpoint.latency_last_30m = lat
  const through = asRecord(obj.throughput_last_30m)
  if (through) endpoint.throughput_last_30m = through
  const arch = normalizeArchitecture(obj.architecture)
  if (arch) endpoint.architecture = arch
  return endpoint
}

// Normalize an /endpoints response. OpenRouter wraps the payload in `data`;
// some compatible gateways skip the envelope.
export function normalizeEndpointsResponse(
  raw: unknown,
  kind?: ConnectionKind,
): EndpointsDescriptor | null {
  if (kind === 'nanogpt') return normalizeNanoGptEndpoints(raw)
  let root = asRecord(raw)
  if (!root) return null
  const dataField = asRecord(root.data)
  if (dataField) root = dataField
  const modelId = asString(root.id) ?? asString(root.canonical_slug)
  if (!modelId) return null
  const rawEndpoints = root.endpoints
  const endpoints: ModelEndpoint[] = []
  if (Array.isArray(rawEndpoints)) {
    for (const row of rawEndpoints) {
      const normalized = normalizeEndpoint(row)
      if (normalized) endpoints.push(normalized)
    }
  }
  const out: EndpointsDescriptor = { modelId, endpoints }
  const name = asString(root.name)
  if (name) out.name = name
  const description = asString(root.description)
  if (description) out.description = description
  const cl = asPositiveNumber(root.context_length)
  if (cl !== undefined) out.contextLength = cl
  const arch = normalizeArchitecture(root.architecture)
  if (arch) out.architecture = arch
  return out
}

// Normalize an /models response (OpenRouter or OpenAI-compatible bare list).
// OpenRouter rows include capability data; OpenAI-compat rows include just
// `{ id, object, created, owned_by }` which leaves capability fields empty —
// callers merge with bundled capability tables.
export function normalizeModelsResponse(raw: unknown, kind?: ConnectionKind): ModelListEntry[] {
  const root = asRecord(raw)
  if (!root) return []
  const data = root.data
  if (!Array.isArray(data)) return []
  const out: ModelListEntry[] = []
  for (const row of data) {
    const obj = asRecord(row)
    if (!obj) continue
    const id = asString(obj.id)
    if (!id) continue
    const entry: ModelListEntry = { id }
    if (kind === 'openrouter') {
      const reasoning = openRouterReasoningCapability(obj.reasoning)
      if (reasoning) entry.reasoning = reasoning
    }
    const slug = asString(obj.canonical_slug)
    if (slug) entry.canonicalSlug = slug
    const name = asString(obj.name)
    if (name) entry.name = name
    const description = asString(obj.description)
    if (description) entry.description = description
    const created = asNumber(obj.created)
    if (created !== undefined) entry.created = created
    // OpenRouter returns `context_length` at the top level; llama.cpp /v1/models
    // tucks it under `meta.n_ctx_train` (training context); Ollama uses
    // `model_info.general.context_length` or similar. Try each so local
    // servers get a real numeric cap instead of the permissive default.
    let cl = asPositiveNumber(obj.context_length)
    if (cl === undefined) {
      const meta = asRecord(obj.meta)
      cl = asPositiveNumber(meta?.n_ctx_train) ?? asPositiveNumber(meta?.n_ctx)
    }
    if (cl === undefined) {
      const mi = asRecord(obj.model_info)
      cl = asPositiveNumber(mi?.context_length)
    }
    if (cl !== undefined) entry.contextLength = cl
    const arch = asRecord(obj.architecture)
    if (arch) {
      const normalized: NonNullable<ModelListEntry['architecture']> = {}
      const im = asStringArray(arch.input_modalities)
      const om = asStringArray(arch.output_modalities)
      const tok = asString(arch.tokenizer)
      if (im) normalized.inputModalities = im
      if (om) normalized.outputModalities = om
      if (tok) normalized.tokenizer = tok
      if (Object.keys(normalized).length > 0) entry.architecture = normalized
    }
    const pricing =
      kind === 'nanogpt'
        ? nanoGptPricing(asRecord(obj.effective_pricing)?.effective_price ?? obj.pricing, 'million')
        : normalizePricing(obj.pricing)
    if (pricing) entry.pricing = pricing
    const tp = asRecord(obj.top_provider)
    if (tp) entry.topProvider = tp
    const prl = asRecord(obj.per_request_limits)
    if (prl) entry.perRequestLimits = prl
    const sp = asStringArray(obj.supported_parameters)
    if (sp) entry.supportedParameters = sp
    if (kind === 'nanogpt') {
      const features = asRecord(obj.capabilities) ?? {}
      const reasoningEfforts = asEfforts(obj.reasoning_efforts)
      if (features.pdf_upload === true && !entry.architecture?.inputModalities?.includes('file')) {
        entry.architecture = {
          ...entry.architecture,
          inputModalities: [...(entry.architecture?.inputModalities ?? ['text']), 'file'],
        }
      }
      const serviceTiers = asStringArray(obj.supported_service_tiers)
      entry.supportedParameters = nanoGptParameters({ ...features, reasoningEfforts })
      if (serviceTiers?.length) entry.supportedParameters.push('service_tier')
      entry.nanogpt = {
        aliases: asStringArray(obj.aliases) ?? [],
        available: obj.available !== false,
        maxOutputTokens: asPositiveNumber(obj.max_output_tokens),
        reasoningEfforts,
        serviceTiers,
        subscriptionIncluded: asBoolean(asRecord(obj.subscription)?.included),
        speechVoice: asStringArray(asRecord(obj.supported_parameters)?.voices)?.[0],
      }
    }
    const dp = asRecord(obj.default_parameters)
    if (dp) {
      const numericDefaults: Record<string, number> = {}
      for (const [k, v] of Object.entries(dp)) {
        const n = asNumber(v)
        if (n !== undefined) numericDefaults[k] = n
      }
      if (Object.keys(numericDefaults).length > 0) entry.defaultParameters = numericDefaults
    }
    const exp = asString(obj.expiration_date)
    if (exp) entry.expirationDate = exp
    const kc = asString(obj.knowledge_cutoff)
    if (kc) entry.knowledgeCutoff = kc
    const hf = asString(obj.hugging_face_id)
    if (hf) entry.huggingFaceId = hf
    const links = asRecord(obj.links)
    if (links) {
      const details = asString(links.details)
      if (details) entry.links = { details }
    }
    out.push(entry)
  }
  return out
}
