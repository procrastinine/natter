import { normalizeModelsResponse } from '../api/providers'
import { listBundledEntries } from '../capabilities'
import {
  type ChatSettingsFieldPatch,
  type ChatSettingsPatch,
  type SerializedChatSettingsPatch,
  serializeChatSettingsPatch,
} from '../core/chat-metadata'
import { cloneDefaultChatSettings } from '../core/defaults'
import { GLOBAL_PREFERENCE_KEYS } from '../core/global-settings'
import {
  forceEquivalentModelIdForConnection,
  pickNanoGptEquivalentModelId,
  resolveModelIdFromCatalog,
} from '../core/model-selection'
import { defaultApiForProfile, withProfileApiDefaults } from '../core/provider-defaults'
import { RENDERING_PREFERENCES_KEY } from '../core/rendering-preferences'
import {
  SIDEBAR_COLLAPSED_FOLDERS_SETTING_KEY,
  SIDEBAR_SORT_SETTING_KEY,
} from '../core/sidebar-sort'
import {
  EMPTY_TEXT_TEMPLATE,
  normalizeTextTemplateConfig,
  type SavedTextTemplate,
} from '../core/text-templates'
import type {
  ChatId,
  ChatPreset,
  ChatSettings,
  ConnectionProfile,
  PresetId,
  ProfileId,
  PromptPresetId,
  PromptPresetKind,
} from '../core/types'
import { newId } from '../lib/ulid'
import type { ConfigurationController } from './configuration-controller'
import {
  buildConnectionProfile,
  type ConfigurationChatSwitchCommand,
  type ConfigurationDomainCommand,
  type ConfigurationDomainPort,
  type ConfigurationDomainResult,
  type ConfigurationProfileDraftInput,
} from './configuration-domain-contract'
import type { CreateKeyInput, PreparedEncryptedKey } from './key-preparation-contract'
import type {
  ConfigurationProfileSwitchPlan,
  PendingChatSettingsFieldIntent,
  PendingConfigurationAcknowledgement,
} from './workspace-protocol'

class ConfigurationDomainError extends Error {
  readonly result: ConfigurationDomainResult

  constructor(result: ConfigurationDomainResult) {
    super(configurationErrorMessage(result))
    this.name = 'ConfigurationDomainError'
    this.result = result
  }
}

export class NanoGptSwitchReview extends Error {
  readonly privacyGap: boolean
  readonly modelGap: boolean

  constructor(privacyGap: boolean, modelGap: boolean) {
    super('Review the NanoGPT connection switch.')
    this.name = 'NanoGptSwitchReview'
    this.privacyGap = privacyGap
    this.modelGap = modelGap
  }
}

export interface CreateConnectionIntent
  extends Omit<ConfigurationProfileDraftInput, 'id' | 'apiKeyRef' | 'now'> {
  readonly profileId?: ProfileId
  readonly plaintextKey?: string
  readonly keyName?: string
  readonly passphrase?: string
  readonly passphraseHint?: string
  readonly initialPresetName?: string
  readonly initialPresetModel?: string
  readonly now?: number
}

interface EditConnectionIntent {
  readonly profile: ConnectionProfile
  readonly patch: Partial<
    Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt' | 'requestRevision'>
  >
  readonly plaintextKey?: string
  readonly expectedKeyMaterialRevision?: number
  readonly resetModelChatId?: ChatId
  readonly passphrase?: string
  readonly passphraseHint?: string
  readonly now?: number
}

export interface ConfigurationApplicationDependencies {
  readonly port: ConfigurationDomainPort
  readonly prepareKey: (input: CreateKeyInput) => Promise<PreparedEncryptedKey>
  readonly loadProfileSwitchPlan: (
    chatId: ChatId,
    profileId: ProfileId,
  ) => Promise<ConfigurationProfileSwitchPlan | undefined>
  readonly loadChatPreset: (presetId: PresetId) => Promise<ChatPreset | undefined>
  readonly pendingConfiguration?: Pick<
    ConfigurationController,
    | 'stageChatSettingsFields'
    | 'stageChatSettingsReplacement'
    | 'stageRenderingPreferences'
    | 'stageSidebarFolderCollapsed'
    | 'stageWorkspaceSetting'
    | 'stageTextTemplateConfig'
    | 'stagePromptField'
    | 'flushWorkspaceEdits'
    | 'acknowledgePendingConfiguration'
    | 'rejectPendingConfiguration'
  >
}

export interface PreparedConfigurationEdit<Result = unknown> {
  commit(): Promise<Result>
  discard(): void
}

