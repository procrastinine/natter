import { fetchEndpoints, fetchModels, type ModelsQueryString } from '../api/models'
import { fetchPrivacyScrape, readCachedPrivacyPayload } from '../api/privacy-scrape'
import { modelsCacheKey } from '../core/cache-keys'
import { connectionHttpProfile } from '../core/connection-dispatch-proof'
import type { CorsProxyConfig } from '../core/cors-proxy'
import type {
  ConfigurationRequestRevision,
  ConnectionProfile,
  ModelsQuery,
  ProfileId,
} from '../core/types'
import { requestConfigurationModelResolution } from './configuration-model-resolution-capability'
import type { CachedEndpointsRow, CachedModelsRow, CachedPrivacyPolicyRow } from './db-rows'
import {
  EMPTY_PRIVACY_POLICY_RETRY_MS,
  ENDPOINTS_TTL_MS,
  isFresh,
  MODELS_TTL_MS,
  PRIVACY_POLICY_TTL_MS,
} from './discovery-cache-policy'
import { captureKeyProofForDispatch } from './keys'
import { withCoordinationLock } from './locks'
import { clearCachedModels, getCachedEndpoints, getCachedModels } from './models-cache'
import { getCachedPrivacyPolicy } from './privacy-cache'
import {
  type ConnectionDiscoverySnapshot,
  connectionDiscoveryRevisionKey,
  type DiscoveryCachePutResult,
  type DiscoveryModelsPutResult,
  type WorkspaceReadAuthority,
  type WorkspaceWriteAuthority,
} from './workspace-protocol'
import { getWorkspaceRepository } from './workspace-repository'
import { runWorkspaceAction } from './workspace-runtime'

interface DiscoveryRefreshOptions<Row = never> {
  authority?: WorkspaceWriteAuthority
  signal?: AbortSignal
  force?: boolean
  forceBaselineFetchedAt?: number | null
  timeoutMs?: number
  apiKey?: string
  expectedRevision?: ConfigurationRequestRevision
  baseline?: Row | null
}

export const configurationDiscoveryApplication = Object.freeze({
  policy: Object.freeze({
    modelsTtlMs: MODELS_TTL_MS,
    endpointsTtlMs: ENDPOINTS_TTL_MS,
    privacyTtlMs: PRIVACY_POLICY_TTL_MS,
    emptyPrivacyRetryMs: EMPTY_PRIVACY_POLICY_RETRY_MS,
  }),
  refreshModels: refreshModelsDiscovery,
  refreshEndpoints: refreshEndpointsDiscovery,
  refreshPrivacy: refreshPrivacyDiscovery,
  isFresh,
  clearModels(profileId: ProfileId, query: ModelsQuery): Promise<void> {
    return clearCachedModels(profileId, query)
  },
})

interface PrivacyRefreshOptions extends DiscoveryRefreshOptions<CachedPrivacyPolicyRow> {
  proxy: CorsProxyConfig
}

class DiscoveryResolutionError<Row> extends Error {
  override readonly cause: unknown
  readonly stale: Row | undefined

  constructor(cause: unknown, stale: Row | undefined) {
    super(cause instanceof Error ? cause.message : 'Discovery refresh failed')
    this.name = 'DiscoveryResolutionError'
    this.cause = cause
    this.stale = stale
  }
}

export function staleDiscoveryRow<Row>(error: unknown): Row | undefined {
  return error instanceof DiscoveryResolutionError ? (error.stale as Row | undefined) : undefined
}

export class DiscoveryPublicationRejectedError extends Error {
  constructor(kind: 'models' | 'endpoints' | 'privacy', profileId: ProfileId) {
    super(`DiscoveryPublicationRejected:${kind}:${profileId}`)
    this.name = 'DiscoveryPublicationRejectedError'
  }
}

