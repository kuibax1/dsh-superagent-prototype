/**
 * A Source that reads an imaginary message queue through the nonexistent-but-contracted CLI `hookq`, and translates
 * its messages into Triggers. This is the worked example of `docs/008-cookbook.md`, implemented under the fork so the
 * Source extension surface can be measured rather than described.
 *
 * The CLI contract (what the tests stub):
 * - `hookq pull --after <n> --json` prints `{"me": <id>, "items": [...], "next": <n>}` oldest first; an item has
 *   `id`, `conversation`, `thread?`, `revision?`, `sender {id, bot}`, `mentions_me`, `text`, `at`, `url?`, `reply_to?`.
 * - `hookq reply --conversation <id> --to <message id> --key <key> --text <text>` posts once per key; a deleted
 *   conversation fails with `{"error":{"code":410,"message":"…"}}` on stderr.
 * - `hookq thread --conversation <id> --root <message id> --json [--after <cursor>]` prints `{"items": [...], "next": <cursor>?}`.
 *
 * The mappings this file derives every id from are frozen in `research/plans-d7-d1/D1-SCORECARD.md` §1: ids are
 * persisted, so a later change to how one is derived disconnects the records already stored under the old one.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext, type SourceHost } from './host.ts'
import type { ContextPart, SourceKind } from './kind.ts'
import { pause } from './poll.ts'

/** One configured conversation: its id, and whether unaddressed messages in it are received too. */
const ConversationSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  listen: z.enum(['mentions', 'all']),
}).strict()

/** What this Source is configured with. Defaults receive nothing, because the registry builds an enabled instance from them. */
const ConfigSchema = z.object({
  conversations: z.array(ConversationSchema).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
}).strict()
export type WebhookConfig = z.infer<typeof ConfigSchema>

/** One message as `hookq pull` and `hookq thread` print it. */
const MessageSchema = z.looseObject({
  id: z.string().min(1),
  conversation: z.string().min(1),
  thread: z.string().optional(),
  revision: z.number().int().min(0).optional(),
  sender: z.looseObject({ id: z.string(), bot: z.boolean().default(false) }),
  mentions_me: z.boolean().default(false),
  text: z.string(),
  at: z.string(),
  url: z.string().optional(),
  reply_to: z.string().optional(),
})
export type QueueMessage = z.infer<typeof MessageSchema>

/** The answer of `hookq pull`, whose items are read one by one, and of `hookq thread`. */
const PageSchema = z.looseObject({ me: z.string(), items: z.array(z.unknown()), next: z.number().int() })
const ThreadPageSchema = z.looseObject({ items: z.array(MessageSchema), next: z.string().optional() })

/** The Thread id of a message: its conversation and the root message of its thread, as frozen in the scorecard. */
export function webhookThread(message: Pick<QueueMessage, 'conversation' | 'id' | 'thread'>): string {
  return `${message.conversation}:${message.thread ?? message.id}`
}

/**
 * The Trigger of one queue message, or undefined for a message this agent wrote itself: re-reading one's own
 * message would let the agent answer itself, and duplicate accepts create one ticket only.
 *
 * The id carries the edit revision, so an edited message is a new event rather than the same one replayed; GitHub
 * does the same with a comment's `updated_at`.
 */
export function webhookTrigger(message: QueueMessage, me: string): Trigger | undefined {
  if (message.sender.id === me) return undefined
  const thread = webhookThread(message)
  return {
    id: key('webhook', `${message.id}:v${message.revision ?? 0}`),
    source: 'webhook',
    threads: [{ source: 'webhook', id: thread }],
    actor: { source: 'webhook', id: message.sender.id },
    human: !message.sender.bot,
    // Only a message that really addresses the agent may carry this: it is what raises an allowed sender's request to explicit.
    ...(message.mentions_me ? { addressed: 'mention' as const } : {}),
    at: message.at,
    text: message.text,
    channel: {
      source: 'webhook',
      thread: `webhook:${thread}`,
      address: { conversation: message.conversation, message: message.id, ...(message.url ? { url: message.url } : {}) },
    },
    ...(message.url ? { url: message.url } : {}),
    meta: { conversation: message.conversation, messageId: message.id, root: message.thread ?? message.id, ...(message.reply_to ? { replyTo: message.reply_to } : {}) },
  }
}

