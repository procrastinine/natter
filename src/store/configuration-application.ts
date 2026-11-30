import {
  buildHeaders,
  fetchWithTimeout,
  readResponseJson,
  releaseResponseBodyTimeout,
} from '../api/client'
import { keyDispatchProof } from '../core/key-dispatch-proof'
import type { ChatId, NanoGptBillingReference, PresetId, ProfileId } from '../core/types'
import { executeConfigurationCommand } from './configuration-command-client'
import { configurationController } from './configuration-controller'
import { createConfigurationApplication } from './configuration-domain'
import { prepareEncryptedKey, resolveCapturedKeyProofForUse } from './keys'
import type { ConfigurationProfileSwitchPlan } from './workspace-protocol'
import { getWorkspaceRepository } from './workspace-repository'
import { runWorkspaceAction, runWorkspaceRead } from './workspace-runtime'

const configurationDomainApplication = createConfigurationApplication({
  port: { execute: executeConfigurationCommand },
  prepareKey: prepareEncryptedKey,
  loadProfileSwitchPlan: readConfigurationProfileSwitchPlan,
  loadChatPreset: readConfigurationChatPreset,
  pendingConfiguration: configurationController,
})

export const configurationApplication = configurationDomainApplication

export { NanoGptSwitchReview } from './configuration-domain'

async function readConfigurationProfileSwitchPlan(
  chatId: ChatId,
  profileId: ProfileId,
): Promise<ConfigurationProfileSwitchPlan | undefined> {
  return runWorkspaceRead('repository-query', (authority) =>
    getWorkspaceRepository()
      .query(authority, { kind: 'configuration.profile-switch-plan', chatId, profileId })
      .then((envelope) => envelope.value),
  )
}

async function readConfigurationChatPreset(presetId: PresetId) {
  return runWorkspaceRead('repository-query', (authority) =>
    getWorkspaceRepository()
      .query(authority, {
        kind: 'configuration.active-selection',
        target: {
          kind: 'chat',
          profileId: null,
          presetId,
          promptPresets: [],
          textTemplateId: null,
        },
      })
      .then((envelope) => envelope.value.preset ?? undefined),
  )
}

export async function lookupNanoGptCharge(reference: NanoGptBillingReference) {
  return runWorkspaceAction('configuration', async (permit) => {
    const repo = getWorkspaceRepository()
    const [{ value: snapshot }, { value: key }] = await Promise.all([
      repo.query(permit, {
        kind: 'configuration.discovery-snapshot',
        profileId: reference.profileId,
      }),
      repo.query(permit, { kind: 'key.get', keyId: reference.keyId }),
    ])
    if (
      snapshot?.profile.kind !== 'nanogpt' ||
      snapshot.profile.baseUrl !== reference.baseUrl ||
      !key ||
      (key.materialRevision ?? 0) !== reference.keyRevision
    ) {
      throw new Error('The original NanoGPT connection or key is unavailable.')
    }
    const apiKey = await resolveCapturedKeyProofForUse(keyDispatchProof(key), {}, permit)
    const base = snapshot.profile.baseUrl.replace(/\/+$/u, '')
    const response = await fetchWithTimeout(
      `${base}/usage/requests/${encodeURIComponent(reference.requestId)}`,
      { method: 'GET', redirect: 'error', headers: buildHeaders(snapshot.profile, apiKey) },
      { signal: permit.signal },
    )
    if (!response.ok) {
      await response.body?.cancel()
      releaseResponseBodyTimeout(response)
      const retryAfter = response.headers.get('Retry-After')
      if (response.status === 404 || response.status === 429 || response.status === 503) {
        return { kind: 'pending' as const, retryAfter }
      }
      throw new Error(`NanoGPT charge lookup returned HTTP ${response.status}.`)
    }
    const result = await readResponseJson<{ cost?: unknown; currency?: unknown }>(response)
    if (
      typeof result.cost !== 'string' ||
      !/^\d+(?:\.\d+)?$/u.test(result.cost) ||
      (result.currency !== 'USD' && result.currency !== 'XNO')
    ) {
      throw new Error('NanoGPT returned an invalid charge.')
    }
    return { kind: 'charge' as const, cost: result.cost, currency: result.currency }
  })
}