export async function resolveModelsDiscovery(
  profile: ConnectionProfile,
  query: ModelsQuery,
  options: DiscoveryRefreshOptions<CachedModelsRow> = {},
): Promise<CachedModelsRow> {
  const queryKey = modelsCacheKey(query)
  return runDiscoveryResolution(
    profile,
    `models:${queryKey}`,
    options,
    async (authority, target, signal) => {
      const revision = connectionDiscoveryRevisionKey(target.revision)
      const cached = await resolveDiscoveryBaseline(
        options,
        revision,
        (row) => cacheSatisfiesRefresh(row.fetchedAt, MODELS_TTL_MS, options),
        () => getCachedModels(profile.id, query, authority),
      )
      signal.throwIfAborted()
      if (cacheSatisfiesRefresh(cached?.fetchedAt, MODELS_TTL_MS, options)) {
        requestConfigurationModelResolution()
        return cached as CachedModelsRow
      }
      let payload: unknown
      try {
        payload = await fetchModels(
          {
            profile: target.profile,
            apiKey: await discoveryApiKey(target, authority, options.apiKey),
          },
          modelsQueryString(query),
          {
            signal,
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          },
        )
      } catch (error) {
        throw new DiscoveryResolutionError(error, cached)
      }
      signal.throwIfAborted()
      const row: CachedModelsRow = {
        profileId: target.profile.id,
        profileRevision: revision,
        queryKey,
        fetchedAt: nextDiscoveryFetchedAt(cached),
        payload,
      }
      const publication = await publishDiscoveryRow(authority, target.revision, {
        kind: 'discovery.models.put',
        row,
      })
      if (!publication.accepted) {
        throw new DiscoveryPublicationRejectedError('models', target.profile.id)
      }
      if (!publication.cached) requestConfigurationModelResolution(row)
      return row
    },
  )
}

async function refreshModelsDiscovery(
  profile: ConnectionProfile,
  query: ModelsQuery,
  options: DiscoveryRefreshOptions<CachedModelsRow> = {},
): Promise<void> {
  await resolveModelsDiscovery(profile, query, options)
}

export async function resolveEndpointsDiscovery(
  profile: ConnectionProfile,
  modelId: string,
  options: DiscoveryRefreshOptions<CachedEndpointsRow> = {},
): Promise<CachedEndpointsRow> {
  return runDiscoveryResolution(
    profile,
    `endpoints:${modelId}`,
    options,
    async (authority, target, signal) => {
      const revision = connectionDiscoveryRevisionKey(target.revision)
      const cached = await resolveDiscoveryBaseline(
        options,
        revision,
        (row) => cacheSatisfiesRefresh(row.fetchedAt, ENDPOINTS_TTL_MS, options),
        () => getCachedEndpoints(target.profile.id, modelId, authority),
      )
      signal.throwIfAborted()
      if (cacheSatisfiesRefresh(cached?.fetchedAt, ENDPOINTS_TTL_MS, options)) {
        return cached as CachedEndpointsRow
      }
      let payload: unknown
      try {
        payload = await fetchEndpoints(
          {
            profile: target.profile,
            apiKey: await discoveryApiKey(target, authority, options.apiKey),
          },
          modelId,
          {
            signal,
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          },
        )
      } catch (error) {
        throw new DiscoveryResolutionError(error, cached)
      }
      signal.throwIfAborted()
      const row: CachedEndpointsRow = {
        profileId: target.profile.id,
        profileRevision: revision,
        modelId,
        fetchedAt: nextDiscoveryFetchedAt(cached),
        payload,
      }
      const publication = await publishDiscoveryRow(authority, target.revision, {
        kind: 'discovery.endpoints.put',
        row,
      })
      if (!publication.accepted) {
        throw new DiscoveryPublicationRejectedError('endpoints', target.profile.id)
      }
      return row
    },
  )
}

async function refreshEndpointsDiscovery(
  profile: ConnectionProfile,
  modelId: string,
  options: DiscoveryRefreshOptions<CachedEndpointsRow> = {},
): Promise<void> {
  await resolveEndpointsDiscovery(profile, modelId, options)
}

