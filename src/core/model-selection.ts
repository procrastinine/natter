import {
  deterministicStructuralModelId,
  deterministicStructuralModelIdentity,
  reviewedModelIdsForSwitch,
} from './model-ids'
import type { ConnectionKind } from './types'

interface ModelCandidate {
  id: string
  nanogpt?: { aliases: string[]; available: boolean }
}

function hasOpenRouterVariantSuffix(modelId: string): boolean {
  return /:(?:free|thinking)$/iu.test(modelId)
}

export function pickEquivalentModelId(
  sourceModelId: string,
  candidates: readonly ModelCandidate[],
): string | null {
  const exact = candidates.find((candidate) => candidate.id === sourceModelId)
  if (exact) return exact.id
  const sourceKey = deterministicStructuralModelId(sourceModelId)
  const compatible = candidates.filter(
    (candidate) => deterministicStructuralModelId(candidate.id) === sourceKey,
  )
  return (
    compatible.find((candidate) => !hasOpenRouterVariantSuffix(candidate.id))?.id ??
    compatible[0]?.id ??
    null
  )
}

export function forceEquivalentModelIdForConnection(
  sourceModelId: string,
  kind: ConnectionKind,
  candidates: readonly ModelCandidate[] = [],
): string | null {
  if (!sourceModelId) return null
  const candidate = pickEquivalentModelId(sourceModelId, candidates)
  if (candidate) return normalizeForcedModelIdForConnection(candidate, kind)
  const identity = deterministicStructuralModelIdentity(sourceModelId)
  if (kind === 'openrouter') {
    if (sourceModelId.includes('/')) return sourceModelId
    return identity.provider ? `${identity.provider}/${identity.slug}` : null
  }
  const targetProvider = providerForConnectionKind(kind)
  if (!targetProvider) return null
  if (identity.provider !== targetProvider) return null
  // OpenRouter encodes GPT-5.6 Pro as a routing alias; native OpenAI uses
  // `reasoning.mode: "pro"` and has no corresponding model slug.
  if (
    kind === 'openai-compatible' &&
    /^gpt-5:6-(?:sol|terra|luna)-pro$/u.test(identity.compatSlug)
  ) {
    return null
  }
  return normalizeForcedModelIdForConnection(identity.slug, kind)
}

export function resolveModelIdFromCatalog(
  sourceModelId: string,
  kind: ConnectionKind,
  candidates: readonly ModelCandidate[],
  nanoGptSourceKind?: ConnectionKind,
): string {
  if (nanoGptSourceKind) {
    return pickNanoGptEquivalentModelId(sourceModelId, nanoGptSourceKind, kind, candidates) ?? ''
  }
  return (
    forceEquivalentModelIdForConnection(sourceModelId, kind, candidates) ??
    (candidates.length === 1 ? candidates[0]?.id : '') ??
    ''
  )
}

export function modelLooksForeignForProfile(kind: ConnectionKind, modelId: string): boolean {
  const provider = deterministicStructuralModelIdentity(modelId).provider
  if (!provider) return false
  switch (kind) {
    case 'openrouter':
      return !modelId.includes('/') && ['openai', 'anthropic', 'google'].includes(provider)
    case 'openai-compatible':
      return provider !== 'openai'
    case 'anthropic':
      return provider !== 'anthropic'
    case 'google':
      return provider !== 'google'
    case 'custom':
    case 'nanogpt':
    case 'llama-server':
      return false
  }
}

function providerForConnectionKind(kind: ConnectionKind): string | null {
  switch (kind) {
    case 'openai-compatible':
      return 'openai'
    case 'anthropic':
      return 'anthropic'
    case 'google':
      return 'google'
    case 'openrouter':
    case 'nanogpt':
    case 'custom':
    case 'llama-server':
      return null
  }
}

function normalizeForcedModelIdForConnection(modelId: string, kind: ConnectionKind): string {
  if (kind !== 'google') return modelId
  if (/^(?:models|publishers)\//u.test(modelId)) return modelId
  const identity = deterministicStructuralModelIdentity(modelId, 'google')
  return `models/${identity.slug}`
}

export function pickNanoGptEquivalentModelId(
  sourceId: string,
  sourceKind: ConnectionKind,
  targetKind: ConnectionKind,
  candidates: readonly ModelCandidate[],
): string | null {
  if (!sourceId || /^(private\/|tee\/|presets\/|auto-model$)|:/iu.test(sourceId)) return null
  const available = candidates.filter((candidate) => candidate.nanogpt?.available !== false)
  const exact = available.find((candidate) => candidate.id === sourceId)
  if (exact && (sourceId.includes('/') || sourceKind === targetKind)) return exact.id
  const names = reviewedModelIdsForSwitch(sourceId, sourceKind, targetKind)
  const supportedIds = new Set(names)
  if (sourceKind === 'openai-compatible' && targetKind === 'nanogpt')
    supportedIds.add(`openai/${sourceId}`)
  if (
    sourceKind === 'nanogpt' &&
    targetKind === 'openai-compatible' &&
    sourceId.startsWith('openai/')
  ) {
    supportedIds.add(sourceId.slice('openai/'.length))
  }
  const matches = available.filter((candidate) => {
    const id = targetKind === 'google' ? candidate.id.replace(/^models\//u, '') : candidate.id
    return supportedIds.has(id) || candidate.nanogpt?.aliases.includes(sourceId)
  })
  return matches.length === 1 ? (matches[0]?.id ?? null) : null
}
