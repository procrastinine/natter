// Rows render in one of three states:
//   - kept: survived the privacy filter and will receive traffic. Padlock
//     tinted by tier (green/yellow/orange/red).
//   - auto-excluded: dropped by hard-deny / Pareto / user-ignore. Row is
//     dimmed, padlock still shows the tier so the user can see what
//     they're excluding. Exclusion reasons render beneath the name.
//   - no-filter: privacy filter doesn't apply (non-OpenRouter connection,
//     or `:free` model). No padlock; plain endpoint list.
//
// Routing-sort control binds to `providerPrefs.sort`. OpenRouter sorts the
// request's allowed providers by this axis — auto-excluded entries don't
// appear on the wire. The visible picker sorts every row by the same metric,
// including blocked rows, so toggling a provider doesn't move it around.
// Manual selections pin the current allowed set so discovery cannot expand it.
// Quantization bulk actions filter that set, not provider.quantizations. Reset
// restores automatic selection and the default Price sort.

import { type ReactNode, useMemo, useState } from 'react'
import type { ChatSettingsFieldPatch } from '../../core/chat-metadata'
import {
  DEFAULT_OPENROUTER_PROVIDER_SORT,
  nanoGptEndpointAvailable,
  nanoGptPrivateRouting,
  nanoGptProviderIsPrivate,
  nanoGptProviderRouting,
  sortNanoGptEndpoints,
} from '../../core/provider-defaults'
import {
  ProviderEndpointIndex,
  providerDisplayName,
  providerEndpointKey,
  providerRoutingRef,
} from '../../core/provider-identity'
import type {
  Chat,
  ChatSettings,
  ModelEndpoint,
  NanoGptProviderRouting,
  NanoGptSettings,
  ProviderPreferences,
  SortBy,
} from '../../core/types'
import type { UsePrivacyRoutingResult } from '../../hooks/useModelCatalog'
import { configurationApplication } from '../../store/configuration-application'
import { configurationController } from '../../store/configuration-controller'
import { useToastStore } from '../../store/zustand/toastStore'
import { LockIcon } from '../icons/Icon'
import { Button, IconButton } from '../primitives/Button'
import { InfoDisclosure } from './InfoDisclosure'
import { PrivacySection } from './PrivacySection'
import {
  buildPickerRows,
  ignoredProviderRefsAfterBulkDeselect,
  isLowQuantization,
  isUnknownQuantization,
  type PickerRow,
  pickerRowIsHardDenied,
  reasonsToTooltip,
  tierToLockLabel,
} from './provider-picker-rows'

interface ProviderPickerProps {
  chat: Chat
  routing: UsePrivacyRoutingResult
  neededTokens: number | null
}

const SORT_OPTIONS: ReadonlyArray<{ value: SortBy; label: string }> = [
  { value: 'price', label: 'Price' },
  { value: 'throughput', label: 'Throughput' },
  { value: 'latency', label: 'Latency' },
]

const nanoGptPriceFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
})

function openRouterProviderSort(value: ProviderPreferences['sort']): SortBy {
  if (typeof value === 'string') return value
  return value?.by ?? DEFAULT_OPENROUTER_PROVIDER_SORT
}

function endpointBoundaryFields(endpoint: ModelEndpoint): Partial<ModelEndpoint> {
  return endpoint
}

export function ProviderPicker({ chat, routing, neededTokens }: ProviderPickerProps) {
  if (routing.privacyPresentation.profile?.kind === 'nanogpt') {
    return <NanoGptProviderPicker chat={chat} routing={routing} neededTokens={neededTokens} />
  }
  return <OpenRouterProviderPicker chat={chat} routing={routing} neededTokens={neededTokens} />
}

function writeProviderSettings(
  chatId: Chat['id'],
  presentation: ChatSettings,
  edit: (settings: ChatSettings) => readonly ChatSettingsFieldPatch[],
) {
  const { target } = configurationController.getSnapshot().frame
  if (
    target.kind !== 'chat' ||
    target.chatId !== chatId ||
    target.profileId !== presentation.profileId ||
    target.settings.model !== presentation.model
  ) {
    return
  }
  void configurationApplication.patchChatSettingsFields(chatId, edit(target.settings)).catch(() => {
    useToastStore.getState().push({ level: 'danger', text: 'Could not save provider settings.' })
  })
}

function ProviderPickerView({
  routing,
  label,
  controls,
  status,
  rows,
  children,
}: {
  routing: UsePrivacyRoutingResult
  label?: string
  controls: ReactNode
  status: ReactNode
  rows: ReactNode
  children: ReactNode
}) {
  const retained = routing.privacyPresentation.retained
  return (
    <section
      data-ui="settings-section"
      data-ui-section="provider-picker"
      data-routing-presentation={retained ? 'retained' : 'current'}
      aria-label={label}
      aria-busy={routing.loading}
      inert={retained || undefined}
    >
      <header data-ui="provider-picker-header">
        <h3>Providers</h3>
        <IconButton
          type="button"
          data-ui="icon-button"
          onClick={() => routing.refresh()}
          aria-label="Reload providers"
          title="Reload providers"
          aria-busy={routing.loading}
        >
          <ReloadIcon />
        </IconButton>
      </header>
      {controls}
      {status}
      <ul data-ui="provider-picker-list">{rows}</ul>
      {children}
    </section>
  )
}

function ProviderPickerControls({
  chatId,
  sort,
  sortIsSet,
  onSort,
  strict,
  onStrict,
  strictHelp,
}: {
  chatId: Chat['id']
  sort: SortBy
  sortIsSet: boolean
  onSort: (sort: SortBy) => void
  strict: boolean
  onStrict: (checked: boolean) => void
  strictHelp: string
}) {
  return (
    <div data-ui="provider-picker-controls">
      <label data-ui="provider-picker-strict">
        <input
          type="checkbox"
          checked={strict}
          onChange={(event) => onStrict(event.currentTarget.checked)}
        />
        <span>
          Strict mode
          <InfoDisclosure title={strictHelp} />
        </span>
      </label>
      <fieldset data-ui="provider-picker-sort">
        <legend>Routing sort</legend>
        <div data-ui="provider-picker-sort-toggle">
          {SORT_OPTIONS.map((option) => {
            const selected = sort === option.value
            return (
              <label key={option.value} data-active={selected}>
                <input
                  type="radio"
                  name={`provider-sort-${chatId}`}
                  value={option.value}
                  checked={selected}
                  onChange={() => onSort(option.value)}
                  onClick={() => {
                    if (selected && !sortIsSet) onSort(option.value)
                  }}
                />
                {option.label}
              </label>
            )
          })}
        </div>
      </fieldset>
    </div>
  )
}

