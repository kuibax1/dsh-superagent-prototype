/**
 * The webhook-queue Source, exercised on a real Store, a real SourceRegistry and a real Engine with stand-in ports, and
 * with `hookq` stubbed. It covers what the cookbook asks a new kind to be, and the two guards this fork adds on top:
 * an unaddressed message may never reach the explicit strength, and a retried send must not deliver twice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, key, type Assessor, type Executor, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands, commandError } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { KV } from '../src/kv.ts'
import { apply, pollQueue, sendWebhook, watch, webhookKind, webhookThread, webhookTrigger, type QueueMessage } from '../src/sources/webhook.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ME = 'agent', CONVERSATION = 'ops'
const settings = () => SettingsSchema.parse({
  policy: { sources: { webhook: { allowed: [{ id: 'alice', name: 'Alice' }] } } },
  eval: { mode: 'auto' },
  sources: { webhook: { enabled: true, config: { conversations: [{ id: CONVERSATION, listen: 'mentions' }] } } },
})

const directories: string[] = []
const stores: Store[] = []
afterEach(() => {
  // Close every database before deleting its directory: Windows refuses to remove a file a process still holds open.
  for (const store of stores.splice(0)) try { store.close() } catch { /* already closed by the test */ }
  for (const directory of directories.splice(0)) try { rmSync(directory, { recursive: true, force: true }) } catch { /* a held handle leaves it to the OS */ }
  vi.restoreAllMocks()
})

/** A message as `hookq` prints it. */
function message(id: string, fields: Partial<QueueMessage> = {}): QueueMessage {
  return { id, conversation: CONVERSATION, sender: { id: 'alice', bot: false }, mentions_me: false,
    text: `text ${id}`, at: '2026-09-09T00:00:00Z', ...fields } as QueueMessage
}

