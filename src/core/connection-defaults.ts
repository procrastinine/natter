import type { ConnectionKind } from './types'

export function isRouterKind(kind: ConnectionKind): boolean {
  return kind === 'openrouter' || kind === 'nanogpt'
}

export function connectionKindDefaults(
  kind: ConnectionKind,
  _baseUrl: string,
): {
  supportsEndpointsApi: boolean
  supportsGenerationApi: boolean
  supportsPrivacyScrape: boolean
} {
  switch (kind) {
    case 'openrouter':
      return {
        supportsEndpointsApi: true,
        supportsGenerationApi: true,
        supportsPrivacyScrape: true,
      }
    case 'nanogpt':
      return {
        supportsEndpointsApi: true,
        supportsGenerationApi: false,
        supportsPrivacyScrape: false,
      }
    case 'openai-compatible':
    case 'anthropic':
    case 'google':
    case 'llama-server':
    case 'custom':
      return {
        supportsEndpointsApi: false,
        supportsGenerationApi: false,
        supportsPrivacyScrape: false,
      }
  }
}