function ProviderPickerFooter({
  canSelect,
  canDeselect,
  allowBulkActions = true,
  hasOverrides,
  selectedLowQuantizationCount,
  selectedUnknownQuantizationCount,
  setAllProviders,
  deselectProvidersWhere,
  resetPrefs,
}: {
  canSelect: boolean
  canDeselect: boolean
  allowBulkActions?: boolean
  hasOverrides: boolean
  selectedLowQuantizationCount: number
  selectedUnknownQuantizationCount: number
  setAllProviders: (enabled: boolean) => void
  deselectProvidersWhere: (shouldDeselect: (endpoint: ModelEndpoint) => boolean) => void
  resetPrefs: () => void
}) {
  return (
    <footer data-ui="provider-picker-footer">
      {allowBulkActions ? (
        <>
          <Button
            type="button"
            data-ui="field-inline-action"
            onClick={() => setAllProviders(true)}
            disabled={!canSelect}
            aria-disabled={!canSelect}
            title={!canSelect ? 'No providers to select' : 'Select all providers'}
          >
            Select all
          </Button>
          <Button
            type="button"
            data-ui="field-inline-action"
            onClick={() => setAllProviders(false)}
            disabled={!canDeselect}
            aria-disabled={!canDeselect}
            title={!canDeselect ? 'No providers to deselect' : 'Deselect all providers'}
          >
            Deselect all
          </Button>
          <Button
            type="button"
            data-ui="field-inline-action"
            onClick={() =>
              deselectProvidersWhere((endpoint) => isLowQuantization(endpoint.quantization))
            }
            disabled={selectedLowQuantizationCount === 0}
            aria-disabled={selectedLowQuantizationCount === 0}
            title={
              selectedLowQuantizationCount === 0
                ? 'No selected low-quantization providers'
                : `Deselect ${selectedLowQuantizationCount} selected low-quantization provider${
                    selectedLowQuantizationCount === 1 ? '' : 's'
                  }`
            }
          >
            Deselect low quant
          </Button>
          <Button
            type="button"
            data-ui="field-inline-action"
            onClick={() =>
              deselectProvidersWhere((endpoint) => isUnknownQuantization(endpoint.quantization))
            }
            disabled={selectedUnknownQuantizationCount === 0}
            aria-disabled={selectedUnknownQuantizationCount === 0}
            title={
              selectedUnknownQuantizationCount === 0
                ? 'No selected unknown-quantization providers'
                : `Deselect ${selectedUnknownQuantizationCount} selected unknown-quantization provider${
                    selectedUnknownQuantizationCount === 1 ? '' : 's'
                  }`
            }
          >
            Deselect unknown quant
          </Button>
        </>
      ) : null}
      {/*
          Always shown so users can "reset to default" at any time,
          even from a state the picker wouldn't normally flag as
          overridden (e.g. the UX disagrees with the internal definition of
          'touched'). When nothing is overridden this is a no-op,
          which is cheap and eliminates the "where's the reset?"
          question the user hit when the flag was gated on hasOverrides.
        */}
      <Button
        type="button"
        data-ui="field-inline-action"
        onClick={resetPrefs}
        disabled={!hasOverrides}
        aria-disabled={!hasOverrides}
        title={hasOverrides ? 'Reset to default' : 'No overrides to reset'}
      >
        Reset to default
      </Button>
    </footer>
  )
}

function rankCheckedProviders(refs: readonly string[], endpoints: readonly ModelEndpoint[]) {
  const remaining = new Set(refs)
  const ordered: string[] = []
  for (const endpoint of endpoints) {
    const ref = providerRoutingRef(endpoint)
    if (remaining.delete(ref)) ordered.push(ref)
  }
  return ordered.concat([...remaining])
}