export async function resolvePrivacyDiscovery(
  profile: ConnectionProfile,
  modelId: string,
  options: PrivacyRefreshOptions,
): Promise<CachedPrivacyPolicyRow> {
  return runDiscoveryResolution(
    profile,
    `privacy:${modelId}`,
    options,
    async (authority, target, signal) => {
      const revision = connectionDiscoveryRevisionKey(target.revision)
      const cached = await resolveDiscoveryBaseline(
        options,
        revision,
        (row) => cacheSatisfiesRefresh(row.fetchedAt, privacyCacheTtl(row), options),
        () => getCachedPrivacyPolicy(target.profile.id, modelId, authority),
      )
      signal.throwIfAborted()
      const cachedPayload = cached ? readCachedPrivacyPayload(cached.payload) : null
      const hasPolicies = cachedPayload ? Object.keys(cachedPayload.policies).length > 0 : false
      const ttl = hasPolicies ? PRIVACY_POLICY_TTL_MS : EMPTY_PRIVACY_POLICY_RETRY_MS
      if (cacheSatisfiesRefresh(cached?.fetchedAt, ttl, options)) {
        return cached as CachedPrivacyPolicyRow
      }
      let result: Awaited<ReturnType<typeof fetchPrivacyScrape>>
      try {
        result = await fetchPrivacyScrape({ proxy: options.proxy }, modelId, {
          signal,
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        })
      } catch (error) {
        throw new DiscoveryResolutionError(error, cached)
      }
      signal.throwIfAborted()
      const fetchedAt = nextDiscoveryFetchedAt(cached)
      const policies =
        Object.keys(result.raw.policies).length === 0 && hasPolicies && cachedPayload
          ? cachedPayload.policies
          : result.raw.policies
      const row: CachedPrivacyPolicyRow = {
        profileId: target.profile.id,
        profileRevision: revision,
        modelId,
        fetchedAt,
        payload: { policies, fetchedAt },
      }
      const publication = await publishDiscoveryRow(
        authority,
        target.revision,
        {
          kind: 'discovery.privacy.put',
          row,
        },
        cached ?? null,
      )
      if (!publication.accepted) {
        const winner = matchingRevision(
          await getCachedPrivacyPolicy(target.profile.id, modelId, authority),
          revision,
        )
        if (winner) return winner
        throw new DiscoveryPublicationRejectedError('privacy', target.profile.id)
      }
      return row
    },
  )
}

function nextDiscoveryFetchedAt(cached: { readonly fetchedAt: number } | undefined): number {
  return Math.max(Date.now(), (cached?.fetchedAt ?? -1) + 1)
}

async function refreshPrivacyDiscovery(
  profile: ConnectionProfile,
  modelId: string,
  options: PrivacyRefreshOptions,
): Promise<void> {
  await resolvePrivacyDiscovery(profile, modelId, options)
}

async function runDiscoveryResolution<Row>(
  profile: ConnectionProfile,
  discriminator: string,
  options: DiscoveryRefreshOptions<unknown>,
  resolve: (
    authority: WorkspaceWriteAuthority,
    target: ConnectionDiscoverySnapshot,
    signal: AbortSignal,
  ) => Promise<Row>,
): Promise<Row> {
  const execute = async (authority: WorkspaceWriteAuthority) => {
    const signal = options.signal
      ? AbortSignal.any([authority.signal, options.signal])
      : authority.signal
    signal.throwIfAborted()
    const target = options.expectedRevision
      ? expectedDiscoveryTarget(profile, options)
      : await readConnectionDiscoverySnapshot(profile.id, authority)
    if (!target) throw new Error(`DiscoveryProfileMissing:${profile.id}`)
    return withCoordinationLock(
      discoveryLockName(authority, target.revision, discriminator),
      () => resolve(authority, target, signal),
      { signal },
    )
  }
  if (options.authority) return execute(options.authority)
  return runWorkspaceAction(
    'cache-refresh',
    execute,
    options.signal ? { signal: options.signal } : {},
  )
}

async function resolveDiscoveryBaseline<Row extends { profileRevision: string; fetchedAt: number }>(
  options: DiscoveryRefreshOptions<Row>,
  revision: string,
  satisfiesRefresh: (row: Row) => boolean,
  readCurrent: () => Promise<Row | undefined>,
): Promise<Row | undefined> {
  const captured = matchingRevision(options.baseline ?? undefined, revision)
  if (captured && satisfiesRefresh(captured)) return captured
  const current = matchingRevision(await readCurrent(), revision)
  return !captured || (current && current.fetchedAt > captured.fetchedAt) ? current : captured
}

function privacyCacheTtl(row: CachedPrivacyPolicyRow): number {
  const policies = readCachedPrivacyPayload(row.payload)?.policies
  return policies && Object.keys(policies).length > 0
    ? PRIVACY_POLICY_TTL_MS
    : EMPTY_PRIVACY_POLICY_RETRY_MS
}

