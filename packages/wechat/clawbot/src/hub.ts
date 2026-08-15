/**
 * `ConversationHub`: maps each WeChat user to one dsh agent and serializes that
 * user's messages FIFO. Replies carry the inbound `context_token` back through
 * the iLink client.
 * @module @deepseek-ai/dsh-wechat-clawbot/hub
 */

import { randomUUID } from 'node:crypto'
import type { Agent, AgentRegistry, ModelSelection, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { IlinkClient } from './ilink.ts'
import type { IlinkIncomingMessage } from './types.ts'

/** Terminal surface for warnings; tests substitute captures. */
export interface HubIo {
  stderr: { write(chunk: string): unknown }
}

/** The registry/model services the hub drives (a narrow slice of the plugin context). */
export interface HubDeps {
  agents: AgentRegistry
  /** Default-model source (`ctx.agentDefaultModel` narrowed to what the hub reads). */
  defaultModel: { currentSelection(): ModelSelection }
  io: HubIo
  client: IlinkClient
  /** Session working directory recorded on created agents. */
  cwd: string
}

/** One WeChat user's live conversation; `agent` is set once creation settles. */
interface Conversation {
  agent?: Agent
  dispose?: () => Promise<void>
  /** FIFO tail; each inbound message chains its reply here. */
  queue: Promise<void>
}

/**
 * Join the text items of one inbound message; non-text items are ignored.
 * @param message - one inbound wire message.
 * @returns newline-joined non-empty text items, or `''` when none.
 */
export function extractText(message: IlinkIncomingMessage): string {
  return (message.item_list ?? [])
    .filter(item => item.type === 1)
    .map(item => item.text_item?.text ?? '')
    .filter(text => text.length > 0)
    .join('\n')
}

/**
 * The contact a message belongs to.
 * @param message - one inbound wire message.
 * @returns the peer id, or `undefined` when the wire carried none.
 */
export function resolvePeerId(message: IlinkIncomingMessage): string | undefined {
  const from = typeof message.from_user_id === 'string' && message.from_user_id.length > 0
    ? message.from_user_id
    : undefined
  if (from !== undefined) return from
  return typeof message.ilink_user_id === 'string' && message.ilink_user_id.length > 0
    ? message.ilink_user_id
    : undefined
}

/**
 * Aggregate the last assistant text and final turn outcome after `firstSeq`.
 * @param events - the session's event log.
 * @param firstSeq - first sequence number of the observed interval.
 * @returns the last non-empty assistant text and whether the final turn errored.
 */
export function summarize(events: readonly SessionEvent[], firstSeq: number): { text: string; errored: boolean } {
  // The scan skeleton matches the headless bundle's summarize; the return
  // differs (an error flag, not the turn/end reason), so the copy stays local.
  /* jscpd:ignore-start */
  let started = false
  let text = ''
  let errored = false
  for (const event of events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') errored = event.data.reason.kind === 'error'
  }
  return { text, errored }
  /* jscpd:ignore-end */
}

/** Maps WeChat users to agents and serializes each user's replies. */
export class ConversationHub {
  private readonly conversations = new Map<string, Conversation>()
  private stopped = false

  /** @param deps - registry/model/io/client slice the hub drives. */
  constructor(private readonly deps: HubDeps) {}

  /**
   * Enqueue one inbound message onto its user's FIFO reply chain. Messages
   * without a wire-valid user id, context token, or text are dropped.
   * @param message - one inbound wire message (already bot-echo-filtered).
   */
  enqueue(message: IlinkIncomingMessage): void {
    if (this.stopped) return
    const userId = resolvePeerId(message)
    // Wire boundary: field presence AND type are unproven, so narrow explicitly.
    const contextToken = typeof message.context_token === 'string' && message.context_token.length > 0
      ? message.context_token
      : undefined
    const text = extractText(message)
    if (userId === undefined || contextToken === undefined || text.length === 0) return
    let conversation = this.conversations.get(userId)
    const first = conversation === undefined
    if (conversation === undefined) {
      // Claim the map slot synchronously so a burst from one user creates one agent.
      const claimed: Conversation = { queue: Promise.resolve() }
      conversation = claimed
      this.conversations.set(userId, claimed)
      claimed.queue = this.create().then((created) => {
        claimed.agent = created.agent
        claimed.dispose = created.dispose
      }).catch((error: unknown) => {
        // Creation failed: drop the record so a later message retries from scratch.
        // No handle leaks — a rejected create() returns none.
        this.conversations.delete(userId)
        this.warn(`conversation setup failed: ${describe(error)}`)
      })
    }
    const record = conversation
    conversation.queue = conversation.queue
      .then(() => this.reply(record, first, userId, contextToken, text))
      .catch((error: unknown) => { this.warn(`reply failed: ${describe(error)}`) })
  }

  /** Cancel every live turn, drain the reply chains, then dispose the agents. */
  async disposeAll(): Promise<void> {
    this.stopped = true
    const all = [...this.conversations.values()]
    this.conversations.clear()
    for (const conversation of all) {
      // Sync-cancel before any await so no turn keeps burning requests during
      // the drain. The 'disposed' cause parks later wakes instead of re-arming
      // (unlike dsh-acp's 'user' quiesce, this hub owns these agents and
      // disposes their handles below, so nothing may restart them).
      const agent = conversation.agent
      if (agent !== undefined && this.deps.agents.get(agent.id) === agent) {
        agent.cancel({ kind: 'disposed' })
      }
    }
    await Promise.allSettled(all.map(conversation => conversation.queue))
    await Promise.allSettled(all.map(conversation => conversation.dispose?.() ?? Promise.resolve()))
  }

  /** Create the agent backing one user's conversation (headless-create pattern). */
  private async create(): Promise<{ agent: Agent; dispose: () => Promise<void> }> {
    const selection = this.deps.defaultModel.currentSelection()
    const handle = await this.deps.agents.create({
      sessionId: SessionId(`session-wechat-${randomUUID()}`),
      meta: { cwd: this.deps.cwd },
      agentOptions: { provider: selection.provider, model: selection.model },
      setup: (agentCtx) => {
        const selected: ModelSelectionRef = { current: selection, assembled: undefined }
        installModelSelection(agentCtx, selected)
      },
    })
    return { agent: handle.agent, dispose: () => handle.dispose() }
  }

  /**
   * Run one followup turn and send the final assistant text back to WeChat.
   * `whenIdle()` does not identify one message's settlement; attributing the
   * interval `firstSeq..idle` to this message relies on the hub's per-user
   * FIFO queue keeping at most one reply in flight per agent. A sendmessage
   * failure drops only this reply (warn), never the conversation.
   * @param conversation - the queue record this message was enqueued on; a
   *   record no longer in the map means an earlier chain member dropped the
   *   conversation, so this message is dropped with a warning.
   * @param first - whether this message created the record; its only drop
   *   cause is then its own create failure, which already warned.
   */
  private async reply(conversation: Conversation, first: boolean, userId: string, contextToken: string, text: string): Promise<void> {
    if (this.stopped) return
    if (this.conversations.get(userId) !== conversation) {
      if (!first) this.warn('conversation was dropped; dropping message')
      return
    }
    const agent = conversation.agent
    // The queue chains every reply after the create handlers, so a record
    // still in the map settled its creation successfully and carries its
    // agent (a failed create deleted the record before any reply ran).
    /* v8 ignore next -- unreachable by the queue-order argument above */
    if (agent === undefined) return
    await agent.whenIdle()
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- disposeAll() can flip stopped while the idle wait is awaited.
    if (this.stopped) return
    // A separately reloaded agent-loop disposes agents while this record
    // survives, and a destroyed agent silently swallows followup(); validate
    // against the live registry immediately before sending (dsh-acp precedent),
    // after the idle wait during which disposal could have happened.
    if (this.deps.agents.get(agent.id) !== agent) {
      this.conversations.delete(userId)
      this.warn('agent was disposed; dropping message')
      return
    }
    const firstSeq = agent.session.seq
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- disposeAll() can flip stopped while the turn is awaited.
    if (this.stopped) return
    // The turn's awaits give a separately reloaded agent-loop time to dispose
    // this agent mid-turn; re-validate before sending so a partial or
    // interrupted turn's text never reaches WeChat.
    if (this.deps.agents.get(agent.id) !== agent) {
      this.conversations.delete(userId)
      this.warn('agent was disposed during the turn; dropping reply')
      return
    }
    const outcome = summarize(agent.session.events, firstSeq)
    if (outcome.errored) this.warn('turn ended with an error')
    if (outcome.text === '') return
    try {
      await this.deps.client.sendText(userId, contextToken, outcome.text)
    } catch (error: unknown) {
      this.warn(`sendmessage failed; reply dropped: ${describe(error)}`)
    }
  }

  /** Write one channel warning line. */
  private warn(message: string): void {
    this.deps.io.stderr.write(`wechat-clawbot: ${message}\n`)
  }
}

/** Render an unknown error for a warning line. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
