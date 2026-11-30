import {
  defaultRangeExtractor,
  type Range,
  useVirtualizer,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual'
import {
  lazy,
  memo,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { type ConversationDeleteMode, conversationActions } from '../../app/conversation-actions'
import type {
  ConversationMutationRunner,
  GenerationSubmission,
} from '../../app/presentation-interactions'
import type { ActiveBranchForkSlot } from '../../core/active-branch-spine'
import type { EffectiveCapability } from '../../core/capabilities'
import type { ChatSettingsPatch } from '../../core/chat-metadata'
import { resolveCutoff } from '../../core/context-cutoff'
import { groupUserAnchoredContextItems, selectContextPairs } from '../../core/context-selection'
import type { PrefillPlan } from '../../core/effective-endpoint-routing'
import type { LongMessageDisplayMode, RenderWindowLoadMode } from '../../core/global-settings'
import type { MessageBodyAuthoringOperations } from '../../core/message-body-authoring'
import { UNLIMITED_CONTEXT } from '../../core/prompt-size'
import type {
  ChatId,
  ChatSettings,
  MessageAttachmentRef,
  MessageId,
  MessageRole,
  Message as MessageRow,
  ProviderOutputMemberRef,
  ReasoningMemberRef,
} from '../../core/types'
import { navigateConversationMessage } from '../../hooks/useConversationCursor'
import { useStreamStableBranchPath } from '../../hooks/useStreamStablePromptEstimate'
import type {
  ConversationTranscriptSurface,
  MessageAttachmentRefMutation,
  MessageHeaderRow,
  TranscriptBodyWindow,
  TranscriptBodyWindowRow,
  WorkspaceFence,
} from '../../store/presentation-contracts'
import {
  transcriptBodyPageRows,
  transcriptBodyWindowFindRow,
  transcriptBodyWindowPages,
  transcriptBodyWindowRows,
} from '../../store/transcript-window'
import { announceVariantPosition } from '../../store/zustand/announcementStore'
import { Button } from '../primitives/Button'
import { Message } from './Message'
import type { InsertSlot } from './MessageActions'
import { PrefillSettingsPrompt } from './PrefillSettingsPrompt'
import {
  type ScrollRegionCommands,
  useScrollRegionCommands,
  useScrollRegionState,
} from './ScrollRegion'

const ImportModal = lazy(() =>
  import('./ImportModal').then((module) => ({ default: module.ImportModal })),
)

const TRANSCRIPT_VIRTUAL_ESTIMATED_ROW_HEIGHT = 240
const TRANSCRIPT_VIRTUAL_INITIAL_VIEWPORT_HEIGHT = 720

interface MessageListProps {
  readonly kind?: 'ready'
  binding: ConversationTranscriptSurface
  mutationsUnavailable?: boolean
  structuralMutationPending?: boolean
  runConversationMutation: ConversationMutationRunner
  chatSettings: ChatSettings
  capability?: EffectiveCapability
  prefillPlan: PrefillPlan
  longMessageDisplayMode?: LongMessageDisplayMode
  messageInitialRenderWork: number
  messageRenderWindowLoadMode: RenderWindowLoadMode
  contextPreviewFrozen?: boolean
  transcriptLoadFailed?: boolean
  onLoadOlderMessages: () => boolean
  onEditAndSendMessage: (
    message: MessageRow,
    text: string,
    options?: { prefillText?: string; attachmentRefs?: MessageAttachmentRef[] },
  ) => GenerationSubmission
  onRegenerateMessage: (
    message: MessageRow,
    options?: { settingsPatch?: ChatSettingsPatch },
  ) => GenerationSubmission
  onContinueMessage: (message: MessageRow) => GenerationSubmission
  generationSubmissionPending?: boolean
  onCancelStructuralMutation?: () => void
}

interface PointMessageListProps
  extends Pick<
    MessageListProps,
    | 'runConversationMutation'
    | 'chatSettings'
    | 'capability'
    | 'prefillPlan'
    | 'onEditAndSendMessage'
    | 'onRegenerateMessage'
    | 'onContinueMessage'
    | 'generationSubmissionPending'
    | 'structuralMutationPending'
    | 'onCancelStructuralMutation'
  > {
  readonly kind: 'point'
  readonly chatId: ChatId
  readonly workspaceFence: WorkspaceFence
  readonly window: TranscriptBodyWindow
  readonly longMessageDisplayMode?: LongMessageDisplayMode
}

type MessageListSurfaceProps = MessageListProps | PointMessageListProps

interface InsertTarget {
  messageId: MessageId
  slot: InsertSlot
  defaultRole: MessageRole
}

interface GenerationContinuityIntent {
  readonly revision: number
  readonly userScrollRevision: number
  readonly messageIds: Set<MessageId>
  readonly phase: 'retained' | 'releasing'
}

type RenderableMessageRow = Pick<
  TranscriptBodyWindowRow,
  'message' | 'bodyVersion' | 'bodyExact'
> & {
  readonly intentOnly?: boolean
  readonly fork?: ActiveBranchForkSlot
}

// Pick the conversational counterpart of a role. user↔assistant is the
// natural "next line of dialogue" pairing; system / tool / developer
// stay as themselves because their counterparts aren't well-defined.
function oppositeRole(role: MessageRole): MessageRole {
  if (role === 'user') return 'assistant'
  if (role === 'assistant') return 'user'
  return role
}

// Memoized at the list level so prefs changes (theme, send shortcut,
// chat width) on the Shell don't cascade into a re-render of the
// markdown-heavy children.
const MessageListSurface = memo(function MessageListSurface(props: MessageListSurfaceProps) {
  const point = props.kind === 'point'
  const chatId = point ? props.chatId : props.binding.seal.chatId
  const branchSnapshot = point ? props.window : props.binding.window
  const presentationFence = point ? props.workspaceFence : props.binding.seal
  const branchSpine = point ? null : props.binding.spine
  const activePath = branchSpine?.path ?? null
  const presentationOnly = point ? false : props.binding.currency !== 'current'
  const mutationsUnavailable = point ? false : props.mutationsUnavailable === true
  const structuralMutationPending = props.structuralMutationPending === true
  const runConversationMutation = props.runConversationMutation
  const chatSettings = props.chatSettings
  const capability = props.capability
  const prefillPlan = props.prefillPlan
  const longMessageDisplayMode = props.longMessageDisplayMode ?? 'full'
  const messageInitialRenderWork = point ? 1 : props.messageInitialRenderWork
  const messageRenderWindowLoadMode = point ? 'manual' : props.messageRenderWindowLoadMode
  const contextPreviewFrozen = point ? false : props.contextPreviewFrozen === true
  const transcriptLoadFailed = point ? false : props.transcriptLoadFailed === true
  const onLoadOlderMessages = point ? null : props.onLoadOlderMessages
  const onEditAndSendMessage = props.onEditAndSendMessage
  const onRegenerateMessage = props.onRegenerateMessage
  const onContinueMessage = props.onContinueMessage
  const generationSubmissionPending = props.generationSubmissionPending === true
  const onCancelStructuralMutation = props.onCancelStructuralMutation
  const hiddenOlderCount = branchSnapshot.offset
  const staleBodyCount = branchSnapshot.staleBodyCount
  const canRetryLoadedBodies = transcriptLoadFailed && staleBodyCount > 0
  const windowLoadVisible = hiddenOlderCount > 0 || canRetryLoadedBodies
  const branchLength = activePath?.length ?? 0
  const [insertTarget, setInsertTarget] = useState<InsertTarget | null>(null)
  const contextPreviewPath = useStreamStableBranchPath(activePath, contextPreviewFrozen)
  // Prefill UI gating for the inline editor's "Save & Send" path. The
  // button hides on `unsupported` models (Claude ≥ 4.6 / OpenAI / gpt-oss);
  // on every other class it shows up next to Save & Send.
  const prefillSupported = prefillPlan.availability !== 'unsupported'
  const prefillSettingsPrompt = useMemo(
    () =>
      prefillSupported ? <PrefillSettingsPrompt chatId={chatId} plan={prefillPlan} /> : undefined,
    [chatId, prefillPlan, prefillSupported],
  )
  // Track the focused message id via a ref; the DOM's `:focus-within` +
  // `data-message-id` tuple on each <article> identifies which message the
  // user is navigating. Keeps keyboard shortcuts tied to "the message just
  // clicked" without forcing a controlled-selection state.
  const listRef = useRef<HTMLDivElement | null>(null)
  const virtualWindowRef = useRef<HTMLDivElement | null>(null)
  const [listMounted, setListMounted] = useState(false)
  const [virtualScrollMargin, setVirtualScrollMargin] = useState(0)
  const [historyDemandAnchor, setHistoryDemandAnchor] = useState<HistoryDemandAnchor | null>(null)
  const historyDemandRevisionRef = useRef(0)
  const measuredVirtualMessageIdsRef = useRef(new Set<MessageId>())
  const measuringHistoryGeometryRef = useRef(false)
  const generationContinuityRevisionRef = useRef(0)
  const generationContinuityIntentRef = useRef<GenerationContinuityIntent | null>(null)
  const [generationContinuityIntent, setGenerationContinuityIntent] =
    useState<GenerationContinuityIntent | null>(null)
  const loadOlderRef = useRef<HTMLDivElement | null>(null)
  const scrollRegionCommands = useScrollRegionCommands()
  const scrollRegionState = useScrollRegionState()
  const bindList = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node
    setListMounted(node !== null)
  }, [])

  const claimGenerationContinuity = useCallback((): number | null => {
    const messageIds = [
      ...(listRef.current?.querySelectorAll<HTMLElement>('[data-ui="message"][data-message-id]') ??
        []),
    ].flatMap((element) => {
      const messageId = element.dataset.messageId
      return messageId ? [messageId] : []
    })
    if (messageIds.length === 0) return null
    generationContinuityRevisionRef.current += 1
    const revision = generationContinuityRevisionRef.current
    const intent = {
      revision,
      userScrollRevision: scrollRegionCommands?.getUserScrollRevision() ?? 0,
      messageIds: new Set(messageIds),
      phase: 'retained' as const,
    }
    generationContinuityIntentRef.current = intent
    setGenerationContinuityIntent(intent)
    return revision
  }, [scrollRegionCommands])
  const releaseGenerationContinuity = useCallback((revision: number | null) => {
    if (revision === null) return
    if (generationContinuityIntentRef.current?.revision === revision) {
      generationContinuityIntentRef.current = null
    }
    setGenerationContinuityIntent((current) =>
      current?.revision === revision && current.phase === 'retained'
        ? { ...current, messageIds: new Set(), phase: 'releasing' }
        : current,
    )
  }, [])
  const ownGenerationContinuity = useCallback(
    (start: () => GenerationSubmission): GenerationSubmission => {
      const revision = claimGenerationContinuity()
      try {
        const submission = start()
        if (submission.kind === 'not-started') {
          releaseGenerationContinuity(revision)
        } else {
          void submission.generationSettled
            .then(
              () => releaseGenerationContinuity(revision),
              () => releaseGenerationContinuity(revision),
            )
            .catch((error: unknown) => {
              console.error('Generation continuity release failed', error)
            })
        }
        return submission
      } catch (error) {
        releaseGenerationContinuity(revision)
        throw error
      }
    },
    [claimGenerationContinuity, releaseGenerationContinuity],
  )

  useEffect(() => {
    if (mutationsUnavailable) setInsertTarget(null)
  }, [mutationsUnavailable])

  const handleBeginEdit = useCallback(
    (presentationFence: WorkspaceFence, message: MessageRow) =>
      conversationActions.beginMessageEditSession(presentationFence, message.chatId, message.id),
    [],
  )

  const handleEditInPlace = useCallback(
    (
      m: MessageRow,
      text: string,
      authoring?: MessageBodyAuthoringOperations,
      attachmentRefs?: MessageAttachmentRef[],
    ) => {
      return runConversationMutation({ kind: 'edit', chatId, messageId: m.id }, (signal) =>
        conversationActions.editMessage(chatId, m, text, signal, authoring, attachmentRefs),
      )
    },
    [chatId, runConversationMutation],
  )
  const handleToggleReasoningHidden = useCallback(
    (m: MessageRow, member: ReasoningMemberRef) => {
      return runConversationMutation(
        { kind: 'reasoning', chatId, messageId: m.id, member },
        (signal) => conversationActions.toggleReasoning(chatId, m, member, signal),
      )
    },
    [chatId, runConversationMutation],
  )
  const handleEditReasoning = useCallback(
    (m: MessageRow, member: Extract<ReasoningMemberRef, { kind: 'visible' }>, text: string) => {
      return runConversationMutation(
        { kind: 'reasoning', chatId, messageId: m.id, member },
        (signal) => conversationActions.editReasoning(chatId, m, member, text, signal),
      )
    },
    [chatId, runConversationMutation],
  )
  const handleToggleToolHidden = useCallback(
    (m: MessageRow, member: ProviderOutputMemberRef) => {
      return runConversationMutation(
        { kind: 'provider-output', chatId, messageId: m.id, member },
        (signal) => conversationActions.toggleProviderOutput(chatId, m, member, signal),
      )
    },
    [chatId, runConversationMutation],
  )
  const handleToggleContextVisibility = useCallback(
    (m: MessageRow) => {
      return runConversationMutation({ kind: 'context', chatId, messageId: m.id }, (signal) =>
        conversationActions.toggleContext(chatId, m, signal),
      )
    },
    [chatId, runConversationMutation],
  )
  const handleDismissGenerationNotice = useCallback(
    (m: MessageRow) => {
      return runConversationMutation(
        { kind: 'generation-notice', chatId, messageId: m.id },
        (signal) => conversationActions.dismissGenerationNotice(chatId, m, signal),
      )
    },
    [chatId, runConversationMutation],
  )
  const handleMutateAttachmentRef = useCallback(
    (m: MessageRow, mutation: MessageAttachmentRefMutation) =>
      conversationActions.mutateAttachment(m, mutation),
    [],
  )

  const handleEditAndSend = useCallback(
    (
      m: MessageRow,
      text: string,
      opts?: { prefillText?: string; attachmentRefs?: MessageAttachmentRef[] },
    ) => {
      return ownGenerationContinuity(() => onEditAndSendMessage(m, text, opts))
    },
    [onEditAndSendMessage, ownGenerationContinuity],
  )

  const handleRegenerate = useCallback(
    (m: MessageRow, options?: { settingsPatch?: ChatSettingsPatch }) => {
      return ownGenerationContinuity(() => onRegenerateMessage(m, options))
    },
    [onRegenerateMessage, ownGenerationContinuity],
  )

  const handleContinue = useCallback(
    (m: MessageRow) => {
      return ownGenerationContinuity(() => onContinueMessage(m))
    },
    [onContinueMessage, ownGenerationContinuity],
  )

  const handleForkChat = useCallback(
    (m: MessageRow) => {
      return runConversationMutation(
        { kind: 'fork', chatId, messageId: m.id },
        (signal, reportPhase) => conversationActions.forkMessage(chatId, m, signal, reportPhase),
      )
    },
    [chatId, runConversationMutation],
  )

  const handleDeleteMessage = useCallback(
    (m: MessageRow, mode: ConversationDeleteMode, roleMismatch = false) => {
      return runConversationMutation({ kind: 'delete', chatId }, (signal, reportPhase) =>
        conversationActions.deleteMessage(chatId, m.id, mode, roleMismatch, signal, reportPhase),
      )
    },
    [chatId, runConversationMutation],
  )

  // Smart role defaults per the user's "insert should be smart" rule:
  //   - sibling of M   → same role as M (siblings are variants)
  //   - before M       → opposite of M (forms a conversation pair with M)
  //   - after M        → opposite of M (the next turn in the dialogue).
  //                      This also handles the "after the last message"
  //                      case naturally: if the chat ends on user, an
  //                      assistant is seeded; if it ends on assistant, a
  //                      user is seeded.
  const openInsert = useCallback((target: MessageRow, slot: InsertSlot) => {
    const defaultRole = slot === 'sibling' ? target.role : oppositeRole(target.role)
    setInsertTarget({ messageId: target.id, slot, defaultRole })
  }, [])

  // Keyboard affordances per §10.6 / §10.14. `[` / `]` swipe variants,
  // `⇧⌘R` regenerates the focused assistant. Ignored while typing in a
  // textarea/input so users don't fight with their composer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      const activeTag = (document.activeElement?.tagName ?? '').toLowerCase()
      const isTyping = activeTag === 'input' || activeTag === 'textarea'
      if (isTyping) return
      const focusedId = focusedMessageInList(listRef.current)
      if (!focusedId) return
      const focusedRow = transcriptBodyWindowFindRow(branchSnapshot, focusedId)
      if (!focusedRow) return
      const focused = focusedRow.message
      if (e.key === '[' || e.key === ']') {
        e.preventDefault()
        if (!branchSpine) return
        const slot = branchSpine.forkFor(focusedId)
        if (!slot || slot.liveCount < 2) return
        const movingBackward = e.key === '['
        const chosenId = movingBackward
          ? (slot.previousMessageId ?? slot.lastMessageId)
          : (slot.nextMessageId ?? slot.firstMessageId)
        const targetIndex = movingBackward
          ? (slot.position - 1 + slot.liveCount) % slot.liveCount
          : (slot.position + 1) % slot.liveCount
        navigateConversationMessage(chatId, chosenId)
        announceVariantPosition(targetIndex, slot.liveCount)
        return
      }
      if (mutationsUnavailable) return
      if (e.key === 'R' && e.shiftKey && (e.metaKey || e.ctrlKey) && focused.role === 'assistant') {
        e.preventDefault()
        void handleRegenerate(focused)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [branchSnapshot, branchSpine, chatId, handleRegenerate, mutationsUnavailable])

  const roleMismatchIdsOnPath = useMemo(() => {
    const set = new Set<MessageId>()
    if (!activePath) return set
    for (const { header } of transcriptBodyWindowRows(branchSnapshot)) {
      const prev = header.parentId ? activePath.get(header.parentId) : undefined
      if (prev?.role === header.role) set.add(header.id)
    }
    return set
  }, [activePath, branchSnapshot])

  const excludedIds = useMemo(() => {
    return computeExcludedIds(
      contextPreviewPath?.materializeNodes() ?? [],
      chatSettings,
      capability,
    )
  }, [capability, chatSettings, contextPreviewPath])
  const renderableMessageRows = useMemo(() => {
    return [...transcriptBodyWindowPages(branchSnapshot)].flatMap((page) => [
      ...transcriptBodyPageRows(page),
    ])
  }, [branchSnapshot])
  const shouldVirtualize =
    !point && renderableMessageRows.length > Math.max(1, messageInitialRenderWork)
  const measureVirtualRows = !point && renderableMessageRows.length > 0
  const layoutAnchorMessageId = scrollRegionCommands?.getLayoutAnchorMessageId() ?? null
  const { renderableMessageIds, renderableMessageIndexById } = useMemo(() => {
    const renderableMessageIds: MessageId[] = []
    const renderableMessageIndexById = new Map<MessageId, number>()
    for (const { message } of renderableMessageRows) {
      renderableMessageIndexById.set(message.id, renderableMessageIds.length)
      renderableMessageIds.push(message.id)
    }
    return { renderableMessageIds, renderableMessageIndexById }
  }, [renderableMessageRows])
  const currentUserScrollRevision = scrollRegionCommands?.getUserScrollRevision() ?? 0
  const generationContinuityMessageIds = useMemo(() => {
    if (
      !generationContinuityIntent ||
      currentUserScrollRevision > generationContinuityIntent.userScrollRevision
    ) {
      return []
    }
    return [...generationContinuityIntent.messageIds].filter((messageId) =>
      renderableMessageIndexById.has(messageId),
    )
  }, [currentUserScrollRevision, generationContinuityIntent, renderableMessageIndexById])
  useEffect(() => {
    if (generationContinuityIntent?.phase !== 'releasing') return
    const revision = generationContinuityIntent.revision
    setGenerationContinuityIntent((current) =>
      current?.revision === revision && current.phase === 'releasing' ? null : current,
    )
  }, [generationContinuityIntent])
  const messageVirtualizer = useTranscriptVirtualizer({
    renderableMessageIds,
    renderableMessageIndexById,
    listRef,
    listMounted,
    historyDemandAnchor,
    generationContinuityIntent,
    messageInitialRenderWork,
    measuredVirtualMessageIdsRef,
    measuringHistoryGeometryRef,
    scrollRegionCommands,
    scrollRegionState,
    shouldVirtualize,
    virtualScrollMargin,
    measureVirtualRows,
  })
  const bindVirtualWindow = useCallback(
    (node: HTMLDivElement | null) => {
      virtualWindowRef.current = node
      messageVirtualizer.containerRef(shouldVirtualize ? node : null)
      if (node && !shouldVirtualize) node.style.height = ''
    },
    [messageVirtualizer, shouldVirtualize],
  )
  const measureVirtualMessage = useCallback(
    (node: HTMLDivElement | null) => {
      const messageId = node
        ?.querySelector<HTMLElement>('[data-ui="message"][data-message-id]')
        ?.getAttribute('data-message-id')
      const intent = generationContinuityIntentRef.current
      if (
        node &&
        messageId &&
        intent &&
        (scrollRegionCommands?.getUserScrollRevision() ?? 0) <= intent.userScrollRevision
      ) {
        intent.messageIds.add(messageId)
      }
      messageVirtualizer.measureElement(node)
    },
    [messageVirtualizer, scrollRegionCommands],
  )
  const bindVirtualMessage = useCallback(
    (node: HTMLDivElement | null) => {
      if (node && !shouldVirtualize) node.style.removeProperty('transform')
      measureVirtualMessage(node)
    },
    [measureVirtualMessage, shouldVirtualize],
  )
  useLayoutEffect(() => {
    void windowLoadVisible
    const windowElement = virtualWindowRef.current
    const region = listMounted
      ? listRef.current?.closest<HTMLElement>('[data-ui="scroll-region"]')
      : null
    if (!windowElement || !region) return
    const margin =
      windowElement.getBoundingClientRect().top -
      region.getBoundingClientRect().top +
      region.scrollTop
    setVirtualScrollMargin((current) => (Math.abs(current - margin) < 0.5 ? current : margin))
  }, [listMounted, windowLoadVisible])
  const virtualItems = shouldVirtualize ? messageVirtualizer.getVirtualItems() : []
  const mountedVirtualItems =
    shouldVirtualize && virtualItems.length > 0
      ? virtualItems
      : renderableMessageRows.map(
          ({ message }, index): VirtualItem => ({
            index,
            key: message.id,
            start: 0,
            end: 0,
            size: 0,
            lane: 0,
          }),
        )
  const renderedMessageCount = renderableMessageRows.length
  useLayoutEffect(() => {
    if (renderedMessageCount === 0) return
    const anchorIndex = historyDemandAnchor
      ? (renderableMessageIndexById.get(historyDemandAnchor.messageId) ?? -1)
      : -1
    if (historyDemandAnchor && anchorIndex > 0) {
      measuringHistoryGeometryRef.current = true
      try {
        for (const element of virtualWindowRef.current?.querySelectorAll<HTMLDivElement>(
          '[data-ui="message-virtual-row"][data-index]',
        ) ?? []) {
          const index = Number(element.dataset.index)
          if (!Number.isInteger(index) || index < 0 || index >= anchorIndex) continue
          const key = messageVirtualizer.options.getItemKey(index)
          if (messageVirtualizer.itemSizeCache.has(key)) continue
          const size = element.offsetHeight
          if (size <= 0) continue
          measuredVirtualMessageIdsRef.current.add(String(key))
          messageVirtualizer.resizeItem(index, size)
        }
      } finally {
        measuringHistoryGeometryRef.current = false
      }
    }
    scrollRegionCommands?.reconcileLayoutAnchor()
  }, [
    historyDemandAnchor,
    messageVirtualizer,
    renderableMessageIndexById,
    renderedMessageCount,
    scrollRegionCommands,
  ])
  const branchCountsKnown =
    !point &&
    renderableMessageRows.every(({ message }) => Boolean(branchSpine?.forkFor(message.id)))
  const effectiveRenderedMessageCount = renderedMessageCount
  const loadOlderMessages = useCallback(() => {
    if (presentationOnly) return
    if (!onLoadOlderMessages) return
    if (hiddenOlderCount <= 0 && !canRetryLoadedBodies) return
    if (!onLoadOlderMessages()) return
    if (scrollRegionCommands) {
      if (scrollRegionCommands.captureLayoutAnchor()) {
        const anchor = scrollRegionCommands.getLayoutAnchorSnapshot()
        if (anchor?.messageId) {
          for (const previous of listRef.current?.querySelectorAll<HTMLElement>(
            '[data-scroll-anchor="history-demand"]',
          ) ?? []) {
            previous.removeAttribute('data-scroll-anchor')
          }
          anchor.element.dataset.scrollAnchor = 'history-demand'
          historyDemandRevisionRef.current += 1
          setHistoryDemandAnchor({
            messageId: anchor.messageId,
            coordinate: anchor.coordinate,
            revision: historyDemandRevisionRef.current,
          })
        }
      }
    }
  }, [
    canRetryLoadedBodies,
    hiddenOlderCount,
    onLoadOlderMessages,
    presentationOnly,
    scrollRegionCommands,
  ])

  useEffect(() => {
    if (scrollRegionState !== 'follow') return
    setHistoryDemandAnchor(null)
    for (const previous of listRef.current?.querySelectorAll<HTMLElement>(
      '[data-scroll-anchor="history-demand"]',
    ) ?? []) {
      previous.removeAttribute('data-scroll-anchor')
    }
  }, [scrollRegionState])

  useEffect(() => {
    if (presentationOnly) return
    if (messageRenderWindowLoadMode !== 'auto') return
    if (hiddenOlderCount <= 0) return
    if (scrollRegionState !== 'pinned') return
    if (typeof IntersectionObserver === 'undefined') return
    const target = loadOlderRef.current
    const root = listRef.current?.closest<HTMLDivElement>('[data-ui="scroll-region"]')
    if (!target || !root) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadOlderMessages()
      },
      { root, rootMargin: '240px 0px 0px 0px', threshold: 0 },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [
    hiddenOlderCount,
    loadOlderMessages,
    messageRenderWindowLoadMode,
    presentationOnly,
    scrollRegionState,
  ])

  const renderMessageRow = useCallback(
    ({
      message: m,
      bodyVersion,
      bodyExact,
      intentOnly = false,
      fork,
    }: RenderableMessageRow): ReactNode => {
      const rowMutationsUnavailable = mutationsUnavailable || intentOnly
      const parent = m.parentId ? activePath?.get(m.parentId) : undefined
      const showStaleHint =
        m.role === 'assistant' &&
        parent?.role === 'user' &&
        parent.editedAt !== undefined &&
        parent.editedAt > (m.generation?.startedAt ?? m.createdAt)
      const branchContext = fork ?? branchSpine?.forkFor(m.id)
      const hasSiblingVariants = (branchContext?.liveCount ?? 0) > 1
      return (
        <Message
          key={m.id}
          chatId={chatId}
          message={m}
          bodyVersion={bodyVersion}
          bodyExact={bodyExact}
          {...(hasSiblingVariants && branchContext ? { branchContext } : {})}
          generationSubmissionPending={generationSubmissionPending}
          structuralMutationPending={structuralMutationPending}
          {...(onCancelStructuralMutation ? { onCancelStructuralMutation } : {})}
          presentationOnly={rowMutationsUnavailable}
          presentationFence={presentationFence}
          onBeginEdit={handleBeginEdit}
          onEditInPlace={handleEditInPlace}
          onToggleContextVisibility={handleToggleContextVisibility}
          onDismissGenerationNotice={handleDismissGenerationNotice}
          onMutateAttachmentRef={handleMutateAttachmentRef}
          onToggleReasoningDetailHidden={handleToggleReasoningHidden}
          onEditReasoningDetail={handleEditReasoning}
          onToggleProviderOutputItemHidden={handleToggleToolHidden}
          {...(m.role === 'user'
            ? {
                onEditAndSend: handleEditAndSend,
                ...(prefillSupported
                  ? {
                      showPrefillButton: true,
                      defaultPrefill: chatSettings.defaultPrefill ?? '',
                      prefillSettingsPrompt,
                    }
                  : {}),
              }
            : {})}
          {...(m.role === 'assistant'
            ? {
                onRegenerate: handleRegenerate,
                onContinue: handleContinue,
              }
            : {})}
          onForkChat={handleForkChat}
          onDeleteMessage={handleDeleteMessage}
          onInsert={openInsert}
          {...(roleMismatchIdsOnPath.has(m.id) ? { roleMismatch: true } : {})}
          {...(showStaleHint ? { staleReplyHint: true } : {})}
          {...(excludedIds.has(m.id) ? { excludedFromContext: true } : {})}
          longMessageDisplayMode={longMessageDisplayMode}
        />
      )
    },
    [
      branchSpine,
      chatId,
      chatSettings.defaultPrefill,
      excludedIds,
      generationSubmissionPending,
      handleContinue,
      handleBeginEdit,
      handleDismissGenerationNotice,
      handleEditAndSend,
      handleEditInPlace,
      handleEditReasoning,
      handleDeleteMessage,
      handleForkChat,
      handleMutateAttachmentRef,
      handleRegenerate,
      handleToggleContextVisibility,
      handleToggleReasoningHidden,
      handleToggleToolHidden,
      longMessageDisplayMode,
      openInsert,
      prefillSettingsPrompt,
      prefillSupported,
      mutationsUnavailable,
      roleMismatchIdsOnPath,
      activePath,
      structuralMutationPending,
      onCancelStructuralMutation,
      presentationFence,
    ],
  )
  const renderMountedMessage = useCallback(
    (virtualItem: VirtualItem): ReactNode => {
      const row = renderableMessageRows[virtualItem.index]
      if (!row) return null
      return (
        <div
          key={row.message.id}
          data-ui="message-virtual-row"
          data-index={virtualItem.index}
          data-terminal={virtualItem.index === renderableMessageRows.length - 1 || undefined}
          ref={measureVirtualRows ? bindVirtualMessage : undefined}
        >
          {renderMessageRow(row)}
        </div>
      )
    },
    [bindVirtualMessage, measureVirtualRows, renderMessageRow, renderableMessageRows],
  )

  return (
    <div
      data-ui="message-list"
      data-chat-id={chatId}
      data-presentation-kind={point ? 'point' : 'ready'}
      role="log"
      aria-live={presentationOnly ? 'off' : 'polite'}
      aria-relevant="additions"
      ref={bindList}
      data-initial-render-work={messageInitialRenderWork}
      data-rendered-count={effectiveRenderedMessageCount}
      data-mounted-count={mountedVirtualItems.length}
      data-generation-continuity-count={generationContinuityMessageIds.length}
      data-user-scroll-revision={currentUserScrollRevision}
      data-generation-captured-user-scroll-revision={generationContinuityIntent?.userScrollRevision}
      data-virtualized={shouldVirtualize ? 'true' : 'false'}
      data-layout-anchor-id={layoutAnchorMessageId ?? undefined}
      data-history-demand-anchor-id={historyDemandAnchor?.messageId}
      data-history-demand-anchor-coordinate={historyDemandAnchor?.coordinate}
      data-history-demand-revision={historyDemandAnchor?.revision}
      data-total-count={point ? undefined : branchLength}
      data-branch-counts={branchCountsKnown ? 'known' : 'pending'}
      aria-busy={presentationOnly || undefined}
      data-presentation-only={presentationOnly || undefined}
    >
      {windowLoadVisible ? (
        <div key="message-window-load" ref={loadOlderRef} data-ui="message-window-load">
          <Button
            type="button"
            data-ui="load-more-messages"
            onClick={loadOlderMessages}
            disabled={presentationOnly}
          >
            {transcriptLoadFailed ? 'Retry' : 'Load more'}
          </Button>
          {hiddenOlderCount > 0 ? <span>{hiddenOlderCount} older</span> : null}
        </div>
      ) : null}
      <div
        key="message-virtual-window"
        ref={bindVirtualWindow}
        data-ui="message-virtual-window"
        data-virtualized={shouldVirtualize ? 'true' : 'false'}
      >
        {mountedVirtualItems.map(renderMountedMessage)}
      </div>
      {insertTarget ? (
        <Suspense
          fallback={
            <div data-ui="surface-loading" data-placement="overlay" role="status">
              Loading import…
            </div>
          }
        >
          <ImportModal
            chatId={chatId}
            slot={{
              kind: insertTarget.slot,
              messageId: insertTarget.messageId,
            }}
            defaultRole={insertTarget.defaultRole}
            onClose={() => setInsertTarget(null)}
            onDone={() => setInsertTarget(null)}
          />
        </Suspense>
      ) : null}
    </div>
  )
})