/** The description this Source publishes on a Thread: its conversation, and a link when the message carried one. */
const threadDescription = (message: QueueMessage) => ({ label: message.conversation, facts: { conversation: { label: { zh: '对话', en: 'Conversation' }, value: message.conversation } } })

/**
 * The `hookq` program name. Not configurable through the Source's settings: the queue has one CLI, as the
 * deployment has one of each account. On Windows, Node's spawn cannot resolve a bare `.cmd` on PATH (it does
 * not walk PATHEXT, and spawning a `.cmd` directly is refused since Node 20), so a deployment may point
 * `HOOKQ_SCRIPT` at the queue's script and this Source runs it through `node` instead.
 */
const PROGRAM = 'hookq'
const HOOKQ_SCRIPT = process.env.HOOKQ_SCRIPT
const runHookq = (commands: Commands, args: string[]): Promise<string> =>
  HOOKQ_SCRIPT ? commands.run('node', [HOOKQ_SCRIPT, ...args]) : commands.run(PROGRAM, args)

/**
 * Posts one outbound message, once per message id.
 *
 * `'gone'` is reserved for a conversation that can never accept a reply again — here, error code 410. Every other
 * failure throws, so Outbox retries it with backoff; treating a retryable failure as gone would drop the message for
 * good, and treating a permanent one as retryable would retry forever.
 */
export async function sendWebhook(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { conversation, message: to } = message.channel.address
  if (!conversation || !to) throw new Error('Missing webhook reply target')
  try {
    await runHookq(host.commands, ['reply', '--conversation', conversation, '--to', to, '--key', message.id, '--text', message.text])
    return 'sent'
  } catch (error) {
    if (error instanceof CliError && error.code === 410) return 'gone'
    throw error
  }
}

/** Reads one page of a queue thread; the root and the replied-to message sit on its first page, as a flat thread's do. */
export async function readThreadPage(commands: Commands, trigger: Trigger, cursor: string | undefined): Promise<ContextPart> {
  const args = ['thread', '--conversation', String(trigger.meta.conversation), '--root', String(trigger.meta.root), '--json', ...(cursor ? ['--after', cursor] : [])]
  const page = ThreadPageSchema.parse(JSON.parse(await runHookq(commands, args)))
  const messages = page.items.map(item => ({
    id: item.id, from: item.sender.id, at: item.at, text: item.text,
    ...(item.sender.bot ? { bot: true as const } : {}),
    ...(item.reply_to ? { reply_to: item.reply_to } : {}),
    ...(item.url ? { url: item.url } : {}),
  }))
  return { messages, ...(page.next ? { next: page.next } : {}), body: { messages } }
}

