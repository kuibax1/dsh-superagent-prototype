/**
 * The retention pass: what it deletes, what it keeps, and that an empty configuration deletes nothing.
 *
 * The fixture inserts rows directly with explicit timestamps (the retention pass reads each record's own
 * time, not the wall clock at insert), then runs `retain` against a cutoff and asserts per family.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import type { Ticket, Thread, Trigger } from '../src/core/index.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directories: string[] = []
const stores: Store[] = []
afterEach(() => {
  for (const store of stores.splice(0)) try { store.close() } catch { /* already closed */ }
  for (const directory of directories.splice(0)) try { rmSync(directory, { recursive: true, force: true }) } catch { /* a held handle leaves it */ }
})

const NOW = new Date('2026-09-09T00:00:00Z')
/** ISO time `days` before NOW (negative = after). */
const ago = (days: number) => new Date(NOW.getTime() - days * 24 * 3600_000).toISOString()
const DAY_MS = 24 * 3600_000

const thread = (key: string, source: string, id: string, meta: Record<string, unknown> = {}): Thread =>
  ({ key, ref: { source, id }, createdAt: ago(100), subscriptions: [], correlated: [], pending: [], meta })

const trigger = (id: string, threadKey: string, at: string): Trigger =>
  ({ id, source: 'github', threads: [{ source: 'github', id: threadKey }], actor: { source: 'github', id: 'alice' },
    human: true, at, text: 'text', meta: {} })

/** Inserts a ticket that ended `endDays` ago (or never), citing `originIds`. Written directly so the fixture
 * controls each record's own timestamps; only the fields the retention SQL reads are present. */
function insertTicket(store: Store, id: string, endDays: number | null, originIds: string[], threadKeys: string[]): void {
  const origin = { triggerId: originIds[0]!, triggerIds: originIds, at: ago(50) }
  const value = {
    id, title: `t ${id}`, decisionId: `dec-${id}`, createdAt: ago(60), updatedAt: ago(endDays ?? 1),
    channels: [], inputs: [],
    origin,
    mandate: {},
    assignments: [], undelivered: [],
    ...(endDays !== null ? { ended: { at: ago(endDays), by: 'engine', outcome: 'done' } } : {}),
  }
  store.db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)').run(id, JSON.stringify(value))
}

function insertThread(store: Store, key: string, source: string, id: string, meta: Record<string, unknown> = {}): void {
  store.db.prepare('INSERT INTO thread (key, value) VALUES (?, ?)').run(key, JSON.stringify(thread(key, source, id, meta)))
}

function insertTrigger(store: Store, id: string, threadKey: string, at: string): void {
  store.db.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)').run(id, JSON.stringify(trigger(id, threadKey, at)), at)
  store.db.prepare('INSERT OR IGNORE INTO trigger_thread VALUES (?, ?, ?, 1)').run(threadKey, id, at)
}

function counts(store: Store): Record<string, number> {
  const one = (sql: string) => Number(store.db.prepare(sql).get()?.n ?? 0)
  return {
    ticket: one('SELECT COUNT(*) AS n FROM ticket'),
    thread: one('SELECT COUNT(*) AS n FROM thread'),
    trigger: one('SELECT COUNT(*) AS n FROM trigger'),
    decision: one('SELECT COUNT(*) AS n FROM decision'),
    disposition: one('SELECT COUNT(*) AS n FROM disposition'),
    outbox: one('SELECT COUNT(*) AS n FROM outbox'),
  }
}

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), 'retention-'))
  directories.push(directory)
  stores.push(new Store(join(directory, 'db.sqlite')))
})