interface HistoryDemandAnchor {
  readonly messageId: MessageId
  readonly coordinate: number
  readonly revision: number
}

function focusedMessageInList(list: HTMLDivElement | null): MessageId | null {
  const el = list?.querySelector<HTMLElement>('[data-ui="message"]:focus-within')
  return el?.getAttribute('data-message-id') ?? null
}

interface TranscriptVirtualizerInput {
  readonly renderableMessageIds: readonly MessageId[]
  readonly renderableMessageIndexById: ReadonlyMap<MessageId, number>
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly listMounted: boolean
  readonly historyDemandAnchor: HistoryDemandAnchor | null
  readonly generationContinuityIntent: GenerationContinuityIntent | null
  readonly messageInitialRenderWork: number
  readonly measuredVirtualMessageIdsRef: RefObject<Set<MessageId>>
  readonly measuringHistoryGeometryRef: RefObject<boolean>
  readonly scrollRegionCommands: ScrollRegionCommands | null
  readonly scrollRegionState: ReturnType<typeof useScrollRegionState>
  readonly shouldVirtualize: boolean
  readonly virtualScrollMargin: number
  readonly measureVirtualRows: boolean
}

function useTranscriptVirtualizer({
  renderableMessageIds,
  renderableMessageIndexById,
  listRef,
  listMounted,
  historyDemandAnchor,
  generationContinuityIntent,
  messageInitialRenderWork,
  measuredVirtualMessageIdsRef,
  measuringHistoryGeometryRef,
  scrollRegionCommands,
  scrollRegionState,
  shouldVirtualize,
  virtualScrollMargin,
  measureVirtualRows,
}: TranscriptVirtualizerInput) {
  const getItemKey = useCallback(
    (index: number) => renderableMessageIds[index] ?? index,
    [renderableMessageIds],
  )
  const extractVirtualMessageRange = useCallback(
    (range: Range): number[] => {
      const requiredIndices = new Set(defaultRangeExtractor(range))
      if (scrollRegionState === 'follow' && renderableMessageIds.length > 0) {
        const tailFloorStart = Math.max(
          0,
          renderableMessageIds.length - Math.max(1, messageInitialRenderWork),
        )
        for (let index = tailFloorStart; index < renderableMessageIds.length; index += 1) {
          requiredIndices.add(index)
        }
      }
      const retainedMessageIds = new Set([
        scrollRegionCommands?.getLayoutAnchorMessageId() ?? null,
        historyDemandAnchor?.messageId ?? null,
        focusedMessageInList(listRef.current),
        ...(generationContinuityIntent?.messageIds ?? []),
      ])
      for (const messageId of retainedMessageIds) {
        if (!messageId) continue
        const retainedIndex = renderableMessageIndexById.get(messageId) ?? -1
        if (retainedIndex >= 0) requiredIndices.add(retainedIndex)
      }
      if (historyDemandAnchor) {
        const anchorIndex = renderableMessageIndexById.get(historyDemandAnchor.messageId) ?? -1
        for (let index = 0; index < anchorIndex; index += 1) {
          const messageId = renderableMessageIds[index]
          if (messageId && !measuredVirtualMessageIdsRef.current.has(messageId)) {
            requiredIndices.add(index)
          }
        }
      }
      return [...requiredIndices].sort((left, right) => left - right)
    },
    [
      listRef,
      generationContinuityIntent,
      historyDemandAnchor,
      messageInitialRenderWork,
      measuredVirtualMessageIdsRef,
      renderableMessageIndexById,
      renderableMessageIds,
      scrollRegionCommands,
      scrollRegionState,
    ],
  )
  const applyVirtualizerScroll = useCallback(
    (offset: number, options: { adjustments?: number }) => {
      if (!shouldVirtualize) return
      scrollRegionCommands?.applyVirtualizerOffset(offset, options.adjustments)
    },
    [scrollRegionCommands, shouldVirtualize],
  )
  const ignorePreVirtualMeasurementAdjustment = useCallback(() => false, [])
  const reconcileVirtualMessageGeometry = useCallback(() => {
    if (measuringHistoryGeometryRef.current) return
    scrollRegionCommands?.reconcileLayoutAnchor()
  }, [measuringHistoryGeometryRef, scrollRegionCommands])
  const measureVirtualMessageSize = useCallback(
    (
      element: HTMLDivElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ) => {
      const index = instance.indexFromElement(element)
      const key = instance.options.getItemKey(index)
      const box = entry?.borderBoxSize[0]
      const size = box
        ? Math.round(box[instance.options.horizontal ? 'inlineSize' : 'blockSize'])
        : (instance.itemSizeCache.get(key) ?? element.offsetHeight)
      if (size > 0) measuredVirtualMessageIdsRef.current.add(String(key))
      return size
    },
    [measuredVirtualMessageIdsRef],
  )
  const adjustOnlyRowsBeforeLayoutAnchor = useCallback(
    (item: VirtualItem, _delta: number, instance: Virtualizer<HTMLDivElement, HTMLDivElement>) => {
      const anchorMessageId = scrollRegionCommands?.getLayoutAnchorMessageId() ?? null
      const anchorIndex = anchorMessageId
        ? renderableMessageIndexById.get(anchorMessageId)
        : undefined
      if (anchorIndex !== undefined) return item.index < anchorIndex
      return (
        item.start < (instance.scrollOffset ?? 0) &&
        (!instance.itemSizeCache.has(item.key) || instance.scrollDirection !== 'backward')
      )
    },
    [renderableMessageIndexById, scrollRegionCommands],
  )
  const getScrollElement = () =>
    listMounted
      ? (listRef.current?.closest<HTMLDivElement>('[data-ui="scroll-region"]') ?? null)
      : null
  const messageVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: renderableMessageIds.length,
    getScrollElement,
    estimateSize: () => TRANSCRIPT_VIRTUAL_ESTIMATED_ROW_HEIGHT,
    getItemKey,
    overscan: Math.max(
      1,
      messageInitialRenderWork -
        Math.ceil(
          TRANSCRIPT_VIRTUAL_INITIAL_VIEWPORT_HEIGHT / TRANSCRIPT_VIRTUAL_ESTIMATED_ROW_HEIGHT,
        ),
    ),
    initialRect: { width: 1280, height: TRANSCRIPT_VIRTUAL_INITIAL_VIEWPORT_HEIGHT },
    initialOffset: () => getScrollElement()?.scrollTop ?? 0,
    scrollMargin: virtualScrollMargin,
    scrollToFn: applyVirtualizerScroll,
    rangeExtractor: extractVirtualMessageRange,
    anchorTo: shouldVirtualize ? 'end' : 'start',
    useFlushSync:
      scrollRegionState === 'pinned' &&
      generationContinuityIntent === null &&
      historyDemandAnchor === null,
    directDomUpdates: shouldVirtualize,
    directDomUpdatesMode: 'position',
    onChange: reconcileVirtualMessageGeometry,
    measureElement: measureVirtualMessageSize,
    enabled: measureVirtualRows,
  })
  useLayoutEffect(() => {
    // TanStack disconnects its observer on unmount but keeps the measured elements.
    return () => messageVirtualizer.elementsCache.clear()
  }, [messageVirtualizer])
  messageVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = shouldVirtualize
    ? adjustOnlyRowsBeforeLayoutAnchor
    : ignorePreVirtualMeasurementAdjustment
  return messageVirtualizer
}