export interface ConfigurationApplication {
  createConnection(
    intent: CreateConnectionIntent,
  ): Promise<ConfigurationDomainResult<'connection.create'>>
  editConnection(
    intent: EditConnectionIntent,
  ): Promise<ConfigurationDomainResult<'connection.edit'>>
  duplicateConnection(
    profileId: ProfileId,
    options?: { name?: string; now?: number },
  ): Promise<ConfigurationDomainResult<'connection.duplicate'>>
  archiveConnection(
    profileId: ProfileId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'connection.edit'>>
  unarchiveConnection(
    profileId: ProfileId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'connection.edit'>>
  deleteConnection(
    profileId: ProfileId,
    options?: { reassignTo?: ProfileId; now?: number },
  ): Promise<ConfigurationDomainResult<'connection.delete'>>
  execute<Command extends ConfigurationDomainCommand>(
    command: Command,
  ): Promise<ConfigurationDomainResult<Command['kind']>>
  addImageOrigin(
    origin: string,
    now?: number,
  ): Promise<ConfigurationDomainResult<'image-allowlist.add'>>
  removeImageOrigin(
    origin: string,
    now?: number,
  ): Promise<ConfigurationDomainResult<'image-allowlist.remove'>>
  patchRenderingPreferences(
    patch: Extract<ConfigurationDomainCommand, { kind: 'rendering-preferences.patch' }>['patch'],
    now?: number,
  ): Promise<ConfigurationDomainResult<'rendering-preferences.patch'>>
  setSamplePromptsDismissed(
    dismissed: boolean,
    now?: number,
  ): Promise<ConfigurationDomainResult<'sample-prompts.set-dismissed'>>
  patchChatSettings(
    chatId: ChatId,
    patch: ChatSettingsPatch,
    options?: { now?: number; cancelModelResolution?: boolean },
  ): Promise<boolean>
  patchChatSettingsFields(
    chatId: ChatId,
    patches: readonly ChatSettingsFieldPatch[],
    options?: { now?: number; cancelModelResolution?: boolean },
  ): Promise<boolean>
  prepareChatSettingsFields(
    chatId: ChatId,
    patches: readonly ChatSettingsFieldPatch[],
    options?: { now?: number; cancelModelResolution?: boolean },
  ): PreparedConfigurationEdit<ConfigurationDomainResult<'chat.settings-fields-patch'>>
  preparePromptText(chatId: ChatId, slot: PromptPresetKind, text: string): PreparedConfigurationEdit
  prepareTextTemplateConfig(
    templateId: string,
    config: SavedTextTemplate['config'],
  ): PreparedConfigurationEdit
  prepareGlobalPreference(key: string, value: unknown): PreparedConfigurationEdit
  replaceChatSettings(
    chatId: ChatId,
    settings: ChatSettings,
    options?: { now?: number; presetId?: PresetId | null; cancelModelResolution?: boolean },
  ): Promise<boolean>
  switchChatProfile(input: {
    chatId: ChatId
    profileId: ProfileId
    isCurrent?: () => boolean
    allowPrivacyChange?: boolean
    allowModelChange?: boolean
    now?: number
  }): Promise<
    | ConfigurationDomainResult<'chat.switch-profile'>
    | Extract<ConfigurationDomainResult, { kind: 'configuration-noop' }>
  >
  createAndLinkChatPreset(input: {
    chatId: ChatId
    name: string
    profileId: ProfileId
    settings: ChatSettings
    lastUsedAt?: number
    now?: number
  }): Promise<ConfigurationDomainResult<'chat-preset.create-and-link'>>
  createChatPreset(input: {
    presetId?: PresetId
    name: string
    profileId: ProfileId
    settings: ChatSettings
    lastUsedAt?: number
    now?: number
  }): Promise<ConfigurationDomainResult<'chat-preset.create'>>
  duplicateChatPreset(
    sourceId: PresetId,
    options?: { copyId?: PresetId; name?: string; now?: number },
  ): Promise<ConfigurationDomainResult<'chat-preset.duplicate'>>
  applyChatPreset(
    chatId: ChatId,
    presetId: PresetId,
    now?: number,
    isCurrent?: () => boolean,
  ): Promise<boolean>
  saveChatPreset(input: {
    presetId: PresetId
    settings: ChatSettings
    chatModel?: { chatId: ChatId; modelId: string }
    now?: number
  }): Promise<ConfigurationDomainResult<'chat-preset.save'>>
  renameChatPreset(
    presetId: PresetId,
    name: string,
    now?: number,
  ): Promise<ConfigurationDomainResult<'chat-preset.update'>>
  moveChatPreset(
    presetId: PresetId,
    afterPresetId: PresetId | null,
    now?: number,
  ): Promise<ConfigurationDomainResult<'chat-preset.move'>>
  archiveChatPreset(
    presetId: PresetId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'chat-preset.set-archived'>>
  unarchiveChatPreset(
    presetId: PresetId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'chat-preset.set-archived'>>
  deleteChatPreset(
    presetId: PresetId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'chat-preset.delete'>>
  createTextTemplate(input: {
    name: string
    config?: SavedTextTemplate['config']
    now?: number
  }): Promise<SavedTextTemplate>
  createAndSelectTextTemplate(input: {
    chatId: ChatId
    name: string
    config?: SavedTextTemplate['config']
    now?: number
  }): Promise<SavedTextTemplate>
  updateTextTemplate(
    templateId: SavedTextTemplate['id'],
    patch: Partial<Pick<SavedTextTemplate, 'name' | 'config'>>,
    now?: number,
  ): Promise<void>
  deleteTextTemplate(templateId: SavedTextTemplate['id'], now?: number): Promise<void>
  commitPromptText(
    chatId: ChatId,
    slot: PromptPresetKind,
    text: string,
    now?: number,
  ): Promise<ConfigurationDomainResult<'prompt-preset.local-commit'>>
  loadPromptPreset(
    chatId: ChatId,
    presetId: PromptPresetId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'prompt-preset.load-and-pin'>>
  overwriteAndPinPromptPreset(
    chatId: ChatId,
    presetId: PromptPresetId,
    text: string,
    now?: number,
  ): Promise<ConfigurationDomainResult<'prompt-preset.overwrite-and-pin'>>
  createAndPinPromptPreset(input: {
    chatId: ChatId
    presetId?: PromptPresetId
    kind: PromptPresetKind
    name: string
    text: string
    now?: number
  }): Promise<ConfigurationDomainResult<'prompt-preset.create-and-pin'>>
  renamePromptPreset(
    presetId: PromptPresetId,
    name: string,
    now?: number,
  ): Promise<ConfigurationDomainResult<'prompt-preset.rename'>>
  deletePromptPreset(
    presetId: PromptPresetId,
    now?: number,
  ): Promise<ConfigurationDomainResult<'prompt-preset.delete'>>
}

export function createConfigurationApplication(
  dependencies: ConfigurationApplicationDependencies,
): ConfigurationApplication {
  const executePrepared = async <Command extends ConfigurationDomainCommand>(
    command: Command,
    pending: StagedPendingConfigurationCommand | null,
  ): Promise<ConfigurationDomainResult<Command['kind']>> => {
    try {
      const localApplication = pendingConfigurationOwnsCompleteLocalWorkspaceSetting(pending)
        ? {
            localApplication: (committed: ConfigurationDomainResult) => {
              if (
                committed.kind === 'missing' ||
                committed.kind === 'conflict' ||
                committed.kind === 'invalid'
              ) {
                return 'inactive' as const
              }
              acknowledgePendingConfigurationCommand(
                pending,
                committed,
                dependencies.pendingConfiguration,
              )
              return 'applied' as const
            },
          }
        : null
      const result = await dependencies.port.execute(command, localApplication ?? undefined)
      if (result.kind === 'missing' || result.kind === 'conflict' || result.kind === 'invalid') {
        throw new ConfigurationDomainError(result)
      }
      acknowledgePendingConfigurationCommand(pending, result, dependencies.pendingConfiguration)
      return result
    } catch (error) {
      rejectPendingConfigurationCommand(pending, dependencies.pendingConfiguration)
      throw error
    }
  }

  const prepare = <Command extends ConfigurationDomainCommand>(
    input: Command,
  ): PreparedConfigurationEdit<ConfigurationDomainResult<Command['kind']>> => {
    const command = structuredClone(input)
    const pending = stagePendingConfigurationCommand(command, dependencies.pendingConfiguration)
    let state:
      | { kind: 'pending' }
      | { kind: 'discarded' }
      | { kind: 'committed'; result: Promise<ConfigurationDomainResult<Command['kind']>> } = {
      kind: 'pending',
    }
    return {
      commit() {
        if (state.kind === 'committed') return state.result
        if (state.kind === 'discarded') {
          return Promise.reject(new DOMException('Configuration edit superseded.', 'AbortError'))
        }
        const result = executePrepared(command, pending)
        state = { kind: 'committed', result }
        return result
      },
      discard() {
        if (state.kind !== 'pending') return
        state = { kind: 'discarded' }
        rejectPendingConfigurationCommand(pending, dependencies.pendingConfiguration)
      },
    }
  }
  const execute = <Command extends ConfigurationDomainCommand>(command: Command) =>
    prepare(command).commit()

  const application: ConfigurationApplication = {
    execute,
    addImageOrigin(origin, now = Date.now()) {
      return execute({ kind: 'image-allowlist.add', origin, now })
    },
    removeImageOrigin(origin, now = Date.now()) {
      return execute({ kind: 'image-allowlist.remove', origin, now })
    },
    patchRenderingPreferences(patch, now = Date.now()) {
      return execute({ kind: 'rendering-preferences.patch', patch, now })
    },
    setSamplePromptsDismissed(dismissed, now = Date.now()) {
      return execute({ kind: 'sample-prompts.set-dismissed', dismissed, now })
    },
    async createConnection(intent: CreateConnectionIntent) {
      const now = intent.now ?? Date.now()
      const prepared = await prepareOptionalKey(dependencies, {
        ...(intent.plaintextKey === undefined ? {} : { plaintextKey: intent.plaintextKey }),
        name: intent.keyName ?? intent.name,
        ...(intent.passphrase === undefined ? {} : { passphrase: intent.passphrase }),
        ...(intent.passphraseHint === undefined ? {} : { passphraseHint: intent.passphraseHint }),
        now,
      })
      const profile = buildConnectionProfile({
        ...intent,
        id: intent.profileId ?? newId(),
        ...(prepared ? { apiKeyRef: prepared.record.id } : {}),
        now,
      })
      const initialPreset = intent.initialPresetName
        ? buildInitialPreset(
            profile,
            intent.initialPresetName,
            intent.initialPresetModel ?? '',
            now,
          )
        : undefined
      const result = await execute({
        kind: 'connection.create',
        profile,
        ...(prepared ? { key: prepared.record } : {}),
        ...(initialPreset ? { initialPreset } : {}),
        now,
      })
      if (prepared && result.kind === 'connection-saved') prepared.retainWrapperKey()
      return result
    },
    async editConnection(intent: EditConnectionIntent) {
      const now = intent.now ?? Date.now()
      const keyId = intent.profile.apiKeyRef ?? newId()
      const prepared = await prepareOptionalKey(dependencies, {
        ...(intent.plaintextKey === undefined ? {} : { plaintextKey: intent.plaintextKey }),
        name: intent.patch.name ?? intent.profile.name,
        id: keyId,
        materialRevision: (intent.expectedKeyMaterialRevision ?? -1) + 1,
        ...(intent.passphrase === undefined ? {} : { passphrase: intent.passphrase }),
        ...(intent.passphraseHint === undefined ? {} : { passphraseHint: intent.passphraseHint }),
        now,
      })
      const result = await execute({
        kind: 'connection.edit',
        profileId: intent.profile.id,
        patch: {
          ...intent.patch,
          ...(prepared ? { apiKeyRef: prepared.record.id } : {}),
        },
        ...(prepared ? { replacementKey: prepared.record } : {}),
        ...(intent.resetModelChatId === undefined
          ? {}
          : { resetModelChatId: intent.resetModelChatId }),
        expectedRequestRevision: intent.profile.requestRevision ?? 0,
        now,
      })
      if (prepared && result.kind === 'connection-saved') prepared.retainWrapperKey()
      return result
    },
    duplicateConnection(profileId, options = {}) {
      return execute({
        kind: 'connection.duplicate',
        sourceId: profileId,
        copyId: newId(),
        ...(options.name === undefined ? {} : { name: options.name }),
        now: options.now ?? Date.now(),
      })
    },
    archiveConnection(profileId, now = Date.now()) {
      return execute({ kind: 'connection.edit', profileId, patch: { archived: true }, now })
    },
    unarchiveConnection(profileId, now = Date.now()) {
      return execute({ kind: 'connection.edit', profileId, patch: { archived: false }, now })
    },
    deleteConnection(profileId, options = {}) {
      return execute({
        kind: 'connection.delete',
        profileId,
        ...(options.reassignTo === undefined ? {} : { reassignTo: options.reassignTo }),
        now: options.now ?? Date.now(),
      })
    },
    async patchChatSettings(chatId, patch, options = {}) {
      if (Object.keys(patch).length === 0) return false
      const serializedPatch = serializeChatSettingsPatch(patch)
      const result = await execute({
        kind: 'chat.settings-patch',
        chatId,
        patch: serializedPatch,
        ...(options.cancelModelResolution === undefined
          ? {}
          : { cancelModelResolution: options.cancelModelResolution }),
        now: options.now ?? Date.now(),
      })
      return result.kind === 'chat-updated' && result.changed
    },
    async patchChatSettingsFields(chatId, patches, options = {}) {
      if (patches.length === 0) return false
      const result = await application.prepareChatSettingsFields(chatId, patches, options).commit()
      return result.kind === 'chat-updated' && result.changed
    },
    prepareChatSettingsFields(chatId, patches, options = {}) {
      const commandPatches = cloneFieldPatches(patches)
      return prepare({
        kind: 'chat.settings-fields-patch',
        chatId,
        patches: commandPatches,
        ...(options.cancelModelResolution === undefined
          ? {}
          : { cancelModelResolution: options.cancelModelResolution }),
        now: options.now ?? Date.now(),
      })
    },
    preparePromptText(chatId, slot, text) {
      return prepare({ kind: 'prompt-preset.local-commit', chatId, slot, text, now: Date.now() })
    },
    prepareTextTemplateConfig(templateId, config) {
      return prepare({
        kind: 'text-template.update',
        templateId,
        patch: { config: normalizeTextTemplateConfig(config) },
        now: Date.now(),
      })
    },
    prepareGlobalPreference(key, value) {
      return prepare({ kind: 'global-preference.set', key, value, now: Date.now() })
    },
    async replaceChatSettings(chatId, settings, options = {}) {
      const result = await execute({
        kind: 'chat.settings-replace',
        chatId,
        settings: structuredClone(settings),
        ...(options.presetId === undefined ? {} : { presetId: options.presetId }),
        ...(options.cancelModelResolution === undefined
          ? {}
          : { cancelModelResolution: options.cancelModelResolution }),
        now: options.now ?? Date.now(),
      })
      return result.kind === 'chat-updated' && result.changed
    },
    async switchChatProfile(input) {
      for (const canRebase of PROFILE_SWITCH_PLAN_ATTEMPTS) {
        if (input.isCurrent && !input.isCurrent()) {
          return { kind: 'configuration-noop' } as const
        }
        const plan = await dependencies.loadProfileSwitchPlan(input.chatId, input.profileId)
        if (!plan) {
          throw new ConfigurationDomainError({
            kind: 'missing',
            entity: 'chat',
            id: input.chatId,
          })
        }
        if (input.isCurrent && !input.isCurrent()) {
          return { kind: 'configuration-noop' } as const
        }
        let api = defaultApiForProfile(plan.profile)
        let model: ConfigurationChatSwitchCommand['model']
        if (plan.nanoGptSourceKind && plan.chat.settings.model) {
          const sourceKind = plan.nanoGptSourceKind
          const targetKind = plan.profile.kind
          const privacyGap =
            sourceKind === 'nanogpt' &&
            targetKind !== 'nanogpt' &&
            targetKind !== 'openrouter' &&
            plan.chat.settings.nanogpt?.privateRouting !== false
          const id = plan.cachedModels
            ? pickNanoGptEquivalentModelId(
                plan.chat.settings.model,
                sourceKind,
                targetKind,
                normalizeModelsResponse(plan.cachedModels.payload, targetKind),
              )
            : undefined
          const modelGap = id === null
          if ((privacyGap && !input.allowPrivacyChange) || (modelGap && !input.allowModelChange)) {
            throw new NanoGptSwitchReview(privacyGap, modelGap)
          }
          model =
            id === undefined ? pendingProfileSwitchModel(plan) : { kind: 'resolved', id: id ?? '' }
          const sourceApi = plan.chat.settings.api
          if (
            sourceApi === 'chat' ||
            (sourceApi === 'responses' &&
              ['nanogpt', 'openrouter', 'openai-compatible'].includes(targetKind))
          )
            api = sourceApi
          if (
            sourceApi === 'anthropic-messages' &&
            (targetKind === 'nanogpt' || targetKind === 'anthropic')
          )
            api = sourceApi
        } else {
          model = profileSwitchModel(plan)
        }
        const command: ConfigurationChatSwitchCommand = {
          kind: 'chat.switch-profile',
          chatId: input.chatId,
          profileId: input.profileId,
          requestKeyId: plan.requestKeyId,
          previousProfileId: plan.chat.settings.profileId,
          previousModelResolutionTarget: plan.chat.modelResolution?.target ?? null,
          target: plan.target,
          api,
          model,
          expectedConfigurationVersion: plan.chat.configurationVersion ?? 0,
          now: input.now ?? Date.now(),
        }
        const pending = stagePendingConfigurationCommand(command, dependencies.pendingConfiguration)
        let result: ConfigurationDomainResult<'chat.switch-profile'>
        try {
          result = await dependencies.port.execute(command)
        } catch (error) {
          rejectPendingConfigurationCommand(pending, dependencies.pendingConfiguration)
          throw error
        }
        if (
          result.kind === 'missing' ||
          (result.kind === 'invalid' && result.reason !== 'model-resolution-target-mismatch')
        ) {
          rejectPendingConfigurationCommand(pending, dependencies.pendingConfiguration)
          throw new ConfigurationDomainError(result)
        }
        acknowledgePendingConfigurationCommand(pending, result, dependencies.pendingConfiguration)
        if (canRebase && profileSwitchNeedsFreshPlan(result)) continue
        return result
      }
      throw new Error('ProfileSwitchAttemptSequenceExhausted')
    },
    createAndLinkChatPreset(input) {
      const now = input.now ?? Date.now()
      return execute({
        kind: 'chat-preset.create-and-link',
        chatId: input.chatId,
        preset: {
          id: newId(),
          name: input.name,
          connectionProfileId: input.profileId,
          settings: structuredClone(input.settings),
          ...(input.lastUsedAt === undefined ? {} : { lastUsedAt: input.lastUsedAt }),
        },
        now,
      })
    },
    createChatPreset(input) {
      const now = input.now ?? Date.now()
      return execute({
        kind: 'chat-preset.create',
        preset: {
          id: input.presetId ?? newId(),
          name: input.name,
          connectionProfileId: input.profileId,
          settings: structuredClone(input.settings),
          ...(input.lastUsedAt === undefined ? {} : { lastUsedAt: input.lastUsedAt }),
        },
        now,
      })
    },
    duplicateChatPreset(sourceId, options = {}) {
      return execute({
        kind: 'chat-preset.duplicate',
        sourceId,
        copyId: options.copyId ?? newId(),
        ...(options.name === undefined ? {} : { name: options.name }),
        now: options.now ?? Date.now(),
      })
    },
    async applyChatPreset(chatId, presetId, now = Date.now(), isCurrent) {
      if (isCurrent && !isCurrent()) return false
      const preset = await dependencies.loadChatPreset(presetId)
      if (isCurrent && !isCurrent()) return false
      if (!preset) {
        throw new ConfigurationDomainError({ kind: 'missing', entity: 'chat-preset', id: presetId })
      }
      const staged = stagePendingChatPresetApply(chatId, preset, dependencies.pendingConfiguration)
      try {
        const result = await execute({ kind: 'chat-preset.apply', chatId, presetId, now })
        if (result.kind === 'missing' || result.kind === 'conflict' || result.kind === 'invalid') {
          throw new ConfigurationDomainError(result)
        }
        acknowledgePendingConfigurationCommand(staged, result, dependencies.pendingConfiguration)
        return result.kind === 'chat-preset-saved' && result.chatChanged === true
      } catch (error) {
        rejectPendingConfigurationCommand(staged, dependencies.pendingConfiguration)
        throw error
      }
    },
    saveChatPreset(input) {
      return execute({
        kind: 'chat-preset.save',
        presetId: input.presetId,
        settings: structuredClone(input.settings),
        ...(input.chatModel ? { chatModel: input.chatModel } : {}),
        now: input.now ?? Date.now(),
      })
    },
    renameChatPreset(presetId, name, now = Date.now()) {
      return execute({ kind: 'chat-preset.update', presetId, patch: { name }, now })
    },
    moveChatPreset(presetId, afterPresetId, now = Date.now()) {
      return execute({
        kind: 'chat-preset.move',
        presetId,
        afterPresetId,
        now,
      })
    },
    archiveChatPreset(presetId, now = Date.now()) {
      return execute({ kind: 'chat-preset.set-archived', presetId, archived: true, now })
    },
    unarchiveChatPreset(presetId, now = Date.now()) {
      return execute({ kind: 'chat-preset.set-archived', presetId, archived: false, now })
    },
    deleteChatPreset(presetId, now = Date.now()) {
      return execute({ kind: 'chat-preset.delete', presetId, now })
    },
    async createTextTemplate(input) {
      const now = input.now ?? Date.now()
      const template = buildSavedTextTemplate(input, now)
      await execute({ kind: 'text-template.create', template, now })
      return template
    },
    async createAndSelectTextTemplate(input) {
      const now = input.now ?? Date.now()
      const template = buildSavedTextTemplate(input, now)
      await execute({
        kind: 'text-template.create-and-select',
        chatId: input.chatId,
        template,
        now,
      })
      return template
    },
    async updateTextTemplate(templateId, patch, now = Date.now()) {
      await execute({
        kind: 'text-template.update',
        templateId,
        patch: {
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.config === undefined
            ? {}
            : { config: normalizeTextTemplateConfig(patch.config) }),
        },
        now,
      })
    },
    async deleteTextTemplate(templateId, now = Date.now()) {
      await dependencies.pendingConfiguration?.flushWorkspaceEdits(`text-template:${templateId}`)
      await execute({ kind: 'text-template.delete', templateId, now })
    },
    commitPromptText(chatId, slot, text, now = Date.now()) {
      return execute({ kind: 'prompt-preset.local-commit', chatId, slot, text, now })
    },
    loadPromptPreset(chatId, presetId, now = Date.now()) {
      return execute({ kind: 'prompt-preset.load-and-pin', chatId, presetId, now })
    },
    overwriteAndPinPromptPreset(chatId, presetId, text, now = Date.now()) {
      return execute({
        kind: 'prompt-preset.overwrite-and-pin',
        chatId,
        presetId,
        text,
        now,
      })
    },
    createAndPinPromptPreset(input) {
      const now = input.now ?? Date.now()
      return execute({
        kind: 'prompt-preset.create-and-pin',
        chatId: input.chatId,
        preset: {
          id: input.presetId ?? newId(),
          kind: input.kind,
          name: input.name,
          text: input.text,
          createdAt: now,
          updatedAt: now,
          lastUsedAt: now,
        },
        now,
      })
    },
    renamePromptPreset(presetId, name, now = Date.now()) {
      return execute({ kind: 'prompt-preset.rename', presetId, name, now })
    },
    deletePromptPreset(presetId, now = Date.now()) {
      return execute({ kind: 'prompt-preset.delete', presetId, now })
    },
  }
  return Object.freeze(application)
}

function buildSavedTextTemplate(
  input: { name: string; config?: SavedTextTemplate['config'] },
  now: number,
): SavedTextTemplate {
  return {
    id: `user:${newId()}`,
    name: input.name.trim() || 'Untitled template',
    config: normalizeTextTemplateConfig(input.config ?? EMPTY_TEXT_TEMPLATE),
    createdAt: now,
    updatedAt: now,
  }
}

function fieldPatchesFromSerialized(patch: SerializedChatSettingsPatch): ChatSettingsFieldPatch[] {
  return [
    ...patch.clear.map((key) => ({ path: [key] as const })),
    ...(Object.keys(patch.set) as Array<keyof ChatSettings>).map((key) => ({
      path: [key] as const,
      value: structuredClone(patch.set[key]),
    })),
  ]
}

function cloneFieldPatches(patches: readonly ChatSettingsFieldPatch[]): ChatSettingsFieldPatch[] {
  return patches.map((patch) => ({
    path: [...patch.path],
    ...(patch.membership
      ? {
          membership: {
            member: structuredClone(patch.membership.member),
            present: patch.membership.present,
          },
        }
      : patch.value === undefined
        ? {}
        : { value: structuredClone(patch.value) }),
  }))
}

type PendingConfigurationPort = NonNullable<
  ConfigurationApplicationDependencies['pendingConfiguration']
>

interface StagedPendingConfigurationCommand {
  readonly chatId: ChatId | null
  readonly acknowledgement: PendingConfigurationAcknowledgement
}

const PROFILE_SWITCH_PLAN_ATTEMPTS = [true, false] as const

type PendingConfigurationCommand = Extract<
  ConfigurationDomainCommand,
  {
    readonly kind:
      | 'chat.settings-patch'
      | 'chat.settings-fields-patch'
      | 'chat.settings-replace'
      | 'chat.switch-profile'
      | 'prompt-preset.local-commit'
      | 'text-template.update'
      | 'text-template.create-and-select'
      | 'rendering-preferences.patch'
      | 'sidebar-preference.set-sort'
      | 'sidebar-preference.set-folder-collapsed'
      | 'global-preference.set'
  }
>

function stagePendingConfigurationCommand(
  command: ConfigurationDomainCommand,
  pending: PendingConfigurationPort | undefined,
): StagedPendingConfigurationCommand | null {
  if (!pending || !isPendingConfigurationCommand(command)) return null
  switch (command.kind) {
    case 'chat.settings-patch': {
      const staged = pending.stageChatSettingsFields(
        command.chatId,
        fieldPatchesFromSerialized(command.patch),
      )
      return stagedChatFieldAcknowledgement(command.chatId, staged)
    }
    case 'chat.settings-fields-patch': {
      const staged = pending.stageChatSettingsFields(command.chatId, command.patches)
      return stagedChatFieldAcknowledgement(command.chatId, staged)
    }
    case 'chat.settings-replace': {
      const staged = pending.stageChatSettingsReplacement(
        command.chatId,
        command.settings,
        command.presetId,
      )
      return {
        chatId: command.chatId,
        acknowledgement: {
          promptFields: [],
          chatSettingsReplacement: { revision: staged.revision },
        },
      }
    }
    case 'chat.switch-profile': {
      const staged = pending.stageChatSettingsFields(command.chatId, [
        { path: ['profileId'], value: command.profileId },
        { path: ['api'], value: command.api },
        {
          path: ['model'],
          value: command.model.kind === 'resolved' ? command.model.id : command.model.immediateId,
        },
      ])
      return stagedChatFieldAcknowledgement(command.chatId, staged)
    }
    case 'prompt-preset.local-commit': {
      const staged = pending.stagePromptField(command.chatId, command.slot, command.text)
      return {
        chatId: command.chatId,
        acknowledgement: {
          promptFields: [{ field: staged.field, revision: staged.revision }],
        },
      }
    }
    case 'text-template.update': {
      if (!command.patch.config) return null
      const staged = pending.stageTextTemplateConfig(command.templateId, command.patch.config)
      return {
        chatId: null,
        acknowledgement: {
          promptFields: [],
          textTemplateConfigs: [{ templateId: staged.templateId, revision: staged.revision }],
        },
      }
    }
    case 'text-template.create-and-select': {
      const fields = pending.stageChatSettingsFields(command.chatId, [
        { path: ['textTemplate'], value: command.template.id },
      ])
      const template = pending.stageTextTemplateConfig(command.template.id, command.template.config)
      return {
        chatId: command.chatId,
        acknowledgement: {
          promptFields: [],
          chatSettingsFields: fields.map(({ fieldKey, revision }) => ({ fieldKey, revision })),
          textTemplateConfigs: [{ templateId: template.templateId, revision: template.revision }],
        },
      }
    }
    case 'rendering-preferences.patch': {
      const staged = pending.stageRenderingPreferences(command.patch)
      return {
        chatId: null,
        acknowledgement: {
          promptFields: [],
          workspaceSettings: [
            {
              key: RENDERING_PREFERENCES_KEY,
              revision: staged.revision,
            },
          ],
        },
      }
    }
    case 'sidebar-preference.set-sort': {
      const staged = pending.stageWorkspaceSetting(SIDEBAR_SORT_SETTING_KEY, command.mode)
      return {
        chatId: null,
        acknowledgement: {
          promptFields: [],
          workspaceSettings: [
            {
              key: SIDEBAR_SORT_SETTING_KEY,
              revision: staged.revision,
            },
          ],
        },
      }
    }
    case 'sidebar-preference.set-folder-collapsed': {
      const staged = pending.stageSidebarFolderCollapsed(command.folderId, command.collapsed)
      return {
        chatId: null,
        acknowledgement: {
          promptFields: [],
          workspaceSettings: [
            {
              key: SIDEBAR_COLLAPSED_FOLDERS_SETTING_KEY,
              revision: staged.revision,
            },
          ],
        },
      }
    }
    case 'global-preference.set': {
      if (
        !GLOBAL_PREFERENCE_KEYS.includes(command.key as (typeof GLOBAL_PREFERENCE_KEYS)[number])
      ) {
        return null
      }
      const staged = pending.stageWorkspaceSetting(command.key, command.value)
      return {
        chatId: null,
        acknowledgement: {
          promptFields: [],
          workspaceSettings: [{ key: staged.key, revision: staged.revision }],
        },
      }
    }
  }
}

function pendingConfigurationOwnsCompleteLocalWorkspaceSetting(
  staged: StagedPendingConfigurationCommand | null,
): boolean {
  if (!staged || staged.chatId !== null) return false
  const acknowledgement = staged.acknowledgement
  return (
    acknowledgement.workspaceSettings?.length === 1 &&
    acknowledgement.promptFields.length === 0 &&
    acknowledgement.chatSettingsReplacement === undefined &&
    acknowledgement.chatSettingsFields === undefined &&
    acknowledgement.textTemplateConfigs === undefined
  )
}

function isPendingConfigurationCommand(
  command: ConfigurationDomainCommand,
): command is PendingConfigurationCommand {
  return (
    command.kind === 'chat.settings-patch' ||
    command.kind === 'chat.settings-fields-patch' ||
    command.kind === 'chat.settings-replace' ||
    command.kind === 'chat.switch-profile' ||
    command.kind === 'prompt-preset.local-commit' ||
    command.kind === 'text-template.update' ||
    command.kind === 'text-template.create-and-select' ||
    command.kind === 'rendering-preferences.patch' ||
    command.kind === 'sidebar-preference.set-sort' ||
    command.kind === 'sidebar-preference.set-folder-collapsed' ||
    command.kind === 'global-preference.set'
  )
}

function stagedChatFieldAcknowledgement(
  chatId: ChatId,
  staged: readonly PendingChatSettingsFieldIntent[],
): StagedPendingConfigurationCommand {
  return {
    chatId,
    acknowledgement: {
      promptFields: [],
      chatSettingsFields: staged.map(({ fieldKey, revision }) => ({ fieldKey, revision })),
    },
  }
}

function stagePendingChatPresetApply(
  chatId: ChatId,
  preset: ChatPreset,
  pending: PendingConfigurationPort | undefined,
): StagedPendingConfigurationCommand | null {
  if (!pending) return null
  const staged = pending.stageChatSettingsReplacement(chatId, preset.settings, preset.id)
  return {
    chatId,
    acknowledgement: {
      promptFields: [],
      chatSettingsReplacement: { revision: staged.revision },
    },
  }
}

function acknowledgePendingConfigurationCommand(
  staged: StagedPendingConfigurationCommand | null,
  result: ConfigurationDomainResult,
  pending: PendingConfigurationPort | undefined,
): void {
  if (!staged || !pending) return
  const workspaceSettings =
    result.kind === 'workspace-setting-saved'
      ? staged.acknowledgement.workspaceSettings?.map((receipt) =>
          receipt.key === result.key
            ? {
                ...receipt,
                accepted: {
                  value: result.value,
                },
              }
            : receipt,
        )
      : staged.acknowledgement.workspaceSettings
  pending.acknowledgePendingConfiguration(staged.chatId, {
    ...staged.acknowledgement,
    ...((result.kind === 'chat-updated' ||
      result.kind === 'chat-preset-saved' ||
      result.kind === 'prompt-preset-saved') &&
    result.configurationVersion !== undefined
      ? { acceptedChatConfigurationVersion: result.configurationVersion }
      : {}),
    ...(workspaceSettings ? { workspaceSettings } : {}),
  })
}

function rejectPendingConfigurationCommand(
  staged: StagedPendingConfigurationCommand | null,
  pending: PendingConfigurationPort | undefined,
): void {
  if (!staged || !pending) return
  pending.rejectPendingConfiguration(staged.chatId, staged.acknowledgement)
}

function profileSwitchNeedsFreshPlan(
  result:
    | ConfigurationDomainResult<'chat.switch-profile'>
    | Extract<ConfigurationDomainResult, { kind: 'configuration-noop' }>,
): boolean {
  return (
    result.kind === 'conflict' ||
    (result.kind === 'invalid' && result.reason === 'model-resolution-target-mismatch')
  )
}

function profileSwitchModel(
  plan: ConfigurationProfileSwitchPlan,
): ConfigurationChatSwitchCommand['model'] {
  const sourceModelId = plan.chat.settings.model
  const cachedCandidates = plan.cachedModels
    ? normalizeModelsResponse(plan.cachedModels.payload, plan.profile.kind)
    : null
  const candidates =
    cachedCandidates ?? listBundledEntries(plan.profile.kind).map((entry) => ({ id: entry.id }))
  if (cachedCandidates) {
    return {
      kind: 'resolved',
      id: resolveModelIdFromCatalog(sourceModelId, plan.profile.kind, candidates),
    }
  }
  const equivalent = sourceModelId
    ? forceEquivalentModelIdForConnection(sourceModelId, plan.profile.kind, candidates)
    : null
  if (equivalent) return { kind: 'resolved', id: equivalent }
  if (candidates.length === 1 && candidates[0]) {
    return { kind: 'resolved', id: candidates[0].id }
  }
  return pendingProfileSwitchModel(plan)
}

function pendingProfileSwitchModel(
  plan: ConfigurationProfileSwitchPlan,
): ConfigurationChatSwitchCommand['model'] {
  return {
    kind: 'pending',
    immediateId: '',
    resolution: {
      intentId: newId(),
      target: structuredClone(plan.target),
      sourceModelId: plan.chat.settings.model,
      ...(plan.nanoGptSourceKind && plan.chat.settings.model
        ? { nanoGptSourceKind: plan.nanoGptSourceKind }
        : {}),
      expectedConfigurationVersion: (plan.chat.configurationVersion ?? 0) + 1,
    },
  }
}

async function prepareOptionalKey(
  dependencies: ConfigurationApplicationDependencies,
  input: Omit<CreateKeyInput, 'plaintextKey'> & { plaintextKey?: string },
): Promise<PreparedEncryptedKey | undefined> {
  if (!input.plaintextKey?.trim()) return undefined
  return dependencies.prepareKey({ ...input, plaintextKey: input.plaintextKey.trim() })
}

function buildInitialPreset(profile: ConnectionProfile, name: string, model: string, now: number) {
  const settings = cloneDefaultChatSettings()
  settings.profileId = profile.id
  settings.model = model
  return {
    id: newId(),
    name,
    connectionProfileId: profile.id,
    settings: withProfileApiDefaults(settings, profile),
    lastUsedAt: now,
  }
}

function configurationErrorMessage(result: ConfigurationDomainResult): string {
  if (result.kind === 'missing') return `ConfigurationMissing:${result.entity}:${result.id}`
  if (result.kind === 'conflict') return `ConfigurationConflict:${result.reason}`
  if (result.kind === 'invalid') return `ConfigurationInvalid:${result.reason}`
  return 'ConfigurationDomainError'
}
