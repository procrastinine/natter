// Verified against `gemini_docs/` and live probes (Gemini 3.1 confirms
// `thought: true` summary parts AND a final-part `thoughtSignature` can
// coexist in the same response).

import { describe, expect, it } from 'vitest'
import { toGeminiNative as toGeminiNativeWithContract } from '../../src/api/request-transforms'
import { cloneDefaultChatSettings } from '../../src/core/defaults'
import { GOOGLE_PROVIDER_OUTPUT_CONTRACT } from '../../src/core/provider-tool-context'
import type {
  ChatSettings,
  Message,
  ReasoningDetail,
  ReasoningOriginDialect,
  ToolCall,
} from '../../src/core/types'
import {
  geminiReasoningContractForSettings,
  TEST_NATIVE_MODEL_TAIL_PREFILL_PLAN,
} from '../helpers/reasoning-contracts'
import { reasoningEnvelopeFromDetailsForTest } from '../helpers/reasoning-events'

type GeminiOptions = Omit<
  Parameters<typeof toGeminiNativeWithContract>[2],
  'reasoning' | 'providerOutput' | 'prefillPlan'
> & {
  reasoning?: Parameters<typeof toGeminiNativeWithContract>[2]['reasoning']
  providerOutput?: Parameters<typeof toGeminiNativeWithContract>[2]['providerOutput']
  prefillPlan?: Parameters<typeof toGeminiNativeWithContract>[2]['prefillPlan']
}

function toGeminiNative(
  settings: Parameters<typeof toGeminiNativeWithContract>[0],
  path: Parameters<typeof toGeminiNativeWithContract>[1],
  options: GeminiOptions = {},
) {
  return toGeminiNativeWithContract(settings, path, {
    ...options,
    reasoning: options.reasoning ?? geminiReasoningContractForSettings(settings),
    providerOutput: options.providerOutput ?? GOOGLE_PROVIDER_OUTPUT_CONTRACT,
    prefillPlan: options.prefillPlan ?? TEST_NATIVE_MODEL_TAIL_PREFILL_PLAN,
  })
}

function settings(overrides: Partial<ChatSettings> = {}): ChatSettings {
  const s = cloneDefaultChatSettings()
  s.profileId = 'p'
  s.model = 'google/gemini-3.1-flash-lite-preview'
  s.reasoning = {
    mode: 'off',
    exclude: false,
    summary: 'auto',
    include: { encrypted: true, summary: false, text: false },
  }
  return { ...s, ...overrides }
}

function googleTools(
  google: Partial<ChatSettings['tools']['google']>,
): Pick<ChatSettings, 'tools'> {
  const tools = cloneDefaultChatSettings().tools
  return { tools: { ...tools, google: { ...tools.google, ...google } } }
}

function user(id: string, text: string): Message {
  return {
    id,
    chatId: 'c',
    parentId: null,
    siblingIndex: 0,
    turnId: `${id}-t`,
    turnIndex: 0,
    createdAt: 1,
    role: 'user',
    origin: 'user',
    content: [{ type: 'text', text }],
    nodeVersion: 0,
    deleted: false,
  }
}

type AssistantOptions = Partial<Message> & {
  reasoningDetails?: readonly ReasoningDetail[]
  reasoningDialect?: ReasoningOriginDialect
}