export const MessageList = MessageListSurface
export const MessageListPoint = MessageListSurface

// Compute which messages would be trimmed out of the next request given
// the chat's context settings. Uses a chars/4 approximation — the real
// tokenizer machinery lives in core/prompt-size but this runs per render
// so cheap wins. Result drives the dashed-ring on profile glyphs.
//
type ContextEstimateRow = Pick<
  MessageHeaderRow,
  | 'id'
  | 'role'
  | 'hiddenFromContext'
  | 'originalCharCount'
  | 'charCountDelta'
  | 'cachedTokenEstimate'
  | 'originalTokenEstimate'
>

function computeExcludedIds(
  path: readonly ContextEstimateRow[],
  settings: ChatSettings,
  capability?: EffectiveCapability,
): Set<MessageId> {
  const out = new Set<MessageId>()
  if (path.length === 0) return out
  for (const message of path) {
    if (message.hiddenFromContext) out.add(message.id)
  }
  if (settings.contextStrategy.kind !== 'sliding_window') return out
  const providerCap = capability?.maxPromptTokens ?? capability?.contextLength
  const cutoff = resolveCutoff(settings, providerCap ?? null)
  if (!Number.isFinite(cutoff)) return out
  const maxCompletionStored = settings.maxCompletionTokens
  const maxCompletion =
    maxCompletionStored === UNLIMITED_CONTEXT ? 0 : (maxCompletionStored ?? 4096)
  const budget = Math.max(0, cutoff - maxCompletion)
  const tokensFor = (m: ContextEstimateRow): number | undefined => {
    if (typeof m.cachedTokenEstimate === 'number' && Number.isFinite(m.cachedTokenEstimate)) {
      return Math.max(0, Math.ceil(m.cachedTokenEstimate))
    }
    if (typeof m.originalTokenEstimate === 'number' && Number.isFinite(m.originalTokenEstimate)) {
      return Math.max(0, Math.ceil(m.originalTokenEstimate))
    }
    if (typeof m.originalCharCount === 'number' && Number.isFinite(m.originalCharCount)) {
      const delta =
        typeof m.charCountDelta === 'number' && Number.isFinite(m.charCountDelta)
          ? m.charCountDelta
          : 0
      return Math.ceil(Math.max(0, m.originalCharCount + delta) / 4)
    }
    return undefined
  }
  const eligible = path.filter((m) => !m.hiddenFromContext)
  const grouped = groupUserAnchoredContextItems(eligible)
  const bucketCost = (messages: readonly ContextEstimateRow[]): number | undefined => {
    let total = 0
    for (const message of messages) {
      const cost = tokensFor(message)
      if (cost === undefined) return undefined
      total += cost
    }
    return total
  }
  const preambleTokens = bucketCost(grouped.preamble)
  if (preambleTokens === undefined) return out
  const pairCosts: number[] = []
  for (const pair of grouped.pairs) {
    const cost = bucketCost(pair)
    if (cost === undefined) return out
    pairCosts.push(cost)
  }
  const selection = selectContextPairs({
    pairCount: grouped.pairs.length,
    keepFirstPairs: settings.contextStrategy.keepFirstPairs ?? 0,
    availableTokens: budget - Math.ceil(settings.systemPrompt.length / 4) - preambleTokens,
    pairCost: ({ pairIndex }) => pairCosts[pairIndex] ?? 0,
  })
  const kept = new Set<MessageId>()
  for (const message of grouped.preamble) kept.add(message.id)
  for (let index = 0; index < selection.headPairCount; index += 1) {
    for (const message of grouped.pairs[index] ?? []) kept.add(message.id)
  }
  for (let index = selection.tailStart; index < grouped.pairs.length; index += 1) {
    for (const message of grouped.pairs[index] ?? []) kept.add(message.id)
  }
  for (const m of eligible) if (!kept.has(m.id)) out.add(m.id)
  return out
}