/** The Source kind. Registration is what turns this file into a settings form, admission rows, a policy part and a health entry. */
export const webhookKind: SourceKind<WebhookConfig> = {
  kind: 'webhook',
  title: { zh: 'Webhook 队列', en: 'Webhook queue' },
  description: { zh: '接收 webhook 队列里下列对话的消息。', en: 'Receives the messages of these conversations from the webhook queue.' },
  schema: ConfigSchema,
  fields: [
    { key: 'conversations', type: 'rows', label: { zh: '接收的对话', en: 'Conversations' }, columns: [
      { key: 'id', type: 'text', label: { zh: '对话', en: 'Conversation' }, pattern: '[a-z0-9-]+' },
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
        { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
    ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: ['webhook'],
  /**
   * Whether a message of this kind is received, and which admission row it falls in. It reads the message's own
   * metadata and the configuration only: revalidating a Mandate replays this with stored metadata, so a live lookup
   * here would make a resume depend on the network.
   */
  scope({ meta }, config) {
    const conversation = config.conversations.find(item => item.id === meta.conversation)
    if (!conversation) return { listened: false, reason: 'conversation_not_listed' }
    return { listened: true, observed: conversation.listen === 'all', row: conversation.id }
  },
  channel: {
    // A reply may go only to a conversation still configured; a disabled Source leaves messages waiting instead.
    allowed: (address, config) => config.conversations.some(item => item.id === address.conversation),
    send: sendWebhook,
    link: address => ({ url: address.url ?? '', label: { zh: `Webhook 对话 ${address.conversation}`, en: `Webhook conversation ${address.conversation}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? ''),
    read: (commands, trigger, _part, cursor) => readThreadPage(commands, trigger, cursor),
  },
  find: query => ({ threads: [], terms: [...new Set(query.match(/\bm[0-9]+\b/g) ?? [])] }),
  repliesTo: trigger => typeof trigger.meta.replyTo === 'string' ? key('webhook', `${trigger.meta.replyTo}:v0`) : undefined,
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的发送者', en: 'Senders who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '发送者', en: 'Sender' } },
      { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单里的人在消息里 @ 智能体。', en: 'Someone on the list mentions the agent in a message.' },
    rows: stored => ConfigSchema.parse(stored).conversations.map(conversation => {
      const all = conversation.listen === 'all'
      return { id: conversation.id, label: conversation.id, note: all ? { zh: '全部消息', en: 'All' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: all, unaddressed: all, unlistedAddressed: true, unlistedUnaddressed: all } as never }
    }),
  },
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_WEBHOOK_CONVERSATION', description: {
      zh: '接下工单的 webhook 对话；工单不是从这个来源来的时为空',
      en: 'The webhook conversation that started the ticket; empty when the ticket did not start on this Source' } }],
    values: ({ trigger }) => ({ DSH_SUPERAGENT_WEBHOOK_CONVERSATION: trigger?.source === 'webhook' ? String(trigger.meta.conversation ?? '') : '' }),
  },
}

/** One polling round: read after the cursor, take in every message, then move the cursor past them. */
export async function pollQueue(ctx: SourceContext, signal: AbortSignal): Promise<{ read: number; unreadable: number }> {
  const after = ctx.state.get(KV.webhook.cursor) ?? 0
  const output = await runHookq(ctx.commands.withSignal(signal), ['pull', '--after', String(after), '--json'])
  const page = PageSchema.parse(JSON.parse(output))
  let unreadable = 0
  for (const item of page.items) {
    if (signal.aborted) throw new Error('The webhook Source stopped during the read')
    const message = MessageSchema.safeParse(item)
    if (!message.success) { unreadable++; continue }
    const trigger = webhookTrigger(message.data, page.me)
    if (!trigger) continue
    await ctx.receive(trigger)
    ctx.threads.describe(`${trigger.source}:${trigger.threads[0]!.id}`, threadDescription(message.data))
  }
  // Only after every Trigger above is stored: an interrupted round keeps its cursor, and stable ids make a replay safe.
  ctx.state.set(KV.webhook.cursor, page.next)
  return { read: page.items.length, unreadable }
}

/** The polling loop: waits for setup, follows the Source's switch, keeps failures per round, and stops on abort. */
export async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts the orchestrator once it resolves the accounts; until then this Source reads nothing.
  if (!ctx.configured()) { ctx.report('webhook', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<WebhookConfig>('webhook')
    if (!config) {
      ctx.report('webhook', health('paused', 'sourceOff'))
    } else {
      const at = new Date().toISOString()
      try {
        const { read, unreadable } = await pollQueue(ctx, signal)
        failures = 0
        ctx.report('webhook', { state: 'ready', detail: `${read} messages, ${unreadable} unreadable`, at })
      } catch (error) {
        failures += 1
        // One failed round is retried on the next; three in a row need a person, so they become the health entry.
        if (!signal.aborted && failures >= 3) ctx.report('webhook', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      }
    }
    // The cursor is positional (`--after <n>`), so the wait is simply the configured interval.
    await pause((config?.pollSeconds ?? 30) * 1000, signal)
  }
}

/** The plugin entry: registers the kind, and runs its loop until the plugin is disposed. */
export const name = 'dsh-superagent-webhook'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(webhookKind), 'webhook: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator as unknown as SourceHost, webhookKind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('webhook', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}

export type { Agent }