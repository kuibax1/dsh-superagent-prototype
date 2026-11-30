/**
 * A stand-in bot CLI for the Feishu event consumer, on either platform.
 *
 * POSIX runs the shell script the suite wrote; Windows runs this Node program, which behaves the same
 * way: it records each run and its pid, announces `[event] ready` on stderr, then either stays up,
 * warns once, exits after its first ready, or prints the events file. The Windows shim calls it through
 * a `.cmd` file, because Node cannot spawn a `.cmd` directly.
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync, writeSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mode = process.env.FAKE_CLI_MODE ?? 'ready'
const dir = process.env.FAKE_CLI_DIR ?? here

const runsFile = join(dir, 'runs')
const pidFile = join(dir, 'pid')
const eventsFile = join(dir, 'events')

const runs = existsSync(runsFile) ? Number(readFileSync(runsFile, 'utf8')) || 0 : 0
const n = runs + 1
writeFileSync(runsFile, String(n), 'utf8')
writeFileSync(pidFile, String(process.pid), 'utf8')

const arg = process.argv[2]
if (arg !== 'event') {
  console.log('{"ok":true,"data":{}}')
  process.exit(0)
}

// Node's writes to a pipe are asynchronous and stay in its buffer while the process lives, so the stand-in
// writes its lines synchronously: the consumer reads them as they come.
const stderr = (text) => writeSync(2, text + '\n')
const stdout = (text) => writeSync(1, text)
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const trace = (text) => { try { appendFileSync(join(dir, 'trace.log'), text + '\n') } catch { /* the trace is a convenience */ } }

trace(`start mode=${mode} argv=${JSON.stringify(process.argv)} dir=${dir}`)
process.on('exit', code => trace(`exit ${code}`))

// The `never` mode stands for a CLI that never becomes ready: it stays up without announcing itself.
if (mode !== 'never') stderr('[event] ready')
if (mode === 'warn') stderr('WARN the connection was reset')
if (mode === 'flaky' && n <= 1) process.exit(1)
if (mode === 'events' || mode === 'late') {
  if (mode === 'late') await sleep(1000)
  if (existsSync(eventsFile)) {
    const text = readFileSync(eventsFile, 'utf8')
    trace(`printing ${text.length} chars to stdout`)
    stdout(text)
  }
  writeFileSync(join(dir, 'printed'), '', 'utf8')
}
// Stay up until the Source stops the consumer.
await sleep(60_000)