function NanoGptProviderPicker({ chat, routing, neededTokens }: ProviderPickerProps) {
  const { endpoints, settings: projected } = routing.privacyPresentation
  const settings = projected ?? chat.settings
  if (!settings.model) return null

  const prefs = nanoGptProviderRouting(settings)
  const privateRouting = nanoGptPrivateRouting(settings, routing.descriptor)
  const providerDiscovery = routing.descriptor?.nanogpt
  const auto = providerDiscovery?.auto
  const autoModes = auto
    ? auto.zdrPricing || auto.anonymizedPricing
      ? [
          ...(auto.zdrPricing
            ? [{ label: 'Auto (ZDR)', pricing: auto.zdrPricing, privateRouting: true }]
            : []),
          ...(auto.anonymizedPricing
            ? [
                {
                  label: 'Auto (Anonymized)',
                  pricing: auto.anonymizedPricing,
                  privateRouting: false,
                },
              ]
            : []),
        ]
      : [{ label: 'Auto', pricing: auto.pricing, privateRouting: undefined }]
    : []
  const selectable = providerDiscovery?.supportsProviderSelection === true && endpoints.length > 0
  const sort = prefs?.sort ?? 'price'
  const sorted = sortNanoGptEndpoints(endpoints, sort)
  const byRef = new Map(sorted.map((endpoint) => [providerRoutingRef(endpoint), endpoint]))
  const eligible = sorted.filter((endpoint) => nanoGptEndpointAvailable(endpoint, privateRouting))
  const defaultOrder = eligible.map(providerRoutingRef)
  const automatic = prefs?.order === undefined
  const ordered = prefs?.order ?? []
  const checked = new Set(ordered)
  const sortedOrder = rankCheckedProviders(ordered, sorted)
  const orderMatchesSort = ordered.every((ref, index) => ref === sortedOrder[index])
  const rows = automatic
    ? sorted
    : [...ordered.map(endpointFor), ...sorted.filter((ep) => !checked.has(providerRoutingRef(ep)))]

  function endpointFor(ref: string): ModelEndpoint {
    return (
      byRef.get(ref) ?? {
        provider_name: ref,
        context_length: 0,
        supported_parameters: [],
        pricing: {},
        nanogpt: { available: false },
      }
    )
  }

  function update(edit: (settings: ChatSettings) => Partial<NanoGptSettings>) {
    writeProviderSettings(chat.id, settings, (current) =>
      Object.entries(edit(current)).map(([key, value]) => ({ path: ['nanogpt', key], value })),
    )
  }

  function setOption(patch: Partial<NanoGptSettings>) {
    update(() => patch)
  }

  function updateRouting(
    edit: (prefs: NanoGptProviderRouting, current: ChatSettings) => undefined | false,
  ) {
    update((current) => {
      const next = {
        ...nanoGptProviderRouting(current),
        profileId: current.profileId,
        modelId: current.model,
      }
      return edit(next, current) === false ? {} : { routing: next }
    })
  }

  function chooseAuto(privateMode: boolean | undefined) {
    update((current) => {
      const routing = nanoGptProviderRouting(current)
      const remaining = routing && { ...routing }
      if (remaining) {
        delete remaining.order
        delete remaining.allowFallbacks
      }
      return {
        routing: remaining && Object.keys(remaining).length > 2 ? remaining : undefined,
        ...(privateMode === undefined ? {} : { privateRouting: privateMode }),
      }
    })
  }

  function toggleProvider(ref: string, on: boolean) {
    updateRouting((next) => {
      const current = next.order ?? []
      const order = current.filter((id) => id !== ref)
      if (!on) {
        next.order = order
        return
      }
      if (current.includes(ref)) return false
      const ranked = sortedFor(next.sort ?? 'price')
      const sortedCurrent = rankCheckedProviders(current, ranked)
      order.push(ref)
      next.order = current.every((id, index) => id === sortedCurrent[index])
        ? rankCheckedProviders(order, ranked)
        : order
    })
  }

  function move(ref: string, offset: number) {
    updateRouting((next) => {
      const order = [...(next.order ?? [])]
      const from = order.indexOf(ref)
      const to = from + offset
      if (from < 0 || to < 0 || to >= order.length) return false
      order.splice(from, 1)
      order.splice(to, 0, ref)
      next.order = order
    })
  }

  function sortedFor(value: SortBy) {
    return value === sort ? sorted : sortNanoGptEndpoints(endpoints, value)
  }

  function setSort(value: SortBy) {
    updateRouting((next) => {
      next.sort = value
      if (next.order) next.order = rankCheckedProviders(next.order, sortedFor(value))
      else next.dynamicSort = true
    })
  }

  const selectedRows = rows.filter((endpoint) => checked.has(providerRoutingRef(endpoint)))
  const useChatOptions = settings.api === 'auto' || settings.api === 'chat'
  const hasSelectionConflict =
    prefs?.order && (!ordered.length || ordered.some((ref) => !defaultOrder.includes(ref)))
  return (
    <ProviderPickerView
      routing={routing}
      label="NanoGPT providers"
      controls={
        selectable ? (
          <ProviderPickerControls
            chatId={chat.id}
            sort={sort}
            sortIsSet={prefs?.sort !== undefined && orderMatchesSort}
            onSort={setSort}
            strict={prefs?.requireParameters === true}
            onStrict={(checked) =>
              updateRouting((next) => {
                next.requireParameters = checked
              })
            }
            strictHelp="Require providers to support each requested parameter. This uses pay-as-you-go routing."
          />
        ) : null
      }
      status={
        routing.error ? (
          <p data-ui="helper" role="status">
            Could not load providers. Use Reload to try again.
          </p>
        ) : rows.length === 0 && !auto ? (
          <p data-ui="helper" role="status">
            {routing.loading
              ? 'Loading…'
              : selectable
                ? 'No providers available for this model.'
                : 'No provider details published for this model.'}
          </p>
        ) : null
      }
      rows={
        <>
          {autoModes.map((mode) => {
            const requiresZdr = mode.privateRouting ?? privateRouting
            const selected = automatic && requiresZdr === privateRouting
            return (
              <ProviderRow
                key={mode.label}
                row={{
                  endpoint: {
                    provider_name: mode.label,
                    context_length: 0,
                    supported_parameters: [],
                    pricing: mode.pricing,
                    nanogpt: { available: true, tps: auto?.tps, ttftMs: auto?.ttftMs },
                  },
                  state: 'no-filter',
                  tier: requiresZdr ? 'green' : 'unavailable',
                  policy: undefined,
                  policySynthesized: false,
                  reasons: [],
                }}
                label={mode.label}
                allowed={selected}
                insufficientContext={false}
                radioGroup={`nanogpt-auto-${chat.id}`}
                privacyLabel={
                  requiresZdr
                    ? 'Zero data retention required'
                    : mode.privateRouting === false
                      ? 'Anonymized routing. Provider retention policies apply.'
                      : 'Provider retention unverified'
                }
                sharedAutoMetrics={mode.privateRouting !== undefined}
                onToggle={() => chooseAuto(mode.privateRouting)}
              />
            )
          })}
          {rows.map((endpoint) => {
            const ref = providerRoutingRef(endpoint)
            const available = nanoGptEndpointAvailable(endpoint, privateRouting)
            const allowed = checked.has(ref)
            const context = endpoint.max_prompt_tokens ?? endpoint.context_length
            const index = ordered.indexOf(ref)
            const canToggle = selectable && (available || allowed)
            const row: PickerRow = {
              endpoint,
              state: allowed ? 'kept' : 'auto-excluded',
              tier: nanoGptProviderIsPrivate(endpoint)
                ? 'green'
                : endpoint.nanogpt?.privacy?.training === true
                  ? 'red'
                  : endpoint.nanogpt?.privacy?.classification === 'no_training'
                    ? 'orange'
                    : 'unavailable',
              policy: undefined,
              policySynthesized: false,
              reasons: [],
            }
            return (
              <ProviderRow
                key={ref}
                row={row}
                label={providerDisplayName(endpoint)}
                allowed={allowed}
                insufficientContext={neededTokens !== null && context > 0 && context < neededTokens}
                onToggle={canToggle ? (on) => toggleProvider(ref, on) : undefined}
                onMoveUp={selectable && index > 0 ? () => move(ref, -1) : undefined}
                onMoveDown={
                  selectable && index >= 0 && index < ordered.length - 1
                    ? () => move(ref, 1)
                    : undefined
                }
                onUseOnly={
                  selectable && available
                    ? () =>
                        updateRouting((next) => {
                          next.order = [ref]
                        })
                    : undefined
                }
              />
            )
          })}
        </>
      }
    >
      {hasSelectionConflict ? (
        <p data-ui="helper" role="status">
          Choose available providers that meet the privacy requirement.
        </p>
      ) : null}
      <div data-ui="privacy-block">
        <span data-ui="privacy-block-label">Privacy</span>
        <ul data-ui="privacy-section-list">
          <li>
            <label data-ui="privacy-toggle">
              <input
                type="checkbox"
                checked={privateRouting}
                onChange={(event) => setOption({ privateRouting: event.currentTarget.checked })}
              />
              <span data-ui="privacy-toggle-title">
                <strong>Zero data retention</strong>
              </span>
            </label>
          </li>
          {selectable && !automatic ? (
            <li>
              <label data-ui="privacy-toggle">
                <input
                  type="checkbox"
                  checked={prefs.allowFallbacks !== false}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked
                    updateRouting((next) => {
                      next.allowFallbacks = checked
                    })
                  }}
                />
                <span data-ui="privacy-toggle-title">
                  <strong>Allow provider fallbacks</strong>
                  <InfoDisclosure title="Retry only among checked providers. Turn off to use the first checked provider." />
                </span>
              </label>
            </li>
          ) : null}
          {useChatOptions ? (
            <li>
              <label data-ui="privacy-toggle">
                <input
                  type="checkbox"
                  checked={settings.nanogpt?.byok === true}
                  onChange={(event) => setOption({ byok: event.currentTarget.checked })}
                />
                <span data-ui="privacy-toggle-title">
                  <strong>Use NanoGPT BYOK</strong>
                  <InfoDisclosure title="Use a provider key saved in NanoGPT. Fail if the key is unavailable." />
                </span>
              </label>
            </li>
          ) : null}
        </ul>
      </div>
      {selectable || prefs ? (
        <ProviderPickerFooter
          canSelect={defaultOrder.length > 0}
          canDeselect={ordered.length > 0}
          allowBulkActions={selectable}
          hasOverrides={prefs !== undefined}
          selectedLowQuantizationCount={
            selectedRows.filter((endpoint) => isLowQuantization(endpoint.quantization)).length
          }
          selectedUnknownQuantizationCount={
            selectedRows.filter((endpoint) => isUnknownQuantization(endpoint.quantization)).length
          }
          setAllProviders={(enabled) =>
            updateRouting((next, current) => {
              const requireZdr = nanoGptPrivateRouting(current, routing.descriptor)
              next.order = enabled
                ? sortedFor(next.sort ?? 'price')
                    .filter((endpoint) => nanoGptEndpointAvailable(endpoint, requireZdr))
                    .map(providerRoutingRef)
                : []
            })
          }
          deselectProvidersWhere={(shouldDeselect) =>
            updateRouting((next) => {
              if (!next.order) return false
              next.order = next.order.filter((ref) => !shouldDeselect(endpointFor(ref)))
            })
          }
          resetPrefs={() => setOption({ routing: undefined })}
        />
      ) : null}
      {prefs ? <p data-ui="helper">Provider overrides use pay-as-you-go billing.</p> : null}
      <details data-ui="provider-routing-options">
        <summary data-ui="settings-disclosure-summary">Routing options</summary>
        <div data-ui="field-group">
          <label data-ui="checkbox-row">
            <input
              type="checkbox"
              checked={settings.nanogpt?.payAsYouGo === true}
              onChange={(event) => setOption({ payAsYouGo: event.currentTarget.checked })}
            />
            <span>Force pay-as-you-go</span>
          </label>
          {useChatOptions ? (
            <>
              <label data-ui="checkbox-row">
                <input
                  type="checkbox"
                  checked={settings.nanogpt?.cacheCapableOnly === true}
                  onChange={(event) => setOption({ cacheCapableOnly: event.currentTarget.checked })}
                />
                <span>Require a cache-capable provider</span>
              </label>
              {settings.nanogpt?.cacheCapableOnly ? (
                <label data-ui="checkbox-row">
                  <input
                    type="checkbox"
                    checked={settings.nanogpt.stickyCacheProvider === true}
                    onChange={(event) =>
                      setOption({ stickyCacheProvider: event.currentTarget.checked })
                    }
                  />
                  <span>Keep the same cache provider</span>
                </label>
              ) : null}
            </>
          ) : null}
          {selectable ? (
            <>
              {(
                [
                  ['prompt', 'Max input price ($/M)'],
                  ['completion', 'Max output price ($/M)'],
                ] as const
              ).map(([key, caption]) => (
                <label key={key} data-ui="field-group" data-ui-inline-number-row>
                  <span>{caption}</span>
                  <input
                    key={`${settings.model}/${key}`}
                    type="number"
                    min="0"
                    step="any"
                    defaultValue={prefs?.maxPrice?.[key] ?? ''}
                    onBlur={(event) => {
                      const value = event.currentTarget.valueAsNumber
                      const next = Number.isFinite(value) && value >= 0 ? value : undefined
                      updateRouting((routing) => {
                        if (next === routing.maxPrice?.[key]) return false
                        const maxPrice = { ...routing.maxPrice }
                        if (next !== undefined) maxPrice[key] = next
                        else delete maxPrice[key]
                        if (Object.keys(maxPrice).length) routing.maxPrice = maxPrice
                        else delete routing.maxPrice
                      })
                    }}
                  />
                </label>
              ))}
              <label data-ui="field-group">
                <span>Minimum quantization</span>
                <select
                  value={prefs?.minQuantization ?? ''}
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    updateRouting((next) => {
                      if (value) next.minQuantization = value
                      else delete next.minQuantization
                    })
                  }}
                >
                  <option value="">Any</option>
                  {['int4', 'fp4', 'fp6', 'int8', 'fp8', 'fp16', 'bf16', 'fp32'].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
            </>
          ) : null}
          <label data-ui="field-group">
            <span>
              Fallback models{' '}
              <InfoDisclosure title="Enter model IDs in order, separated by commas." />
            </span>
            <input
              key={settings.model}
              type="text"
              defaultValue={settings.nanogpt?.fallbackModels?.join(', ') ?? ''}
              onBlur={(event) => {
                const fallbackModels = event.currentTarget.value
                  .split(',')
                  .map((value) => value.trim())
                  .filter(Boolean)
                if (fallbackModels.join(',') !== (settings.nanogpt?.fallbackModels ?? []).join(','))
                  setOption({ fallbackModels })
              }}
            />
          </label>
        </div>
      </details>
    </ProviderPickerView>
  )
}

