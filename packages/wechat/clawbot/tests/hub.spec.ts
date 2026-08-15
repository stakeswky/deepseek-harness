import { setImmediate as macrotask } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { Agent, AgentCancelCause, AgentHandle, AgentRegistry, CreateAgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ConversationHub, extractText, summarize } from '../src/hub.ts'
import type { HubDeps } from '../src/hub.ts'
import { IlinkError } from '../src/ilink.ts'
import type { IlinkClient } from '../src/ilink.ts'
import type { IlinkIncomingMessage, IlinkItem } from '../src/types.ts'

/** One reply script consumed by a fake followup; an absent `text` yields a turn with no assistant message. */
interface FakeReply {
  text?: string
  errored?: boolean
}

/** Build one session-log event with the envelope fields summarize reads. */
function logEvent<T extends 'turn/start' | 'assistant/message' | 'turn/end'>(
  type: T,
  seq: number,
  data: SessionEvent<T>['data'],
): SessionEvent<T> {
  return { type, seq, time: 0, data } as SessionEvent<T>
}

/** Build one `assistant/message` payload carrying a single text block. */
function assistantData(turn: number, text: string): SessionEvent<'assistant/message'>['data'] {
  return {
    turn,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'fake', model: 'fake' },
    }),
  }
}

/**
 * Structural fake for the narrow Agent slice the hub drives (typed
 * same-process boundary: only the consumed members exist).
 */
class FakeAgent {
  /** Ordered text of every followup message received. */
  readonly followups: string[] = []
  /** Source of every followup message received. */
  readonly sources: MessageSource[] = []
  /** Every cancel cause received. */
  readonly cancels: AgentCancelCause[] = []
  /** Per-call whenIdle gates by call index; missing entries resolve immediately. */
  readonly idleGates = new Map<number, Promise<void>>()
  /** Reply scripts consumed per followup; the default echoes the prompt. */
  readonly replies: FakeReply[] = []
  idleCalls = 0
  readonly session: { readonly seq: number; readonly events: readonly SessionEvent[] }
  private readonly events: SessionEvent[] = []
  private turn = 0

  constructor(readonly id: SessionId) {
    const events = this.events
    this.session = {
      get seq(): number { return events.length },
      get events(): readonly SessionEvent[] { return events },
    }
  }

  whenIdle(): Promise<void> {
    const gate = this.idleGates.get(this.idleCalls)
    this.idleCalls += 1
    return gate ?? Promise.resolve()
  }

  followup(message: UserMessage): void {
    const text = message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
    this.followups.push(text)
    this.sources.push(message.source)
    const reply = this.replies.shift() ?? { text: `echo: ${text}` }
    this.turn += 1
    this.events.push(logEvent('turn/start', this.events.length, { turn: this.turn }))
    if (reply.text !== undefined) {
      this.events.push(logEvent('assistant/message', this.events.length, assistantData(this.turn, reply.text)))
    }
    this.events.push(logEvent('turn/end', this.events.length, {
      turn: this.turn,
      reason: reply.errored === true
        ? { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } }
        : { kind: 'completed' },
    }))
  }

  cancel(cause: AgentCancelCause): void {
    this.cancels.push(cause)
  }
}

/** Widen the structural fake at the typed same-process boundary. */
function asAgent(fake: FakeAgent): Agent {
  return fake as unknown as Agent
}

/** Structural fake for the create/get slice of the agent registry. */
class FakeRegistry {
  /** Options of every create call, in order. */
  readonly created: CreateAgentOptions[] = []
  /** Live agents by id, mutable to simulate loop reloads. */
  readonly live = new Map<SessionId, Agent>()
  /** Ids whose handles were disposed, in order. */
  readonly disposed: SessionId[] = []
  /** Every fake constructed by {@link admit}, in creation order. */
  readonly fakes: FakeAgent[] = []
  /** Replaces the default create behavior for failure or timing scripts. */
  createImpl: ((options: CreateAgentOptions) => Promise<AgentHandle>) | undefined = undefined

  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    this.created.push(options)
    if (this.createImpl !== undefined) return this.createImpl(options)
    return this.admit(options.sessionId)
  }

  /** Construct, register, and hand out one fake agent. */
  admit(id: SessionId): AgentHandle {
    const fake = new FakeAgent(id)
    this.fakes.push(fake)
    const agent = asAgent(fake)
    this.live.set(id, agent)
    return {
      agent,
      dispose: () => {
        this.disposed.push(id)
        this.live.delete(id)
        return Promise.resolve()
      },
    }
  }

  get(id: SessionId): Agent | undefined {
    return this.live.get(id)
  }
}