function host(overrides: Partial<SourceContextDeps> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'webhook-')); directories.push(directory)
  const store = new Store(join(directory, 'db.sqlite')); stores.push(store)
  store.saveSettings(settings())
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  const deployment = testDeployment()
  sources.register(webhookKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: vi.fn((outbound: OutboundMessage) => { store.receipts.add(outbound) }), status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn((trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox, commands, sources, deployment, ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const value = { ...parts, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) }
  const ctx = sourceContextOf(parts, webhookKind)
  return { ...value, ctx, store, engine, commands, receive, health: board.all, directory }
}

/** Stubs `hookq` as the queue answers it, and records the calls. */
function queue(h: ReturnType<typeof host>, answer: () => unknown, thread?: () => unknown) {
  const calls: string[][] = []
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  vi.spyOn(h.commands, 'run').mockImplementation(async (program, args) => {
    calls.push([program, ...args])
    if (args[0] === 'thread' && thread) return JSON.stringify(thread())
    return JSON.stringify(answer())
  })
  return calls
}

describe('translating a queue message into a Trigger', () => {
  it('derives the frozen ids, the thread, the actor and the human flag', () => {
    const trigger = webhookTrigger(message('m1'), ME)!
    expect(trigger.id).toBe(key('webhook', 'm1:v0'))
    expect(trigger.source).toBe('webhook')
    expect(trigger.threads).toEqual([{ source: 'webhook', id: `${CONVERSATION}:m1` }])
    expect(trigger.actor).toEqual({ source: 'webhook', id: 'alice' })
    expect(trigger.human).toBe(true)
    expect(trigger.channel).toEqual({ source: 'webhook', thread: `webhook:${CONVERSATION}:m1`,
      address: { conversation: CONVERSATION, message: 'm1' } })
    expect(trigger.meta).toMatchObject({ conversation: CONVERSATION, messageId: 'm1', root: 'm1' })
  })

  it('joins a reply to the thread of the message it answers, not to its own id', () => {
    expect(webhookThread({ conversation: CONVERSATION, id: 'm2', thread: 'm1' })).toBe(`${CONVERSATION}:m1`)
    expect(webhookTrigger(message('m2', { thread: 'm1' }), ME)!.threads[0]!.id).toBe(`${CONVERSATION}:m1`)
  })

  it('counts an edit as a new event, so a replayed message does not collide with its first read', () => {
    expect(webhookTrigger(message('m1', { revision: 2 }), ME)!.id).toBe(key('webhook', 'm1:v2'))
    expect(webhookTrigger(message('m1'), ME)!.id).not.toBe(webhookTrigger(message('m1', { revision: 1 }), ME)!.id)
  })

  it('produces no Trigger for the agent\'s own message', () => {
    expect(webhookTrigger(message('m1', { sender: { id: ME, bot: false } }), ME)).toBeUndefined()
  })

  it('marks someone a bot wrote as not human, so it can never authorize work by itself', () => {
    expect(webhookTrigger(message('m1', { sender: { id: 'ci', bot: true } }), ME)!.human).toBe(false)
  })

  it('carries `addressed` only when the message really mentions the agent', () => {
    expect(webhookTrigger(message('m1', { mentions_me: true }), ME)!.addressed).toBe('mention')
    // The absence is what keeps an ordinary message out of the explicit strength; see the guard test below.
    expect(webhookTrigger(message('m2'), ME)!.addressed).toBeUndefined()
  })
})

describe('a polling round', () => {
  it('stores what the queue holds after the cursor once, filters what is out of scope, then moves the cursor', async () => {
    const h = host()
    queue(h, () => ({ me: ME, items: [message('m1', { mentions_me: true }), { id: 'broken' }, message('m2', { conversation: 'elsewhere' })], next: 3 }))
    expect(await pollQueue(h.ctx, new AbortController().signal)).toEqual({ read: 3, unreadable: 1 })
    expect(h.receive.mock.results[0]!.value).toBe('stored')
    expect(h.receive.mock.results[1]!.value).toBe('filtered')
    expect(h.store.get(KV.webhook.cursor)).toBe(3)
  })

  it('reads an allowed sender\'s mention as an explicit request', async () => {
    const h = host()
    queue(h, () => ({ me: ME, items: [message('m1', { mentions_me: true })], next: 1 }))
    await pollQueue(h.ctx, new AbortController().signal)
    expect(h.engine.candidate(key('webhook', 'm1:v0'))?.strength).toBe('explicit')
  })

  it('does not raise an unaddressed message to explicit, even from an allowed sender', async () => {
    // The reverse of the case above: this is the gate the scorecard's S-R1 names.
    const h = host()
    queue(h, () => ({ me: ME, items: [message('m1')], next: 1 }))
    await pollQueue(h.ctx, new AbortController().signal)
    expect(h.engine.candidate(key('webhook', 'm1:v0'))?.strength).not.toBe('explicit')
  })

  it('re-reads the same messages as duplicates instead of storing them twice', async () => {
    const h = host()
    queue(h, () => ({ me: ME, items: [message('m1')], next: 1 }))
    await pollQueue(h.ctx, new AbortController().signal)
    h.store.set(KV.webhook.cursor, 0)
    expect(await pollQueue(h.ctx, new AbortController().signal)).toEqual({ read: 1, unreadable: 0 })
    expect(h.receive.mock.results[1]!.value).toBe('duplicate')
  })

  it('keeps its cursor when the round is cut short', async () => {
    const h = host()
    queue(h, () => ({ me: ME, items: [message('m1'), message('m2')], next: 2 }))
    const controller = new AbortController()
    h.receive.mockImplementationOnce(() => { controller.abort(); return 'stored' })
    await expect(pollQueue(h.ctx, controller.signal)).rejects.toThrow(/stopped during the read/)
    // The cursor never advanced, so a replay re-reads both and the stable ids make that safe.
    expect(h.store.get(KV.webhook.cursor)).toBeUndefined()
  })

  it('publishes the conversation on each Thread it stores', async () => {
    const h = host()
    queue(h, () => ({ me: ME, items: [message('m1')], next: 1 }))
    await pollQueue(h.ctx, new AbortController().signal)
    expect(h.store.threads.get(`webhook:${CONVERSATION}:m1`)?.meta.label).toBe(CONVERSATION)
  })
})

describe('sending a reply', () => {
  const outbound = (): OutboundMessage => ({ id: 'webhook-report-1', kind: 'reply', text: 'done',
    channel: { source: 'webhook', thread: 'webhook:ops:m1', address: { conversation: CONVERSATION, message: 'm1' } } })

  it('reports sent, and carries the message id as the CLI idempotency key', async () => {
    const h = host()
    const calls = queue(h, () => ({}))
    expect(await sendWebhook({ commands: h.commands }, outbound())).toBe('sent')
    const args = calls[0]!
    expect(args.slice(0, 2)).toEqual(['hookq', 'reply'])
    expect(args[args.indexOf('--key') + 1]).toBe('webhook-report-1')
  })

  it('returns gone only for the permanent case, so Outbox stops rather than retrying forever', async () => {
    const h = host()
    vi.spyOn(h.commands, 'run').mockRejectedValue(commandError({ stderr: 'hookq: Gone (HTTP 410)', code: 1 }))
    expect(await sendWebhook({ commands: h.commands }, outbound())).toBe('gone')
  })

  it('throws for every other failure, so Outbox retries it', async () => {
    const h = host()
    vi.spyOn(h.commands, 'run').mockRejectedValue(commandError({ stderr: 'hookq: Bad Gateway (HTTP 502)', code: 1 }))
    await expect(sendWebhook({ commands: h.commands }, outbound())).rejects.toThrow()
  })

  it('retries a failed send without delivering twice, because the key stays the same', async () => {
    // The scorecard's S-R2: a send may fail after the remote received it, so the retry must reuse the key.
    const h = host()
    queue(h, () => ({}))
    const run = vi.spyOn(h.commands, 'run')
    run.mockRejectedValueOnce(commandError({ stderr: 'hookq: Timeout (HTTP 504)', code: 1 }))
    await expect(sendWebhook({ commands: h.commands }, outbound())).rejects.toThrow()
    expect(await sendWebhook({ commands: h.commands }, outbound())).toBe('sent')
    const keys = run.mock.calls.map(([, args]) => args[args.indexOf('--key') + 1])
    expect(keys).toEqual(['webhook-report-1', 'webhook-report-1'])
  })

  it('refuses a reply with no target instead of guessing one', async () => {
    const h = host()
    await expect(sendWebhook({ commands: h.commands }, { id: 'x', kind: 'reply', text: 't',
      channel: { source: 'webhook', thread: 'webhook:ops:m1', address: {} } })).rejects.toThrow(/Missing webhook reply target/)
  })

  it('allows a reply only to a conversation still configured', () => {
    const allowed = webhookKind.channel!.allowed!
    expect(allowed({ conversation: CONVERSATION }, settings().sources.webhook!.config as never)).toBe(true)
    expect(allowed({ conversation: 'gone' }, settings().sources.webhook!.config as never)).toBe(false)
  })
})

describe('the Thread context an assessment reads', () => {
  it('reads a page of the thread and hands back the cursor of the next one', async () => {
    const h = host()
    const trigger = webhookTrigger(message('m2', { thread: 'm1', reply_to: 'm1' }), ME)!
    queue(h, () => ({}), () => ({ items: [
      { id: 'm1', conversation: CONVERSATION, sender: { id: 'alice', bot: false }, text: 'root', at: '2026-09-09T00:00:00Z' },
      { id: 'm2', conversation: CONVERSATION, thread: 'm1', sender: { id: 'bob', bot: true }, text: 'reply', at: '2026-09-09T00:00:01Z', reply_to: 'm1' },
    ], next: 'c2' }))
    const part = await webhookKind.threadContext!.read(h.commands, trigger, 'thread', undefined, { conversations: [], pollSeconds: 30 })
    expect(part.messages.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(part.messages[1]).toMatchObject({ from: 'bob', bot: true, reply_to: 'm1' })
    expect(part.next).toBe('c2')
    expect(part.body).toEqual({ messages: part.messages })
  })

  it('omits the next cursor on the last page', async () => {
    const h = host()
    queue(h, () => ({}), () => ({ items: [] }))
    const part = await webhookKind.threadContext!.read(h.commands, webhookTrigger(message('m1'), ME)!, 'thread', undefined, { conversations: [], pollSeconds: 30 })
    expect(part.next).toBeUndefined()
  })

  it('names the Trigger\'s own message and the one it answers', () => {
    expect(webhookKind.threadContext!.messageId(webhookTrigger(message('m2', { thread: 'm1' }), ME)!)).toBe('m2')
    expect(webhookKind.repliesTo!(webhookTrigger(message('m2', { thread: 'm1', reply_to: 'm1' }), ME)!)).toBe(key('webhook', 'm1:v0'))
    expect(webhookKind.repliesTo!(webhookTrigger(message('m2'), ME)!)).toBeUndefined()
  })
})

describe('the Source\'s part of the Policy and its admission rows', () => {
  it('reads the configuration only, so revalidation never needs the network', () => {
    const config = { conversations: [{ id: 'ops', listen: 'all' as const }], pollSeconds: 30 }
    expect(webhookKind.scope!({ meta: { conversation: 'ops' } }, config)).toEqual({ listened: true, observed: true, row: 'ops' })
    expect(webhookKind.scope!({ meta: { conversation: 'other' } }, config)).toEqual({ listened: false, reason: 'conversation_not_listed' })
  })

  it('caps what an observed conversation may admit, and only where it observes', () => {
    const mentions = { conversations: [{ id: 'ops', listen: 'mentions' as const }], pollSeconds: 30 }
    const rows = webhookKind.policy!.rows!(mentions)
    expect(rows[0]).toMatchObject({ id: 'ops', label: 'ops' })
    // Unaddressed messages are not observed here, so no admission row may decide them.
    expect(rows[0]!.cells.listedUnaddressed).toBe(false)
    expect(rows[0]!.cells.unlistedUnaddressed).toBe(false)
    expect(rows[0]!.cells.unlistedAddressed).toBe(true)
  })

  it('gives the executor the conversation the ticket came from, and nothing for another Source', () => {
    const environment = webhookKind.environment!
    expect(environment.variables.map(variable => variable.key)).toEqual(['DSH_SUPERAGENT_WEBHOOK_CONVERSATION'])
    expect(environment.values({ trigger: webhookTrigger(message('m1'), ME), config: { conversations: [], pollSeconds: 30 } as never, deployment: undefined as never }))
      .toEqual({ DSH_SUPERAGENT_WEBHOOK_CONVERSATION: CONVERSATION })
    expect(environment.values({ config: { conversations: [], pollSeconds: 30 } as never, deployment: undefined as never }))
      .toEqual({ DSH_SUPERAGENT_WEBHOOK_CONVERSATION: '' })
  })

  it('looks up a message by the id a person quotes', () => {
    expect(webhookKind.find!('what about m42 and m42 again')).toEqual({ threads: [], terms: ['m42'] })
  })
})

describe('the plugin entry', () => {
  it('registers the kind, and reports setup pending while the deployment check runs', async () => {
    const h = host()
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => h.store.settings(), board)
    const disposers: (() => unknown)[] = []
    // Read the report where it is written: the kind's own health entry only exists once the registry claims it.
    const reported: { state?: string; code?: string }[] = []
    const orchestrator = { sources, context: () => ({ ...h.ctx, configured: () => false,
      report: (_entry: string, value: { state?: string; code?: string }) => { reported.push(value) } }) }
    apply({ orchestrator, effect: (effect: () => () => unknown) => { disposers.push(effect()); return () => {} } } as never)
    await vi.waitFor(() => expect(sources.kind('webhook')).toBe(webhookKind))
    await vi.waitFor(() => expect(reported[0]).toMatchObject({ state: 'paused', code: 'setupPending' }))
    for (const dispose of disposers) await dispose()
  })

  it('reports the third consecutive failed round as an error, and stays quiet for the first two', async () => {
    // The loop is driven by fake timers: `pause` uses the global `setTimeout` precisely so a test can advance it.
    vi.useFakeTimers()
    try {
      const h = host()
      const reports: { state?: string; code?: string }[] = []
      const ctx = { ...h.ctx, report: (_entry: string, value: { state?: string; code?: string }) => { reports.push(value) } }
      vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
      vi.spyOn(h.commands, 'run').mockRejectedValue(new Error('queue unreachable'))
      const controller = new AbortController()
      const running = watch(ctx as never, controller.signal)
      // One failed round is retried quietly.
      await vi.advanceTimersByTimeAsync(0)
      expect(reports).toEqual([])
      // Three in a row is what a person should see.
      await vi.advanceTimersByTimeAsync(120_000)
      expect(reports.at(-1)).toMatchObject({ state: 'error', code: 'pollFailures' })
      controller.abort()
      await running
    } finally { vi.useRealTimers() }
  })
})