function OpenRouterProviderPicker({
  chat,
  routing,
  neededTokens: neededTokensRaw,
}: ProviderPickerProps) {
  const { loading, liveScrapeEnabled, privacyPresentation } = routing
  const { endpoints, filter, isFreeModel, scrapeApplicable, retained, settings } =
    privacyPresentation
  const presentationSettings = settings ?? chat.settings
  const prefs = presentationSettings.providerPrefs ?? {}
  const currentSort = openRouterProviderSort(prefs.sort)
  const endpointIndex = useMemo(() => new ProviderEndpointIndex(endpoints), [endpoints])
  const rows = useMemo(
    () =>
      loading && !retained && scrapeApplicable && !filter
        ? []
        : sortPickerRowsByMetric(
            buildPickerRows(endpointIndex, filter, {
              providerPrefs: prefs,
              privacy: presentationSettings.privacy,
            }),
            currentSort,
          ),
    [
      endpointIndex,
      currentSort,
      filter,
      prefs,
      presentationSettings.privacy,
      loading,
      retained,
      scrapeApplicable,
    ],
  )
  // Provider filtering ignores unsent draft text; the live composer only
  // tracks characters, while the full token estimate is recomputed on send.
  const neededTokens = neededTokensRaw ?? undefined

  function write(edit: (current: ChatSettings) => readonly ChatSettingsFieldPatch[]) {
    writeProviderSettings(chat.id, presentationSettings, edit)
  }

  function rowsFor(current: ChatSettings) {
    return sortPickerRowsByMetric(
      buildPickerRows(endpointIndex, filter, {
        providerPrefs: current.providerPrefs,
        privacy: current.privacy,
      }),
      openRouterProviderSort(current.providerPrefs?.sort),
    )
  }

  function toggleProvider(providerRef: string, enabled: boolean) {
    write((current) => {
      const prefs = current.providerPrefs ?? {}
      const alreadyTouched = prefs.ignoreOverridesFilter === true
      const ignore: ChatSettingsFieldPatch = alreadyTouched
        ? {
            path: ['providerPrefs', 'ignore'],
            membership: { member: providerRef, present: !enabled },
          }
        : {
            path: ['providerPrefs', 'ignore'],
            value: refsAfterToggle(filter?.excluded.map((row) => row.endpoint) ?? [], !enabled),
          }
      return [
        ignore,
        { path: ['providerPrefs', 'ignoreOverridesFilter'], value: true },
        alreadyTouched && prefs.only !== undefined
          ? {
              path: ['providerPrefs', 'only'],
              membership: { member: providerRef, present: enabled },
            }
          : {
              path: ['providerPrefs', 'only'],
              value: refsAfterToggle(
                rowsFor(current)
                  .filter((row) => row.state === 'kept')
                  .map((row) => row.endpoint),
                enabled,
              ),
            },
      ]
    })

    function refsAfterToggle(endpoints: readonly ModelEndpoint[], include: boolean) {
      const refs = new Set(endpoints.map(providerRoutingRef))
      if (include) refs.add(providerRef)
      else refs.delete(providerRef)
      return [...refs]
    }
  }

  function moveBy(providerRef: string, delta: 1 | -1) {
    write((current) => {
      const order = current.providerPrefs?.order
      const next = order?.length
        ? endpointIndex.resolveRoutingRefs(order, { preserveUnknown: true })
        : endpointIndex.orderByRefs(undefined).map((e) => providerRoutingRef(e))
      if (!next.includes(providerRef)) next.push(providerRef)
      const from = next.indexOf(providerRef)
      const to = Math.max(0, Math.min(next.length - 1, from + delta))
      if (from === to) return []
      next.splice(from, 1)
      next.splice(to, 0, providerRef)
      return [{ path: ['providerPrefs', 'order'], value: next }]
    })
  }

  function setSort(sort: SortBy) {
    write(() => [{ path: ['providerPrefs', 'sort'], value: sort }])
  }

  function resetPrefs() {
    write(() => [
      { path: ['strictProviderRouting'], value: undefined },
      { path: ['providerPrefs', 'order'], value: undefined },
      { path: ['providerPrefs', 'ignore'], value: undefined },
      { path: ['providerPrefs', 'only'], value: undefined },
      { path: ['providerPrefs', 'quantizations'], value: undefined },
      { path: ['providerPrefs', 'ignoreOverridesFilter'], value: undefined },
      { path: ['providerPrefs', 'requireParameters'], value: undefined },
      { path: ['providerPrefs', 'sort'], value: DEFAULT_OPENROUTER_PROVIDER_SORT },
    ])
  }

  function setAllProviders(enabled: boolean) {
    write(() => [
      {
        path: ['providerPrefs', 'ignore'],
        value: (enabled ? rows.filter(pickerRowIsHardDenied) : rows).map((row) =>
          providerRoutingRef(row.endpoint),
        ),
      },
      { path: ['providerPrefs', 'ignoreOverridesFilter'], value: true },
      {
        path: ['providerPrefs', 'only'],
        value: enabled
          ? rows
              .filter((row) => !pickerRowIsHardDenied(row))
              .map((row) => providerRoutingRef(row.endpoint))
          : [],
      },
    ])
  }

  const selectedLowQuantizationCount = useMemo(
    () =>
      rows.filter((row) => row.state === 'kept' && isLowQuantization(row.endpoint.quantization))
        .length,
    [rows],
  )
  const selectedUnknownQuantizationCount = useMemo(
    () =>
      rows.filter((row) => row.state === 'kept' && isUnknownQuantization(row.endpoint.quantization))
        .length,
    [rows],
  )
  function deselectProvidersWhere(shouldDeselect: (endpoint: ModelEndpoint) => boolean) {
    write((current) => {
      const rows = rowsFor(current)
      return [
        {
          path: ['providerPrefs', 'ignore'],
          value: ignoredProviderRefsAfterBulkDeselect(
            rows,
            endpoints,
            current.providerPrefs,
            shouldDeselect,
          ),
        },
        { path: ['providerPrefs', 'ignoreOverridesFilter'], value: true },
        {
          path: ['providerPrefs', 'only'],
          value: rows
            .filter((row) => row.state === 'kept' && !shouldDeselect(row.endpoint))
            .map((row) => providerRoutingRef(row.endpoint)),
        },
      ]
    })
  }

  if (!presentationSettings.model) return null

  const sortOverridden =
    prefs.sort !== undefined &&
    JSON.stringify(prefs.sort) !== JSON.stringify(DEFAULT_OPENROUTER_PROVIDER_SORT)
  const hasOverrides =
    presentationSettings.strictProviderRouting !== undefined ||
    prefs.ignoreOverridesFilter === true ||
    (prefs.ignore?.length ?? 0) > 0 ||
    (prefs.only?.length ?? 0) > 0 ||
    (prefs.order?.length ?? 0) > 0 ||
    (prefs.quantizations?.length ?? 0) > 0 ||
    prefs.requireParameters !== undefined ||
    sortOverridden

  return (
    <ProviderPickerView
      routing={routing}
      controls={
        <ProviderPickerControls
          chatId={chat.id}
          sort={currentSort}
          sortIsSet={prefs.sort !== undefined}
          onSort={setSort}
          strict={presentationSettings.strictProviderRouting === true}
          onStrict={(checked) =>
            write(() => [
              { path: ['strictProviderRouting'], value: checked },
              { path: ['providerPrefs', 'requireParameters'], value: checked },
            ])
          }
          strictHelp="Only route to providers that support every set parameter. Unchecked: send all parameters; providers ignore unsupported ones."
        />
      }
      status={
        rows.length === 0 ? (
          <p data-ui="helper">{loading ? 'Loading…' : 'No providers available for this model.'}</p>
        ) : null
      }
      rows={rows.map((row) => {
        const endpointLimits = endpointBoundaryFields(row.endpoint)
        const epCap = endpointLimits.max_prompt_tokens ?? endpointLimits.context_length
        const insufficient =
          neededTokens !== undefined && epCap !== undefined && epCap > 0 && neededTokens > epCap
        const ref = providerRoutingRef(row.endpoint)
        const key = providerEndpointKey(row.endpoint)
        const label = endpointIndex.displayLabel(row.endpoint)
        const allowed = row.state === 'kept'
        return (
          <ProviderRow
            key={`${key}:${ref}`}
            row={row}
            label={label}
            allowed={allowed}
            insufficientContext={insufficient}
            onToggle={(on) => toggleProvider(ref, on)}
            onMoveUp={() => moveBy(ref, -1)}
            onMoveDown={() => moveBy(ref, 1)}
          />
        )
      })}
    >
      {isFreeModel ? (
        <p data-ui="helper" data-tone="muted">
          Privacy routing is ignored on <code>:free</code> models — OpenRouter picks a free
          provider.
        </p>
      ) : !scrapeApplicable ? (
        <p data-ui="helper" data-tone="muted">
          Privacy filter does not apply to this connection. Manual overrides still apply.
        </p>
      ) : null}
      {scrapeApplicable && !liveScrapeEnabled ? (
        <p data-ui="helper" data-tone="muted">
          Live provider privacy refresh is off. Provider privacy uses cached policy data,
          endpoint-supplied policy data, and curated fallback defaults until a proxy is configured
          in General settings.
        </p>
      ) : null}
      <PrivacySection chat={chat} />
      <ProviderPickerFooter
        canSelect={rows.length > 0}
        canDeselect={rows.length > 0}
        hasOverrides={hasOverrides}
        selectedLowQuantizationCount={selectedLowQuantizationCount}
        selectedUnknownQuantizationCount={selectedUnknownQuantizationCount}
        setAllProviders={setAllProviders}
        deselectProvidersWhere={deselectProvidersWhere}
        resetPrefs={resetPrefs}
      />
    </ProviderPickerView>
  )
}