/** One hub under test plus its observable fakes. */
interface HubHarness {
  hub: ConversationHub
  registry: FakeRegistry
  sendText: Mock<(toUserId: string, contextToken: string, text: string) => Promise<void>>
  writes: string[]
}

function makeHub(): HubHarness {
  const registry = new FakeRegistry()
  const writes: string[] = []
  const sendText = vi.fn((_toUserId: string, _contextToken: string, _text: string) => Promise.resolve())
  const deps: HubDeps = {
    agents: registry as unknown as AgentRegistry,
    defaultModel: { currentSelection: (): ModelSelection => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    io: { stderr: { write: (chunk: string) => { writes.push(chunk); return true } } },
    client: { sendText } as unknown as IlinkClient,
    cwd: '/tmp/wechat-cwd',
  }
  return { hub: new ConversationHub(deps), registry, sendText, writes }
}

/** Build one text-bearing item_list. */
function textItems(text: string): IlinkItem[] {
  return [{ type: 1, text_item: { text } }]
}

/** Build one wire-valid inbound message; overrides replace individual fields. */
function inbound(overrides: Partial<IlinkIncomingMessage> = {}): IlinkIncomingMessage {
  return {
    from_user_id: 'user-1',
    context_token: 'token-1',
    item_list: textItems('hello'),
    ...overrides,
  }
}

/** Drain the pending microtask cascades (the hub schedules no timers). */
async function settle(): Promise<void> {
  await macrotask()
  await macrotask()
}

describe('extractText', () => {
  it('joins non-empty type-1 text items with newlines and ignores the rest', () => {
    expect(extractText({
      item_list: [
        { type: 1, text_item: { text: 'first' } },
        { type: 2, text_item: { text: 'sticker' } },
        { type: 1, text_item: { text: '' } },
        { type: 1, text_item: {} },
        { type: 1 },
        { type: 1, text_item: { text: 'second' } },
      ],
    })).toBe('first\nsecond')
  })

  it('returns the empty string when no text item survives', () => {
    expect(extractText({ item_list: [{ type: 2 }, { type: 3, text_item: { text: 'x' } }] })).toBe('')
    expect(extractText({})).toBe('')
  })
})

describe('summarize', () => {
  it('reports the last non-empty assistant text inside the observed interval', () => {
    const events: SessionEvent[] = [
      logEvent('turn/start', 0, { turn: 1 }),
      logEvent('assistant/message', 1, assistantData(1, 'stale')),
      // Inside the interval but before its turn/start: skipped.
      logEvent('assistant/message', 2, assistantData(1, 'pre-turn')),
      logEvent('turn/start', 3, { turn: 2 }),
      logEvent('assistant/message', 4, assistantData(2, 'one')),
      // Non-text content joins to '' and must not clear the aggregate.
      logEvent('assistant/message', 5, {
        turn: 2,
        step: 2,
        message: createAssistantMessage({
          content: [{ type: 'reasoning', text: 'thinking' }],
          source: { provider: 'fake', model: 'fake' },
        }),
      }),
      logEvent('turn/end', 6, { turn: 2, reason: { kind: 'completed' } }),
    ]
    expect(summarize(events, 2)).toEqual({ text: 'one', errored: false })
  })

  it('flags an errored final turn and clears the flag when a later turn completes', () => {
    const errored: SessionEvent[] = [
      logEvent('turn/start', 0, { turn: 1 }),
      logEvent('assistant/message', 1, assistantData(1, 'partial')),
      logEvent('turn/end', 2, { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }),
    ]
    expect(summarize(errored, 0)).toEqual({ text: 'partial', errored: true })
    const recovered: SessionEvent[] = [
      ...errored,
      logEvent('turn/start', 3, { turn: 2 }),
      logEvent('assistant/message', 4, assistantData(2, 'ok')),
      logEvent('turn/end', 5, { turn: 2, reason: { kind: 'completed' } }),
    ]
    expect(summarize(recovered, 0)).toEqual({ text: 'ok', errored: false })
  })
})

describe('ConversationHub', () => {
  it('creates one agent for the first message and routes the reply back', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    hub.enqueue(inbound())
    await settle()

    expect(registry.created).toHaveLength(1)
    const options = registry.created[0]!
    expect(options.sessionId.startsWith('session-wechat-')).toBe(true)
    expect(options.meta?.cwd).toBe('/tmp/wechat-cwd')
    expect(options.agentOptions).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(typeof options.setup).toBe('function')

    const fake = registry.fakes[0]!
    expect(fake.followups).toEqual(['hello'])
    expect(fake.sources).toEqual([{ kind: 'user' }])
    expect(fake.idleCalls).toBe(2)
    expect(sendText).toHaveBeenCalledTimes(1)
    expect(sendText).toHaveBeenCalledWith('user-1', 'token-1', 'echo: hello')
    expect(writes).toEqual([])
  })

  it('reuses the same agent for a later message from the same user', async () => {
    const { hub, registry, sendText } = makeHub()
    hub.enqueue(inbound())
    await settle()
    hub.enqueue(inbound({ context_token: 'token-2', item_list: textItems('again') }))
    await settle()

    expect(registry.created).toHaveLength(1)
    expect(registry.fakes[0]!.followups).toEqual(['hello', 'again'])
    expect(sendText).toHaveBeenCalledTimes(2)
    expect(sendText).toHaveBeenLastCalledWith('user-1', 'token-2', 'echo: again')
  })

  it('serializes one user\'s messages FIFO', async () => {
    const { hub, registry, sendText } = makeHub()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      // Hold the first message's post-followup idle wait open.
      registry.fakes[0]!.idleGates.set(1, gate.promise)
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound({ item_list: textItems('first') }))
    hub.enqueue(inbound({ context_token: 'token-2', item_list: textItems('second') }))
    await settle()

    const fake = registry.fakes[0]!
    expect(registry.created).toHaveLength(1)
    expect(fake.followups).toEqual(['first'])
    expect(fake.idleCalls).toBe(2)
    expect(sendText).not.toHaveBeenCalled()

    gate.resolve()
    await settle()
    expect(fake.followups).toEqual(['first', 'second'])
    expect(sendText).toHaveBeenNthCalledWith(1, 'user-1', 'token-1', 'echo: first')
    expect(sendText).toHaveBeenNthCalledWith(2, 'user-1', 'token-2', 'echo: second')
  })

  it('runs different users\' conversations independently', async () => {
    const { hub, registry, sendText } = makeHub()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      // Only the first user's post-followup idle wait is held open.
      if (registry.fakes.length === 1) registry.fakes[0]!.idleGates.set(1, gate.promise)
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound({ from_user_id: 'user-a' }))
    hub.enqueue(inbound({ from_user_id: 'user-b', context_token: 'token-b', item_list: textItems('for b') }))
    await settle()

    expect(sendText).toHaveBeenCalledTimes(1)
    expect(sendText).toHaveBeenCalledWith('user-b', 'token-b', 'echo: for b')

    gate.resolve()
    await settle()
    expect(sendText).toHaveBeenCalledTimes(2)
    expect(sendText).toHaveBeenLastCalledWith('user-a', 'token-1', 'echo: hello')
  })

  it('drops the conversation when creation fails and retries on the next message', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    registry.createImpl = () => Promise.reject(new Error('offline'))
    hub.enqueue(inbound())
    await settle()

    expect(writes).toEqual(['wechat-clawbot: conversation setup failed: offline\n'])
    expect(sendText).not.toHaveBeenCalled()

    registry.createImpl = undefined
    hub.enqueue(inbound({ item_list: textItems('retry') }))
    await settle()
    expect(registry.created).toHaveLength(2)
    expect(sendText).toHaveBeenCalledWith('user-1', 'token-1', 'echo: retry')
  })

  it('drops the message when the live registry no longer holds the agent', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    hub.enqueue(inbound())
    await settle()
    const fake = registry.fakes[0]!
    // Simulate an agent-loop reload: same id, different live instance.
    registry.live.set(fake.id, asAgent(new FakeAgent(fake.id)))

    hub.enqueue(inbound({ item_list: textItems('after reload') }))
    await settle()
    expect(fake.followups).toEqual(['hello'])
    // The guard sits after the idle wait: the second reply still waited once.
    expect(fake.idleCalls).toBe(3)
    expect(writes).toEqual(['wechat-clawbot: agent was disposed; dropping message\n'])
    expect(sendText).toHaveBeenCalledTimes(1)

    // The record is gone, so the next message starts a fresh conversation.
    hub.enqueue(inbound({ item_list: textItems('fresh') }))
    await settle()
    expect(registry.created).toHaveLength(2)
    expect(sendText).toHaveBeenLastCalledWith('user-1', 'token-1', 'echo: fresh')
  })

  it('drops the reply when the registry swaps the agent during the turn', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      // Hold the post-followup idle wait open so the swap lands mid-turn.
      registry.fakes[0]!.idleGates.set(1, gate.promise)
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound())
    await settle()
    const fake = registry.fakes[0]!
    expect(fake.followups).toEqual(['hello'])

    // The turn is in flight; a separately reloaded agent-loop replaces the instance.
    registry.live.set(fake.id, asAgent(new FakeAgent(fake.id)))
    gate.resolve()
    await settle()

    expect(sendText).not.toHaveBeenCalled()
    expect(writes).toEqual(['wechat-clawbot: agent was disposed during the turn; dropping reply\n'])

    // The record is gone, so the next message starts a fresh conversation.
    hub.enqueue(inbound({ item_list: textItems('fresh') }))
    await settle()
    expect(registry.created).toHaveLength(2)
  })

  it('warns for each chained message after the guard drops the conversation', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    hub.enqueue(inbound())
    await settle()
    const fake = registry.fakes[0]!
    registry.live.set(fake.id, asAgent(new FakeAgent(fake.id)))

    hub.enqueue(inbound({ item_list: textItems('second') }))
    hub.enqueue(inbound({ item_list: textItems('third') }))
    await settle()

    expect(fake.followups).toEqual(['hello'])
    expect(writes).toEqual([
      'wechat-clawbot: agent was disposed; dropping message\n',
      'wechat-clawbot: conversation was dropped; dropping message\n',
    ])
    expect(sendText).toHaveBeenCalledTimes(1)
  })

  it('sends nothing when the turn produced no assistant text', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      registry.fakes[0]!.replies.push({})
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound())
    await settle()

    expect(registry.fakes[0]!.followups).toEqual(['hello'])
    expect(sendText).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('warns on an errored turn and still delivers surviving text', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      registry.fakes[0]!.replies.push({ text: 'partial', errored: true })
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound())
    await settle()

    expect(writes).toEqual(['wechat-clawbot: turn ended with an error\n'])
    expect(sendText).toHaveBeenCalledWith('user-1', 'token-1', 'partial')
  })

  it('keeps the conversation when sendmessage fails on the first reply', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    sendText.mockRejectedValueOnce(new IlinkError('iLink HTTP 500 on /ilink/bot/sendmessage', 'ILINK_HTTP'))
    hub.enqueue(inbound())
    await settle()

    expect(writes).toEqual(['wechat-clawbot: sendmessage failed; reply dropped: iLink HTTP 500 on /ilink/bot/sendmessage\n'])

    hub.enqueue(inbound({ item_list: textItems('later') }))
    await settle()
    expect(registry.created).toHaveLength(1)
    expect(sendText).toHaveBeenLastCalledWith('user-1', 'token-1', 'echo: later')
  })

  it('keeps the queue running when sendmessage fails on a later reply', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    hub.enqueue(inbound())
    await settle()

    sendText.mockRejectedValueOnce(new IlinkError('iLink request failed: fetch failed', 'ILINK_HTTP'))
    hub.enqueue(inbound({ item_list: textItems('second') }))
    await settle()
    expect(writes).toEqual(['wechat-clawbot: sendmessage failed; reply dropped: iLink request failed: fetch failed\n'])

    hub.enqueue(inbound({ item_list: textItems('third') }))
    await settle()
    expect(registry.created).toHaveLength(1)
    expect(sendText).toHaveBeenLastCalledWith('user-1', 'token-1', 'echo: third')
  })

  it('renders a non-Error sendmessage rejection with its string form', async () => {
    const { hub, sendText, writes } = makeHub()
    sendText.mockRejectedValueOnce('socket hang up')
    hub.enqueue(inbound())
    await settle()

    expect(writes).toEqual(['wechat-clawbot: sendmessage failed; reply dropped: socket hang up\n'])
  })

  it('silently drops wire-invalid messages without creating agents', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    const { from_user_id: _droppedId, ...noUserId } = inbound()
    const { context_token: _droppedToken, ...noToken } = inbound()
    const invalid: IlinkIncomingMessage[] = [
      noUserId,
      noToken,
      inbound({ from_user_id: '', ilink_user_id: '' }),
      inbound({ from_user_id: 42 as unknown as string }),
      inbound({ context_token: '' }),
      inbound({ context_token: 7 as unknown as string }),
      inbound({ item_list: [{ type: 2, text_item: { text: 'nope' } }] }),
      inbound({ item_list: [] }),
      { from_user_id: 'user-1', context_token: 'token-1' },
    ]
    for (const message of invalid) hub.enqueue(message)
    await settle()

    expect(registry.created).toHaveLength(0)
    expect(sendText).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('falls back to ilink_user_id when from_user_id is absent', async () => {
    const { hub, sendText } = makeHub()
    hub.enqueue({ ilink_user_id: 'ilink-9', context_token: 'token-9', item_list: textItems('via ilink id') })
    await settle()

    expect(sendText).toHaveBeenCalledWith('ilink-9', 'token-9', 'echo: via ilink id')
  })

  it('warns and continues when a reply chain fails unexpectedly', async () => {
    const { hub, registry, sendText, writes } = makeHub()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      registry.fakes[0]!.idleGates.set(0, Promise.reject(new Error('idle failed')))
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound())
    await settle()
    expect(writes).toEqual(['wechat-clawbot: reply failed: idle failed\n'])

    hub.enqueue(inbound({ item_list: textItems('recovered') }))
    await settle()
    expect(sendText).toHaveBeenCalledWith('user-1', 'token-1', 'echo: recovered')
  })
})