describe('retain', () => {
  it('deletes nothing when days is 0, which is the disabled default', () => {
    const store = stores[0]!
    insertTrigger(store, 't1', 'github:1', ago(500))
    const before = counts(store)
    const result = store.retain(0, 100, NOW)
    expect(result.tickets + result.threads + result.triggers).toBe(0)
    expect(counts(store)).toEqual(before)
  })

  it('deletes a closed ticket older than the cutoff but keeps an open one of the same age', () => {
    const store = stores[0]!
    insertTicket(store, 'old-closed', 100, ['t-old'], ['github:old'])
    insertTicket(store, 'old-open', null, ['t-open'], ['github:open'])
    insertTrigger(store, 't-old', 'github:old', ago(120))
    insertTrigger(store, 't-open', 'github:open', ago(120))
    const result = store.retain(90, 100, NOW)
    expect(result.tickets).toBe(1)
    const after = counts(store)
    expect(after.ticket).toBe(1)
  })

  it('deletes a thread with no ticket, subscription or pending work once its newest trigger ages out', () => {
    const store = stores[0]!
    insertThread(store, 'github:old', 'github', 'old')
    insertTrigger(store, 't-old', 'github:old', ago(120))
    insertThread(store, 'github:fresh', 'github', 'fresh')
    insertTrigger(store, 't-fresh', 'github:fresh', ago(5))
    const result = store.retain(90, 100, NOW)
    expect(result.threads).toBe(1)
    const after = counts(store)
    expect(after.thread).toBe(1)
    expect(after.trigger).toBe(1)
    // The trigger of the kept thread is untouched, and no orphan was swept because the cutoff protects it.
    expect(store.db.prepare('SELECT id FROM trigger').all().map(row => (row as { id: string }).id)).toEqual(['t-fresh'])
  })

  it('keeps a thread that still holds a ticket even when both are old', () => {
    const store = stores[0]!
    insertThread(store, 'github:held', 'github', 'held')
    insertTrigger(store, 't-held', 'github:held', ago(400))
    insertTicket(store, 'old-but-open', null, ['t-held'], ['github:held'])
    // A real open ticket subscribes its thread (tickets.ts:419), so the thread's subscriptions list is what
    // keeps it alive — the `thread.subscribed` generated column is non-NULL for exactly this shape.
    store.db.prepare("UPDATE thread SET value = json_set(value, '$.subscriptions', json('[\"old-but-open\"]')) WHERE key = 'github:held'").run()
    const result = store.retain(90, 100, NOW)
    expect(result.threads).toBe(0)
    expect(result.tickets).toBe(0)
    expect(counts(store).thread).toBe(1)
    expect(counts(store).ticket).toBe(1)
  })

  it('sweeps dispositions and decisions of deleted threads, and keeps those of live threads', () => {
    const store = stores[0]!
    insertThread(store, 'github:old', 'github', 'old')
    insertTrigger(store, 't-old', 'github:old', ago(400))
    insertThread(store, 'github:live', 'github', 'live')
    insertTrigger(store, 't-live', 'github:live', ago(1))
    const dispositionOf = (triggerId: string) => {
      const value = { triggerId, at: ago(400), fanout: [] }
      store.db.prepare('INSERT INTO disposition (id, value) VALUES (?, ?)').run(`d-${triggerId}`, JSON.stringify(value))
    }
    dispositionOf('t-old'); dispositionOf('t-live')
    store.db.prepare('INSERT INTO decision (id, thread, value) VALUES (?, ?, ?)').run('dec-old', 'github:old', JSON.stringify({ at: ago(399) }))
    store.db.prepare('INSERT INTO decision (id, thread, value) VALUES (?, ?, ?)').run('dec-live', 'github:live', JSON.stringify({ at: ago(1) }))
    const result = store.retain(90, 100, NOW)
    expect(result.threads).toBe(1)
    expect(result.dispositions).toBe(1)
    expect(result.decisions).toBe(1)
    expect(store.db.prepare('SELECT id FROM disposition').all().map(row => (row as { id: string }).id)).toEqual(['d-t-live'])
    expect(store.db.prepare('SELECT id FROM decision').all().map(row => (row as { id: string }).id)).toEqual(['dec-live'])
  })

  it('deletes orphaned triggers older than the cutoff, including those of tickets deleted in the same pass', () => {
    const store = stores[0]!
    // `t-orphan` has no thread row at all (its thread was deleted in an earlier pass), and is old.
    store.db.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)').run('t-orphan', JSON.stringify(trigger('t-orphan', 'github:gone', ago(400))), ago(400))
    // `t-cited` is cited by a closed ticket that the same pass deletes first: the ticket is gone, so its origin
    // trigger is reclaimable too. Deletion order (tickets before triggers) is what makes this safe.
    store.db.prepare('INSERT INTO trigger (id, value, at) VALUES (?, ?, ?)').run('t-cited', JSON.stringify(trigger('t-cited', 'github:gone2', ago(400))), ago(400))
    insertTicket(store, 'closed-citing', 100, ['t-cited'], ['github:gone2'])
    const result = store.retain(90, 100, NOW)
    expect(result.tickets).toBe(1)
    expect(result.triggers).toBe(2)
    expect(counts(store).trigger).toBe(0)
  })

  it('deletes dropped outbox receipts older than the cutoff and never a pending one', () => {
    const store = stores[0]!
    const receipt = (id: string, droppedAt: string | null) => {
      const value = { id, channel: { source: 'github', thread: 'github:1', address: {} }, text: 'x', kind: 'reply',
        status: droppedAt ? 'dropped' : 'pending', ...(droppedAt ? { dropped: { at: droppedAt } } : {}) }
      store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run(id, JSON.stringify(value))
    }
    receipt('old-dropped', ago(120))
    receipt('fresh-dropped', ago(1))
    receipt('pending', null)
    const result = store.retain(90, 100, NOW)
    expect(result.receipts).toBe(1)
    const remaining = store.db.prepare('SELECT id FROM outbox ORDER BY id').all().map(row => (row as { id: string }).id)
    expect(remaining).toEqual(['fresh-dropped', 'pending'])
  })

  it('respects the batch limit, deleting the oldest first', () => {
    const store = stores[0]!
    for (let index = 0; index < 5; index++) {
      insertTicket(store, `closed-${index}`, 400 - index, [`t-${index}`], [`github:${index}`])
      insertTrigger(store, `t-${index}`, `github:${index}`, ago(400 - index))
    }
    const result = store.retain(90, 2, NOW)
    expect(result.tickets).toBe(2)
    expect(counts(store).ticket).toBe(3)
    // The two oldest went first.
    const remaining = store.db.prepare('SELECT id FROM ticket ORDER BY id').all().map(row => (row as { id: string }).id)
    expect(remaining).toEqual(['closed-2', 'closed-3', 'closed-4'])
  })

  it('prunes superseded settings-version snapshots beyond the newest few, keeping the current one', () => {
    const store = stores[0]!
    // Twelve snapshots, the newest being `settings-version` (the current one) plus eleven historical keys.
    store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('settings-version', '12')
    for (let index = 0; index < 11; index++) store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(`settings-version:${index}`, String(index))
    const result = store.retain(90, 100, NOW)
    expect(result.versions).toBeGreaterThan(0)
    // The current key is never touched, and some recent history remains for the panel.
    expect(store.get('settings-version')).toBe(12)
    const history = store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'settings-version:%'").get() as { n: number }
    expect(history.n).toBeLessThanOrEqual(10)
    expect(history.n).toBeGreaterThanOrEqual(8)
  })
})