function assistant(id: string, text: string, opts: AssistantOptions = {}): Message {
  const { reasoningDetails, reasoningDialect = 'gemini-native', ...messageOptions } = opts
  return {
    id,
    chatId: 'c',
    parentId: null,
    siblingIndex: 0,
    turnId: `${id}-t`,
    turnIndex: 0,
    createdAt: 1,
    role: 'assistant',
    origin: 'generated',
    content: [{ type: 'text', text }],
    nodeVersion: 0,
    deleted: false,
    ...messageOptions,
    ...(reasoningDetails
      ? {
          reasoningEnvelope: reasoningEnvelopeFromDetailsForTest(
            reasoningDetails,
            reasoningDialect,
          ),
        }
      : {}),
  }
}

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`)
  return value
}

describe('toGeminiNative — envelope + URL', () => {
  it('strips provider prefix from the modelId', () => {
    const { modelId, requestedModel } = toGeminiNative(settings(), [user('u1', 'hi')])
    expect(modelId).toBe('gemini-3.1-flash-lite-preview')
    expect(requestedModel).toBe('google/gemini-3.1-flash-lite-preview')
  })

  it('plain user prompt → contents: [{role:"user", parts:[{text}]}]', () => {
    const { wire } = toGeminiNative(settings(), [user('u1', 'hi')])
    expect(wire.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }])
  })

  it('moves first system message into systemInstruction', () => {
    const system: Message = { ...user('s1', 'Be helpful.'), role: 'system' }
    const { wire } = toGeminiNative(settings(), [system, user('u1', 'hi')])
    expect(wire.systemInstruction).toEqual({
      role: 'system',
      parts: [{ text: 'Be helpful.' }],
    })
    // System message NOT in contents[]
    expect(wire.contents).toHaveLength(1)
    expect(wire.contents[0]?.role).toBe('user')
  })

  it('uses settings.systemPrompt when no imported system message', () => {
    const s = settings({ systemPrompt: 'You are a calculator.' })
    const { wire } = toGeminiNative(s, [user('u1', 'hi')])
    expect(wire.systemInstruction?.parts[0]).toEqual({ text: 'You are a calculator.' })
  })

  it('serializes Google hosted tools only when the Gemini provider is active', () => {
    const s = settings({
      ...googleTools({
        enabledServerToolIds: ['google-search', 'url-context', 'code-execution', 'google-maps'],
        config: {
          'google-maps': {
            enableWidget: true,
            location: { latitude: 37.7749, longitude: -122.4194 },
          },
        },
      }),
    })

    expect(toGeminiNative(s, [user('u1', 'hi')]).wire.tools).toBeUndefined()

    const { wire } = toGeminiNative(s, [user('u1', 'hi')], {
      hostedToolsProvider: 'google',
    })
    expect(wire.tools).toEqual([
      { googleSearch: {} },
      { urlContext: {} },
      { codeExecution: {} },
      { googleMaps: { enableWidget: true } },
    ])
    expect(wire.toolConfig).toEqual({
      retrievalConfig: { latLng: { latitude: 37.7749, longitude: -122.4194 } },
    })
  })

  it('omits URL context when the prompt contains private or tunnel URLs', () => {
    const s = settings({
      ...googleTools({
        enabledServerToolIds: ['google-search', 'url-context', 'code-execution'],
      }),
    })

    const { wire } = toGeminiNative(
      s,
      [user('u1', 'Read https://example.com and http://127.0.0.1:5173 for comparison.')],
      { hostedToolsProvider: 'google' },
    )

    expect(wire.tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }])
  })
})

describe('toGeminiNative — thinkingConfig (Gemini 3)', () => {
  it('maps effort → thinkingLevel on Gemini 3.x', () => {
    const cases: Array<
      [NonNullable<ChatSettings['reasoning']['effort']>, 'minimal' | 'low' | 'medium' | 'high']
    > = [
      ['none', 'minimal'],
      ['minimal', 'minimal'],
      ['low', 'low'],
      ['medium', 'medium'],
      ['high', 'high'],
      ['xhigh', 'high'], // clamped
      ['max', 'high'], // clamped
    ]
    for (const [effort, expected] of cases) {
      const { wire } = toGeminiNative(
        settings({
          reasoning: {
            mode: 'enabled',
            effort,
            exclude: false,
            summary: 'off',
            include: { encrypted: true, summary: false, text: false },
          },
        }),
        [user('u1', 'hi')],
      )
      expect(wire.generationConfig?.thinkingConfig?.thinkingLevel).toBe(expected)
    }
  })

  it('uses the current Gemini native level subsets without a budget or deprecated samplers', () => {
    const cases = [
      { model: 'gemini-3.8-flash', effort: 'minimal', expected: 'low' },
      { model: 'gemini-4-carbon', effort: 'xhigh', expected: 'high' },
      { model: 'gemini-4-argon', effort: 'xhigh', expected: 'high' },
      { model: 'gemini-4-neon', effort: 'xhigh', expected: 'xhigh' },
      { model: 'gemini-4-hydrogen', effort: 'xhigh', expected: 'xhigh' },
    ] as const
    for (const { model, effort, expected } of cases) {
      const base = settings()
      const { wire } = toGeminiNative(
        {
          ...base,
          model,
          sampling: { temperature: 0.2, top_p: 0.9, top_k: 40 },
          maxCompletionTokens: 4096,
          reasoning: { ...base.reasoning, mode: 'effort', effort, maxTokens: 1024 },
        },
        [user('u1', 'hi')],
      )
      expect(wire.generationConfig?.thinkingConfig).toMatchObject({ thinkingLevel: expected })
      expect(wire.generationConfig?.thinkingConfig).not.toHaveProperty('thinkingBudget')
      expect(wire.generationConfig).toHaveProperty('maxOutputTokens', 4096)
      for (const key of ['temperature', 'topP', 'topK']) {
        expect(wire.generationConfig).not.toHaveProperty(key)
      }
    }
  })

  it('mode:"off" → thinkingLevel:"minimal" on Gemini 3', () => {
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'off',
          exclude: false,
          summary: 'off',
          include: { encrypted: false, summary: false, text: false },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(wire.generationConfig?.thinkingConfig?.thinkingLevel).toBe('minimal')
  })

  it('detects Gemini 3.x Flash and Pro slugs generically', () => {
    const flash = toGeminiNative(
      settings({
        model: 'google/gemini-3.5-flash',
        reasoning: {
          mode: 'enabled',
          effort: 'medium',
          exclude: false,
          summary: 'off',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(flash.wire.generationConfig?.thinkingConfig?.thinkingLevel).toBe('medium')

    const pro = toGeminiNative(
      settings({
        model: 'google/gemini-3.5-pro-preview',
        reasoning: {
          mode: 'enabled',
          effort: 'minimal',
          exclude: false,
          summary: 'off',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(pro.wire.generationConfig?.thinkingConfig?.thinkingLevel).toBe('low')
  })

  it("settings.reasoning.summary !== 'off' → includeThoughts:true", () => {
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'enabled',
          effort: 'medium',
          exclude: false,
          summary: 'detailed',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(wire.generationConfig?.thinkingConfig?.includeThoughts).toBe(true)
  })

  it("summary:'off' → no includeThoughts", () => {
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'enabled',
          effort: 'low',
          exclude: false,
          summary: 'off',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(wire.generationConfig?.thinkingConfig?.includeThoughts).toBeUndefined()
  })

  it('suppresses includeThoughts when output is excluded and reports the request choice', () => {
    const result = toGeminiNative(
      settings({
        reasoning: {
          mode: 'enabled',
          effort: 'medium',
          exclude: true,
          summary: 'detailed',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(result.wire.generationConfig?.thinkingConfig?.includeThoughts).toBeUndefined()
    expect(result.reasoningVisibilityEvidence).toEqual({
      kind: 'gemini',
      thoughts: 'omitted',
      omittedReason: 'request-display',
    })
  })
})

describe('toGeminiNative — thinkingConfig (Gemini 2.5)', () => {
  function g25(): ChatSettings {
    return { ...settings(), model: 'google/gemini-2.5-flash' }
  }

  it('lets an emitted zero budget override includeThoughts in visibility evidence', () => {
    const s = g25()
    const result = toGeminiNative(
      {
        ...s,
        reasoning: {
          ...s.reasoning,
          mode: 'off',
          summary: 'detailed',
        },
      },
      [user('u1', 'hi')],
    )
    expect(result.wire.generationConfig?.thinkingConfig).toMatchObject({
      thinkingBudget: 0,
      includeThoughts: true,
    })
    expect(result.reasoningVisibilityEvidence).toEqual({
      kind: 'gemini',
      thoughts: 'omitted',
      omittedReason: 'disabled',
    })
  })

  it('maps effort → thinkingBudget (integer)', () => {
    // Per Google's Vertex thinking docs: gemini-2.5-flash supports budgets
    // 0..24576. `xhigh` uses the model's max (24576) rather than the old
    // conservative 8192 cap. `none` = 0 is valid only on flash (not
    // pro/flash-lite).
    const cases: Array<[NonNullable<ChatSettings['reasoning']['effort']>, number]> = [
      ['minimal', 128],
      ['low', 512],
      ['medium', 2048],
      ['high', 8192],
      ['xhigh', 24576],
      ['max', 24576],
      ['none', 0],
    ]
    for (const [effort, expected] of cases) {
      const { wire } = toGeminiNative(
        {
          ...g25(),
          reasoning: {
            mode: 'enabled',
            effort,
            exclude: false,
            summary: 'off',
            include: { encrypted: true, summary: false, text: false },
          },
        },
        [user('u1', 'hi')],
      )
      expect(wire.generationConfig?.thinkingConfig?.thinkingBudget).toBe(expected)
      expect(wire.generationConfig?.thinkingConfig?.thinkingLevel).toBeUndefined()
    }
  })

  it('explicit maxTokens overrides effort-derived budget', () => {
    const { wire } = toGeminiNative(
      {
        ...g25(),
        reasoning: {
          mode: 'default', // not enabled — skip effort mapping path
          exclude: false,
          summary: 'off',
          maxTokens: 1024,
          include: { encrypted: true, summary: false, text: false },
        },
      },
      [user('u1', 'hi')],
    )
    expect(wire.generationConfig?.thinkingConfig?.thinkingBudget).toBe(1024)
  })
})

describe('toGeminiNative — reasoning echo (thoughtSignature on LAST part)', () => {
  it('attaches thoughtSignature to the last assistant part when include.encrypted', () => {
    const details: ReasoningDetail[] = [
      { type: 'reasoning.encrypted', id: 'r_e', data: 'SIG_BLOB', format: 'google-gemini-v1' },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'The answer is 42.', { reasoningDetails: details }),
      user('u2', 'follow'),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'off',
          exclude: false,
          summary: 'off',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      path,
    )
    // contents[0] = user, contents[1] = model, contents[2] = user follow-up
    expect(wire.contents).toHaveLength(3)
    const modelTurn = required(wire.contents[1], 'model turn')
    expect(modelTurn.role).toBe('model')
    const lastPart = required(modelTurn.parts[modelTurn.parts.length - 1], 'last model part') as {
      text?: string
      thoughtSignature?: string
    }
    expect(lastPart.thoughtSignature).toBe('SIG_BLOB')
    expect(lastPart.text).toBe('The answer is 42.')
  })

  it('preserves a signature-only assistant turn with an empty provider anchor', () => {
    const details: ReasoningDetail[] = [
      {
        type: 'reasoning.encrypted',
        id: 'r_e',
        data: 'SIGNATURE_WITHOUT_VISIBLE_OUTPUT',
        format: 'google-gemini-v1',
      },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', '', { reasoningDetails: details }),
      user('u2', 'follow'),
    ]

    const { wire } = toGeminiNative(settings(), path)

    expect(wire.contents).toHaveLength(3)
    expect(wire.contents[1]).toEqual({
      role: 'model',
      parts: [{ text: '', thoughtSignature: 'SIGNATURE_WITHOUT_VISIBLE_OUTPUT' }],
    })
  })

  it('ignores tool-prefixed encrypted rows when selecting thoughtSignature', () => {
    const details: ReasoningDetail[] = [
      {
        type: 'reasoning.encrypted',
        id: 'tool_call-1',
        data: 'TOOL_SIGNATURE',
        format: 'google-gemini-v1',
      },
      {
        type: 'reasoning.encrypted',
        id: 'gemini-reasoning',
        data: 'GEMINI_SIGNATURE',
        format: 'google-gemini-v1',
      },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', { reasoningDetails: details }),
      user('u2', 'follow'),
    ]

    const { wire } = toGeminiNative(settings(), path)

    const modelTurn = required(wire.contents[1], 'model turn')
    const lastPart = required(modelTurn.parts[modelTurn.parts.length - 1], 'last model part') as {
      thoughtSignature?: string
    }
    expect(lastPart.thoughtSignature).toBe('GEMINI_SIGNATURE')
    expect(path[1]?.reasoningEnvelope).toEqual(
      reasoningEnvelopeFromDetailsForTest(details, 'gemini-native'),
    )
  })

  it('drops signature when include.encrypted is false', () => {
    const details: ReasoningDetail[] = [
      { type: 'reasoning.encrypted', id: 'r_e', data: 'SIG_BLOB', format: 'google-gemini-v1' },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', { reasoningDetails: details }),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'off',
          exclude: false,
          summary: 'off',
          include: { encrypted: false, summary: false, text: false },
        },
      }),
      path,
    )
    const modelTurn = required(wire.contents[1], 'model turn')
    const lastPart = required(modelTurn.parts[modelTurn.parts.length - 1], 'last model part') as {
      thoughtSignature?: string
    }
    expect(lastPart.thoughtSignature).toBeUndefined()
  })

  it('drops signature when format mismatch', () => {
    const details: ReasoningDetail[] = [
      { type: 'reasoning.encrypted', id: 'r_e', data: 'SIG_BLOB', format: 'openai-responses-v1' },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', { reasoningDetails: details }),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'off',
          exclude: false,
          summary: 'off',
          include: { encrypted: true, summary: false, text: false },
        },
      }),
      path,
    )
    const modelTurn = required(wire.contents[1], 'model turn')
    const lastPart = required(modelTurn.parts[modelTurn.parts.length - 1], 'last model part') as {
      thoughtSignature?: string
    }
    // Format mismatch → preservation format is google-gemini-v1 (from quirks),
    // but the stored detail is openai-responses-v1 → skip the attach.
    expect(lastPart.thoughtSignature).toBeUndefined()
  })

  it('emits thought:true summary parts when include.summary is on', () => {
    const details: ReasoningDetail[] = [
      {
        type: 'reasoning.summary',
        id: 'r_s',
        format: 'google-gemini-v1',
        summary: 'I was thinking about X.',
      },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', {
        reasoningDetails: details,
        reasoningDialect: 'openrouter-chat',
      }),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'enabled',
          effort: 'low',
          exclude: false,
          summary: 'auto',
          include: { encrypted: false, summary: true, text: false },
        },
      }),
      path,
    )
    const modelTurn = required(wire.contents[1], 'model turn')
    expect(modelTurn.parts).toEqual([
      { text: 'I was thinking about X.', thought: true },
      { text: 'answer' },
    ])
  })

  it('emits thought:true text parts for OpenRouter-repackaged Gemini summary (reasoning.text) when include.text', () => {
    const details: ReasoningDetail[] = [
      {
        type: 'reasoning.text',
        id: 'r_t',
        format: 'google-gemini-v1',
        text: 'Summary of thinking',
      },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', {
        reasoningDetails: details,
        reasoningDialect: 'openrouter-chat',
      }),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'off',
          exclude: false,
          summary: 'off',
          include: { encrypted: false, summary: false, text: true },
        },
      }),
      path,
    )
    const modelTurn = required(wire.contents[1], 'model turn')
    expect(modelTurn.parts[0]).toEqual({ text: 'Summary of thinking', thought: true })
  })

  it('coalesces multiple reasoning.summary entries into ONE thought part', () => {
    // Regression: Gemini's stream emits one reasoning.summary per
    // `summary_index`. The earlier transform pushed N parts, producing a
    // noisy multi-block echo on the next turn. Single-part is the expected
    // shape — matches Gemini's own typical "one thought, then answer".
    const details: ReasoningDetail[] = [
      {
        type: 'reasoning.summary',
        id: 'r_s_0',
        format: 'google-gemini-v1',
        summary: 'Step one.',
        index: 0,
      },
      {
        type: 'reasoning.summary',
        id: 'r_s_1',
        format: 'google-gemini-v1',
        summary: 'Step two.',
        index: 1,
      },
      {
        type: 'reasoning.summary',
        id: 'r_s_2',
        format: 'google-gemini-v1',
        summary: 'Step three.',
        index: 2,
      },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', { reasoningDetails: details }),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'enabled',
          effort: 'low',
          exclude: false,
          summary: 'auto',
          include: { encrypted: false, summary: true, text: false },
        },
      }),
      path,
    )
    const modelTurn = required(wire.contents[1], 'model turn')
    const thoughtParts = modelTurn.parts.filter(
      (p): p is { text: string; thought: true } =>
        'text' in p && (p as { thought?: boolean }).thought === true,
    )
    expect(thoughtParts).toHaveLength(1)
    expect(thoughtParts[0]?.text).toBe('Step one.\n\nStep two.\n\nStep three.')
    expect(modelTurn.parts).toEqual([
      { text: 'Step one.\n\nStep two.\n\nStep three.', thought: true },
      { text: 'answer' },
    ])
  })

  it('coalesces summary + plaintext text into ONE thought part when both include flags on', () => {
    const details: ReasoningDetail[] = [
      {
        type: 'reasoning.summary',
        id: 'r_s',
        format: 'google-gemini-v1',
        summary: 'Brief summary.',
      },
      {
        type: 'reasoning.text',
        id: 'r_t',
        format: 'google-gemini-v1',
        text: 'Full chain of thought.',
      },
    ]
    const path: Message[] = [
      user('u1', 'q'),
      assistant('a1', 'answer', { reasoningDetails: details }),
    ]
    const { wire } = toGeminiNative(
      settings({
        reasoning: {
          mode: 'enabled',
          effort: 'low',
          exclude: false,
          summary: 'auto',
          include: { encrypted: false, summary: true, text: true },
        },
      }),
      path,
    )
    const modelTurn = required(wire.contents[1], 'model turn')
    const thoughtParts = modelTurn.parts.filter(
      (p): p is { text: string; thought: true } =>
        'text' in p && (p as { thought?: boolean }).thought === true,
    )
    expect(thoughtParts).toHaveLength(1)
    expect(thoughtParts[0]?.text).toBe('Brief summary.\n\nFull chain of thought.')
  })
})

describe('toGeminiNative — tool calls + tool results', () => {
  it('keeps Gemini code-execution provider output parts native', () => {
    const path: Message[] = [
      user('u1', 'compute'),
      assistant('a1', '55', {
        providerOutputItems: [
          {
            dialect: 'google-gemini',
            type: 'google:code_execution',
            outputIndex: 0,
            item: { executableCode: { language: 'PYTHON', code: 'print(55)', id: 'code_1' } },
          },
          {
            dialect: 'google-gemini',
            type: 'google:code_execution',
            outputIndex: 0,
            item: { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '55\n', id: 'code_1' } },
          },
        ],
      }),
    ]
    const { wire } = toGeminiNative(settings(), path)
    const modelTurn = wire.contents.find((content) => content.role === 'model')
    expect(modelTurn?.parts.some((part) => 'executableCode' in part)).toBe(true)
    expect(modelTurn?.parts.some((part) => 'codeExecutionResult' in part)).toBe(true)
  })

  it('keeps edited Gemini provider output native and strips thoughtSignature', () => {
    const path: Message[] = [
      user('u1', 'compute'),
      assistant('a1', '55', {
        providerOutputItems: [
          {
            dialect: 'google-gemini',
            type: 'google:code_execution',
            edited: true,
            item: {
              executableCode: { language: 'PYTHON', code: 'print(55)' },
              thoughtSignature: 'SIG',
            },
          },
        ],
      }),
    ]
    const { wire } = toGeminiNative(settings(), path)
    const modelTurn = wire.contents.find((content) => content.role === 'model')
    const codePart = modelTurn?.parts.find((part) => 'executableCode' in part) as
      | { thoughtSignature?: string }
      | undefined
    expect(codePart).toBeDefined()
    expect(codePart?.thoughtSignature).toBeUndefined()
    const text = modelTurn?.parts.find((part): part is { text: string } => 'text' in part)
    expect(text?.text).toBe('55')
  })

  it('renders unsupported provider output as Gemini text context', () => {
    const path: Message[] = [
      user('u1', 'compute'),
      assistant('a1', '55', {
        providerOutputItems: [
          {
            dialect: 'openai-responses',
            type: 'code_interpreter_call',
            item: {
              id: 'ci_1',
              type: 'code_interpreter_call',
              code: 'sum(i*i for i in range(6))',
              outputs: [{ type: 'logs', logs: '55' }],
            },
          },
        ],
      }),
    ]
    const { wire } = toGeminiNative(settings(), path)
    const modelTurn = wire.contents.find((content) => content.role === 'model')
    const text = modelTurn?.parts
      .filter((part): part is { text: string } => 'text' in part && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
    expect(text).toContain('<tool_call>')
    expect(text).toContain('55')
  })

  it('assistant toolCalls → functionCall parts with parsed args and missing-signature sentinel', () => {
    const toolCalls: ToolCall[] = [
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'search', arguments: '{"q":"consecutive"}' },
      },
    ]
    const path: Message[] = [user('u1', 'search'), assistant('a1', '', { toolCalls })]
    const { wire } = toGeminiNative(settings(), path)
    const model = required(wire.contents[1], 'model turn')
    expect(model.parts).toEqual([
      {
        functionCall: { name: 'search', args: { q: 'consecutive' }, id: 'call_1' },
        thoughtSignature: 'skip_thought_signature_validator',
      },
    ])
  })

  it('tool message → {role:"user", parts:[{functionResponse}]}', () => {
    const toolCalls: ToolCall[] = [
      { id: 'call_9', type: 'function', function: { name: 'calc', arguments: '{}' } },
    ]
    const toolMsg: Message = {
      id: 't1',
      chatId: 'c',
      parentId: null,
      siblingIndex: 0,
      turnId: 't1-t',
      turnIndex: 0,
      createdAt: 1,
      role: 'tool',
      origin: 'generated',
      content: [{ type: 'text', text: '{"result":42}' }],
      toolCalls,
      nodeVersion: 0,
      deleted: false,
    }
    const { wire } = toGeminiNative(settings(), [user('u1', 'q'), toolMsg])
    expect(wire.contents[1]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'calc',
            response: { result: 42 },
            id: 'call_9',
          },
        },
      ],
    })
  })
})

describe('toGeminiNative — response format', () => {
  it('json_object → responseMimeType: application/json', () => {
    const { wire } = toGeminiNative(settings({ responseFormat: { type: 'json_object' } }), [
      user('u1', 'hi'),
    ])
    expect(wire.generationConfig?.responseMimeType).toBe('application/json')
  })

  it('json_schema → responseJsonSchema', () => {
    const schema = { type: 'object', properties: { x: { type: 'number' } } }
    const { wire } = toGeminiNative(
      settings({
        responseFormat: {
          type: 'json_schema',
          jsonSchema: { name: 'x', schema },
        },
      }),
      [user('u1', 'hi')],
    )
    expect(wire.generationConfig?.responseJsonSchema).toEqual(schema)
  })
})

describe('toGeminiNative — sampling + stops + cachedContent', () => {
  it('temperature/topP/topK map camelCase', () => {
    const { wire } = toGeminiNative(
      settings({ sampling: { temperature: 0.5, top_p: 0.9, top_k: 50 } }),
      [user('u1', 'hi')],
    )
    expect(wire.generationConfig?.temperature).toBe(0.5)
    expect(wire.generationConfig?.topP).toBe(0.9)
    expect(wire.generationConfig?.topK).toBe(50)
  })

  it('stop[] → stopSequences', () => {
    const { wire } = toGeminiNative(settings({ stop: ['STOP1', 'STOP2'] }), [user('u1', 'hi')])
    expect(wire.generationConfig?.stopSequences).toEqual(['STOP1', 'STOP2'])
  })

  it('gemini.cachedContentName → wire.cachedContent', () => {
    const { wire } = toGeminiNative(
      settings({ gemini: { cachedContentName: 'cachedContents/abc123' } }),
      [user('u1', 'hi')],
    )
    expect(wire.cachedContent).toBe('cachedContents/abc123')
  })

  it('maxCompletionTokens = -1 does NOT write maxOutputTokens (unlimited sentinel)', () => {
    const { wire } = toGeminiNative(settings({ maxCompletionTokens: -1 }), [user('u1', 'hi')])
    expect(wire.generationConfig?.maxOutputTokens).toBeUndefined()
  })

  it('maxCompletionTokens = 0 writes maxOutputTokens = 0', () => {
    // 0 is semantically meaningful (no output) and should pass through.
    const { wire } = toGeminiNative(settings({ maxCompletionTokens: 0 }), [user('u1', 'hi')])
    expect(wire.generationConfig?.maxOutputTokens).toBe(0)
  })

  it('maxCompletionTokens = 1024 writes maxOutputTokens = 1024', () => {
    const { wire } = toGeminiNative(settings({ maxCompletionTokens: 1024 }), [user('u1', 'hi')])
    expect(wire.generationConfig?.maxOutputTokens).toBe(1024)
  })

  it('maxCompletionTokens = undefined does NOT write maxOutputTokens', () => {
    const { wire } = toGeminiNative(settings(), [user('u1', 'hi')])
    expect(wire.generationConfig?.maxOutputTokens).toBeUndefined()
  })
})