describe('ConversationHub.disposeAll', () => {
  it('cancels live agents with the disposed cause, disposes handles, and is idempotent', async () => {
    const { hub, registry } = makeHub()
    hub.enqueue(inbound({ from_user_id: 'user-a' }))
    hub.enqueue(inbound({ from_user_id: 'user-b', context_token: 'token-b' }))
    await settle()

    await hub.disposeAll()
    const [a, b] = registry.fakes
    expect(a!.cancels).toEqual([{ kind: 'disposed' }])
    expect(b!.cancels).toEqual([{ kind: 'disposed' }])
    expect(registry.disposed).toEqual([a!.id, b!.id])

    // A stopped hub ignores later messages.
    hub.enqueue(inbound())
    await settle()
    expect(registry.created).toHaveLength(2)

    // A second disposal finds nothing left to cancel or dispose.
    await hub.disposeAll()
    expect(a!.cancels).toHaveLength(1)
    expect(registry.disposed).toHaveLength(2)
  })

  it('survives a creation that settles after disposal began', async () => {
    const { hub, registry, sendText } = makeHub()
    const gate = Promise.withResolvers<AgentHandle>()
    registry.createImpl = () => gate.promise
    hub.enqueue(inbound())
    const disposal = hub.disposeAll()
    gate.resolve(registry.admit(SessionId('session-wechat-late')))
    await disposal

    // The agent surfaced after the cancel sweep, so only its handle is torn down.
    expect(registry.fakes[0]!.cancels).toEqual([])
    expect(registry.disposed).toEqual([SessionId('session-wechat-late')])
    expect(sendText).not.toHaveBeenCalled()
  })

  it('survives a creation that fails after disposal began', async () => {
    const { hub, registry, writes } = makeHub()
    const gate = Promise.withResolvers<AgentHandle>()
    registry.createImpl = () => gate.promise
    hub.enqueue(inbound())
    const disposal = hub.disposeAll()
    gate.reject(new Error('late failure'))
    await disposal

    expect(registry.disposed).toEqual([])
    expect(writes).toEqual(['wechat-clawbot: conversation setup failed: late failure\n'])
  })

  it('skips cancel for a stale registry entry but still disposes the handle', async () => {
    const { hub, registry } = makeHub()
    hub.enqueue(inbound())
    await settle()
    const fake = registry.fakes[0]!
    registry.live.set(fake.id, asAgent(new FakeAgent(fake.id)))

    await hub.disposeAll()
    expect(fake.cancels).toEqual([])
    expect(registry.disposed).toEqual([fake.id])
  })

  it('drops an in-flight reply at the idle boundary when disposal begins', async () => {
    const { hub, registry, sendText } = makeHub()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      registry.fakes[0]!.idleGates.set(0, gate.promise)
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound())
    await settle()

    const disposal = hub.disposeAll()
    gate.resolve()
    await disposal
    expect(registry.fakes[0]!.followups).toEqual([])
    expect(sendText).not.toHaveBeenCalled()
  })

  it('drops the reply when disposal begins during the turn', async () => {
    const { hub, registry, sendText } = makeHub()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    registry.createImpl = (options) => {
      const handle = registry.admit(options.sessionId)
      registry.fakes[0]!.idleGates.set(1, gate.promise)
      return Promise.resolve(handle)
    }
    hub.enqueue(inbound())
    await settle()
    expect(registry.fakes[0]!.followups).toEqual(['hello'])

    const disposal = hub.disposeAll()
    gate.resolve()
    await disposal
    expect(sendText).not.toHaveBeenCalled()
  })
})