function sortPickerRowsByMetric(rows: readonly PickerRow[], sort: SortBy): PickerRow[] {
  return rows
    .map((row, index) => ({ row, index, value: endpointSortValue(row.endpoint, sort) }))
    .sort((left, right) => {
      if (left.value !== right.value) return left.value - right.value
      return left.index - right.index
    })
    .map((entry) => entry.row)
}

function endpointSortValue(endpoint: ModelEndpoint, sort: SortBy): number {
  switch (sort) {
    case 'price':
      return endpointPrice(endpoint)
    case 'throughput':
      return -endpointThroughput(endpoint)
    case 'latency':
      return endpointLatency(endpoint)
  }
}

function endpointPrice(endpoint: ModelEndpoint): number {
  const prompt = Number(endpoint.pricing.prompt)
  const completion = Number(endpoint.pricing.completion)
  if (Number.isFinite(prompt) && Number.isFinite(completion)) return prompt + completion
  if (Number.isFinite(prompt)) return prompt
  if (Number.isFinite(completion)) return completion
  return Number.POSITIVE_INFINITY
}

function endpointThroughput(endpoint: ModelEndpoint): number {
  const throughput = endpoint.throughput_last_30m as
    | { p50?: number; tokensPerSecond?: number }
    | undefined
  if (typeof throughput?.p50 === 'number') return throughput.p50
  if (typeof throughput?.tokensPerSecond === 'number') return throughput.tokensPerSecond
  return Number.NEGATIVE_INFINITY
}