async function publishDiscoveryRow(
  authority: WorkspaceWriteAuthority,
  revision: ConfigurationRequestRevision,
  command:
    | { kind: 'discovery.models.put'; row: CachedModelsRow }
    | { kind: 'discovery.endpoints.put'; row: CachedEndpointsRow }
    | { kind: 'discovery.privacy.put'; row: CachedPrivacyPolicyRow },
  expectedCurrent?: CachedPrivacyPolicyRow | null,
): Promise<DiscoveryModelsPutResult | DiscoveryCachePutResult> {
  switch (command.kind) {
    case 'discovery.models.put':
      return getWorkspaceRepository()
        .execute(authority, {
          ...command,
          guard: { expectedProfileRevision: revision },
        })
        .then((envelope) => envelope.value)
    case 'discovery.endpoints.put':
      return getWorkspaceRepository()
        .execute(authority, {
          ...command,
          guard: { expectedProfileRevision: revision },
        })
        .then((envelope) => envelope.value)
    case 'discovery.privacy.put':
      return getWorkspaceRepository()
        .execute(authority, {
          ...command,
          guard: {
            expectedProfileRevision: revision,
            ...(expectedCurrent !== undefined ? { expectedCurrent } : {}),
          },
        })
        .then((envelope) => envelope.value)
  }
}

function matchingRevision<Row extends { profileRevision: string }>(
  row: Row | undefined,
  revision: string,
): Row | undefined {
  return row?.profileRevision === revision ? row : undefined
}

function cacheSatisfiesRefresh(
  fetchedAt: number | undefined,
  ttlMs: number,
  options: DiscoveryRefreshOptions<unknown>,
): boolean {
  if (options.force) {
    return (
      fetchedAt !== undefined &&
      options.forceBaselineFetchedAt !== undefined &&
      fetchedAt !== options.forceBaselineFetchedAt
    )
  }
  return fetchedAt !== undefined && isFresh(fetchedAt, ttlMs)
}

function discoveryLockName(
  authority: WorkspaceWriteAuthority,
  revision: ConfigurationRequestRevision,
  discriminator: string,
): string {
  return [
    'discovery',
    authority.workspaceId,
    authority.replacementEpoch,
    connectionDiscoveryRevisionKey(revision),
    discriminator,
  ].join(':')
}

async function discoveryApiKey(
  target: ConnectionDiscoverySnapshot,
  authority: WorkspaceWriteAuthority,
  capturedApiKey: string | undefined,
): Promise<string> {
  if (capturedApiKey !== undefined) return capturedApiKey
  return target.primaryKey
    ? captureKeyProofForDispatch(target.primaryKey).resolve({}, authority)
    : ''
}

async function readConnectionDiscoverySnapshot(
  profileId: ProfileId,
  authority: WorkspaceReadAuthority,
): Promise<ConnectionDiscoverySnapshot | undefined> {
  return getWorkspaceRepository()
    .query(authority, { kind: 'configuration.discovery-snapshot', profileId })
    .then((result) => result.value)
}

function expectedDiscoveryTarget(
  profile: ConnectionProfile,
  options: DiscoveryRefreshOptions<unknown>,
): ConnectionDiscoverySnapshot {
  const revision = options.expectedRevision as ConfigurationRequestRevision
  if (
    revision.profileId !== profile.id ||
    revision.requestRevision !== (profile.requestRevision ?? 0)
  ) {
    throw new Error(`DiscoveryRevisionProfileMismatch:${profile.id}`)
  }
  if (options.apiKey === undefined) {
    throw new Error(`DiscoveryCapturedKeyMissing:${profile.id}`)
  }
  return {
    profile: Object.freeze({ id: profile.id, ...connectionHttpProfile(profile) }),
    revision: structuredClone(revision),
  }
}

function modelsQueryString(query: ModelsQuery): ModelsQueryString {
  return {
    ...(query.outputModalities?.length
      ? { output_modalities: query.outputModalities.join(',') }
      : {}),
    ...(query.supportedParameters?.length
      ? { supported_parameters: query.supportedParameters.join(',') }
      : {}),
  }
}