function endpointLatency(endpoint: ModelEndpoint): number {
  const latency = endpoint.latency_last_30m
  if (typeof latency?.p50 === 'number') return latency.p50
  return Number.POSITIVE_INFINITY
}

function ProviderRow({
  row,
  label,
  allowed,
  insufficientContext,
  onToggle,
  onMoveUp,
  onMoveDown,
  onUseOnly,
  radioGroup,
  privacyLabel,
  sharedAutoMetrics = false,
}: {
  row: PickerRow
  label: string
  allowed: boolean
  insufficientContext: boolean
  onToggle?: ((enabled: boolean) => void) | undefined
  onMoveUp?: (() => void) | undefined
  onMoveDown?: (() => void) | undefined
  onUseOnly?: (() => void) | undefined
  radioGroup?: string
  privacyLabel?: string
  sharedAutoMetrics?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const { endpoint } = row
  const hardDenied = pickerRowIsHardDenied(row)
  const pricingLabel = useMemo(() => {
    const prompt = Number(endpoint.pricing.prompt)
    const completion = Number(endpoint.pricing.completion)
    if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return ''
    const formatted = (rate: number) =>
      endpoint.nanogpt ? nanoGptPriceFormat.format(rate * 1_000_000) : (rate * 1_000_000).toFixed(2)
    const parts: string[] = []
    if (Number.isFinite(prompt)) parts.push(`$${formatted(prompt)}/M in`)
    if (Number.isFinite(completion)) parts.push(`$${formatted(completion)}/M out`)
    const cache = Number(endpoint.pricing.input_cache_read)
    if (endpoint.nanogpt && Number.isFinite(cache)) parts.push(`$${formatted(cache)}/M cache`)
    return parts.join(' · ')
  }, [endpoint.nanogpt, endpoint.pricing])
  const uptime = endpoint.nanogpt?.uptimePct ?? endpoint.uptime_last_30m
  const uptimeLabel = uptime !== undefined ? `${uptime.toFixed(1)}% up` : ''
  const throughput = endpoint.throughput_last_30m as
    | { p50?: number; tokensPerSecond?: number }
    | undefined
  const throughputLabel = (() => {
    const tps =
      endpoint.nanogpt?.tps ??
      (typeof throughput?.p50 === 'number'
        ? throughput.p50
        : typeof throughput?.tokensPerSecond === 'number'
          ? throughput.tokensPerSecond
          : undefined)
    if (tps === undefined) return ''
    return `${tps.toFixed(0)} tok/s`
  })()

  // Lock tooltip carries the privacy story (tier + retention) so the row
  // itself stays a plain name + stats. Exclusion reasons and "No privacy
  // data available" used to render inline — that was clutter; they now
  // only surface on hover of the lock (or in the expanded details).
  const lockTitle = endpoint.nanogpt
    ? row.tier === 'green'
      ? 'Zero data retention'
      : row.tier === 'red'
        ? 'Trains on prompts'
        : row.tier === 'orange'
          ? 'No training · retains prompts'
          : 'Retention unverified'
    : row.state === 'no-filter'
      ? ''
      : [
          tierToLockLabel(row.tier),
          ...(row.state === 'auto-excluded' ? [reasonsToTooltip(row.reasons, row.policy)] : []),
        ]
          .filter(Boolean)
          .join('\n\n')
  const detailsTitle = providerDetailsTooltip(row)

  return (
    <li
      data-ui="provider-picker-row"
      data-allowed={allowed ? 'true' : 'false'}
      data-insufficient-context={insufficientContext ? 'true' : undefined}
      data-privacy-tier={row.tier}
    >
      <div data-ui="provider-picker-row-head">
        <label data-ui="provider-picker-toggle">
          {/* Insufficient-context is purely presentational: the checkbox
              reflects the user's persisted intent, the row grays out via
              data-insufficient-context, and wire-time send skips these
              endpoints. The user can still toggle (to silence the row or
              to prepare for a shorter chat later) and the greyed-out
              state is never written back to settings. */}
          <input
            type={radioGroup ? 'radio' : 'checkbox'}
            name={radioGroup}
            checked={allowed}
            disabled={hardDenied || !onToggle}
            onChange={(e) => onToggle?.(e.target.checked)}
            aria-label={`Use ${label}`}
            {...(hardDenied
              ? { title: reasonsToTooltip(row.reasons, row.policy) }
              : insufficientContext
                ? {
                    title:
                      "Checked but greyed out — this provider can't fit the current prompt. Send will skip it until the chat shrinks.",
                  }
                : {})}
          />
          {privacyLabel || row.state !== 'no-filter' ? (
            <PrivacyLock tier={row.tier} title={privacyLabel ?? lockTitle} />
          ) : null}
          <span data-ui="provider-picker-name" title={label}>
            {label}
          </span>
        </label>
        <div data-ui="provider-picker-row-actions">
          {onUseOnly ? (
            <Button
              type="button"
              data-ui="picker-action"
              aria-label={`Use only ${label}`}
              onClick={onUseOnly}
            >
              Only
            </Button>
          ) : null}
          {onMoveUp ? (
            <IconButton
              type="button"
              data-ui="icon-button"
              data-compact
              onClick={onMoveUp}
              aria-label="Move up"
              title="Move up"
            >
              ↑
            </IconButton>
          ) : null}
          {onMoveDown ? (
            <IconButton
              type="button"
              data-ui="icon-button"
              data-compact
              onClick={onMoveDown}
              aria-label="Move down"
              title="Move down"
            >
              ↓
            </IconButton>
          ) : null}
          <IconButton
            type="button"
            data-ui="icon-button"
            data-compact
            aria-pressed={expanded}
            aria-label="Show details"
            title={detailsTitle}
            onClick={() => setExpanded((v) => !v)}
          >
            <InfoGlyph />
          </IconButton>
        </div>
      </div>
      <div data-ui="provider-picker-row-stats">
        {insufficientContext ? <span data-tone="danger">insufficient context</span> : null}
        {endpoint.nanogpt?.available === false ? <span>Unavailable</span> : null}
        {pricingLabel ? <span>{pricingLabel}</span> : null}
        {uptimeLabel ? <span>{uptimeLabel}</span> : null}
        {throughputLabel ? (
          <span>
            {throughputLabel}
            {sharedAutoMetrics ? ' (Auto)' : ''}
          </span>
        ) : null}
        {endpoint.nanogpt?.ttftMs !== undefined ? (
          <span>
            {endpoint.nanogpt.ttftMs.toFixed(0)} ms TTFT{sharedAutoMetrics ? ' (Auto)' : ''}
          </span>
        ) : null}
        {endpoint.quantization && endpoint.quantization !== 'unknown' ? (
          <span>{endpoint.quantization}</span>
        ) : null}
      </div>
      {expanded ? <ProviderDetails row={row} /> : null}
    </li>
  )
}

function PrivacyLock({ tier, title }: { tier: string; title: string }) {
  // The padlock is always rendered closed — tier is reflected via the
  // CSS `color` channel driven by `data-privacy-tier`. An open lock would
  // fight the visual hierarchy (user reads "unlocked = no privacy"),
  // whereas tier color is the actual axis.
  return (
    <span
      data-ui="provider-picker-lock"
      data-privacy-tier={tier}
      title={title}
      role="img"
      aria-label={title}
    >
      <LockIcon size={13} />
    </span>
  )
}

function ProviderDetails({ row }: { row: PickerRow }) {
  const rows = providerDetailRows(row)
  return (
    <dl data-ui="provider-picker-details">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function providerDetailsTooltip(row: PickerRow): string {
  return providerDetailRows(row)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
}

function providerDetailRows(row: PickerRow): Array<[string, string]> {
  const { endpoint, policy, policySynthesized } = row
  const boundaryEndpoint = endpointBoundaryFields(endpoint)
  const rows: Array<[string, string]> = []
  rows.push(['Provider', providerDisplayName(endpoint)])
  const routingRef = providerRoutingRef(endpoint)
  if (routingRef !== endpoint.provider_name) rows.push(['Routing ref', routingRef])
  if (endpoint.provider_model_id) rows.push(['Provider model', endpoint.provider_model_id])
  if (endpoint.status) rows.push(['Status', endpoint.status])
  if (endpoint.nanogpt?.region) rows.push(['Region', endpoint.nanogpt.region])
  if (endpoint.nanogpt?.ttftMs !== undefined)
    rows.push(['Time to first token', `${endpoint.nanogpt.ttftMs.toFixed(0)} ms`])
  if (endpoint.nanogpt?.tps !== undefined)
    rows.push(['Throughput', `${endpoint.nanogpt.tps.toFixed(0)} tok/s`])
  if (endpoint.context_length) rows.push(['Context', endpoint.context_length.toLocaleString()])
  if (endpoint.max_prompt_tokens)
    rows.push(['Max prompt', endpoint.max_prompt_tokens.toLocaleString()])
  if (endpoint.max_completion_tokens)
    rows.push(['Max completion', endpoint.max_completion_tokens.toLocaleString()])
  const prompt = Number(endpoint.pricing.prompt)
  const completion = Number(endpoint.pricing.completion)
  if (Number.isFinite(prompt)) rows.push(['Input $/M', (prompt * 1_000_000).toFixed(3)])
  if (Number.isFinite(completion)) rows.push(['Output $/M', (completion * 1_000_000).toFixed(3)])
  if (endpoint.quantization && endpoint.quantization !== 'unknown')
    rows.push(['Quantization', endpoint.quantization])
  if (endpoint.uptime_last_30m !== undefined)
    rows.push(['Uptime (30m)', `${endpoint.uptime_last_30m.toFixed(2)}%`])
  const tp = endpoint.throughput_last_30m as
    | { p50?: number; p95?: number; tokensPerSecond?: number }
    | undefined
  const tpP50 =
    typeof tp?.p50 === 'number'
      ? tp.p50
      : typeof tp?.tokensPerSecond === 'number'
        ? tp.tokensPerSecond
        : undefined
  if (tpP50 !== undefined) rows.push(['Throughput p50', `${tpP50.toFixed(0)} tok/s`])
  if (typeof tp?.p95 === 'number') rows.push(['Throughput p95', `${tp.p95.toFixed(0)} tok/s`])
  if (endpoint.latency_last_30m?.p50 !== undefined)
    rows.push(['Latency p50', `${endpoint.latency_last_30m.p50.toFixed(0)}ms`])
  if (endpoint.latency_last_30m?.p95 !== undefined)
    rows.push(['Latency p95', `${endpoint.latency_last_30m.p95.toFixed(0)}ms`])
  if (endpoint.architecture?.tokenizer) rows.push(['Tokenizer', endpoint.architecture.tokenizer])
  if (endpoint.supports_implicit_caching !== undefined) {
    rows.push(['Implicit caching', endpoint.supports_implicit_caching ? 'yes' : 'no'])
  }
  const supported = boundaryEndpoint.supported_parameters ?? []
  if (supported.length > 0) rows.push(['Parameters', supported.join(', ')])
  if (policy && row.state !== 'no-filter') {
    rows.push(['Training', policy.training ? 'yes' : 'no'])
    rows.push([
      'Retention',
      policy.retainsPrompts
        ? policy.retentionDays !== undefined
          ? `${policy.retentionDays} days`
          : 'unknown period'
        : 'none',
    ])
    if (policy.requiresUserIDs) rows.push(['User IDs', 'required'])
    if (policySynthesized) rows.push(['Source', 'offline fallback (privacy data unavailable)'])
  }
  return rows
}

function InfoGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" width="13" height="13">
      <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.25" />
      <circle cx="8" cy="4.5" r="0.9" fill="currentColor" />
      <path d="M8 6.8v5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  )
}

function ReloadIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" width="14" height="14">
      <path
        d="M3 8a5 5 0 0 1 9-3.2M13 8a5 5 0 0 1-9 3.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <path
        d="M12 2.5V5h-2.5M4 13.5V11h2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
