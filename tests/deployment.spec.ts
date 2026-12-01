import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, executable, machineOf, resolveDeployment, resolveFeishuBot, type Machine, type Probe } from '../src/deployment.ts'
import { gitEnv } from './fixtures/git.ts'
import { Commands } from '../src/infra/commands.ts'

const exec = promisify(execFile)
let dir: string
let path: string
/**
 * The answers of a `case "$*" in … esac` body, as the table the Node stand-in reads: one entry per
 * case pattern with the text that case echoes, plus the fallback of the `*)` branch when it exits.
 */
const answersOf = (body: string): Record<string, string> => {
  const table: Record<string, string> = {}
  // A body that is one command answers every command with it: `echo '{}'` prints it, `echo '…' >&2; exit 1`
  // fails with that diagnostic.
  const single = body.trim()
  if (single && !single.includes('\n')) {
    const diagnostic = /echo\s+(['"])([\s\S]*?)\1\s*>&2/.exec(single)
    if (diagnostic) { table['!'] = diagnostic[2]!; return table }
    const echoed = /echo\s+(['"])([\s\S]*?)\1/.exec(single)
    if (echoed) { table['*'] = echoed[2]!; return table }
    return table
  }
  // Otherwise each branch of the case is one line: a pattern, then `)`, then the action, then `;;`.
  for (const line of body.split('\n')) {
    const branch = /^\s*(.*?)\)\s*(.*?)\s*;;\s*$/.exec(line)
    if (!branch) continue
    const pattern = branch[1]!.trim()
    const action = branch[2] ?? ''
    if (pattern === '*') {
      const diagnostic = /echo\s+(['"])([\s\S]*?)\1\s*>&2/.exec(action)?.[2]
      if (diagnostic !== undefined) table['!'] = diagnostic
      continue
    }
    const echoed = /echo\s+(['"])([\s\S]*?)\1/.exec(action)?.[2]
    if (echoed === undefined) continue
    // A pattern is quoted parts and `*` wildcards: "api repos/acme/"* --jq {…}
    const parts = [...pattern.matchAll(/"([^"]*)"|(\*)/g)]
    table[parts.map(part => part[1] !== undefined ? part[1]! : '*').join('')] = echoed
  }
  return table
}

/**
 * A stand-in CLI. POSIX gets the shell script the suite wrote; Windows gets a `.cmd` that runs the Node
 * stand-in with the answers the shell script's cases would give, because a batch file cannot echo JSON
 * with quotes in it.
 */
const program = (file: string, body = ''): string => {
  if (process.platform !== 'win32') { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
  // The answers travel in a file: a batch file cannot carry JSON with quotes in an environment variable.
  // The file is named after the stand-in's full path: two stand-ins may share a base name (the worker-bin
  // directory holds a stale one), and each carries its own answers.
  const answersFile = join(dir, `answers-${basename(file)}-${hashOf(file)}.json`)
  writeFileSync(answersFile, JSON.stringify(answersOf(body)), 'utf8')
  const batch = `${file}.cmd`
  writeFileSync(batch, `@echo off\r\nset "FAKE_CLI_ANSWERS_FILE=${answersFile}"\r\n"${process.execPath}" "${join(__dirname, 'fixtures', 'fake-cli.mjs')}" %*\r\n`, 'utf8')
  chmodSync(batch, 0o755)
  return batch
}
/** The answers the Node stand-in returns, keyed by the command's arguments. */
let cliAnswers: Record<string, string> = {}
/** Fake gh CLI signed in as `login` with configurable push access to acme/widgets (including its former name acme/gadgets). */
const gh = (file: string, login: string, push = true): string =>
  program(file, `case "$*" in\n  "api user") echo '{"login":"${login}","id":7}' ;;\n  "api repos/acme/"*" --jq {name: .full_name, push: .permissions.push}") echo '{"name":"acme/widgets","push":${push}}' ;;\n  *) exit 1 ;;\nesac`)
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  program(join(dir, 'bin', 'lark-cli'), `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`)
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** The deployment the probe's commands run under. */
const deployment = () => ({ stateDir: dir, repository: 'acme/widgets', github: { cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: 'x' }, promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 20000, feishu: { cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'feishu' as const, botId: 'ou_bot', name: 'B' } })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. */
const probe: Probe = async argv => {
  // The probe runs the stand-in through the production `Commands.run`, which spawns a `.cmd` through the
  // platform's shell and keeps the process environment with the worker's PATH over it.
  const environment: Record<string, string | undefined> = { PATH: path, HOME: dir }
  // Windows has no `env`: an `env KEY=VALUE …` prefix carries its assignments in the child's environment.
  let index = 0
  if (process.platform === 'win32' && argv[0] === 'env') {
    index = 1
    for (; index < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index]!); index++) {
      const [key, value] = argv[index]!.split('=', 2)
      if (key) environment[key] = value ?? ''
    }
  }
  const commands = new Commands(() => ({ ...machine(), ...deployment() } as never), environment, new AbortController().signal)
  return commands.run(argv[index]!, argv.slice(index + 1))
}
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })
/** The path of a stand-in CLI, which carries the platform's extension on Windows. */
const cliPath = (dir: string, name: string) => join(dir, 'bin', process.platform === 'win32' ? `${name}.cmd` : name)
/** A short, stable name for a path, so two stand-ins that share a base name get different answer files. */
const hashOf = (text: string): string => [...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) | 0, 0).toString(36)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(process.platform === 'win32' ? ';' : ':')
  gh(join(dir, 'bin', 'gh'), 'Agent-Bot')
  lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } })
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  program(join(dir, 'state', 'worker-bin', 'gh'))
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
  await exec('git', ['init', '-q', join(dir, 'widgets')], { env: gitEnv() })
  await exec('git', ['-C', join(dir, 'widgets'), 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { env: gitEnv() })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now on the GitHub Source), repositoryPath (now in the prepare command of the Execution settings), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup', () => {
  it('reads the repository from the GitHub Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets', github: { cli: cliPath(dir, 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' } })
    expect(deployment.github).toEqual({ cli: cliPath(dir, 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    expect(deployment).not.toHaveProperty('feishu')
    // A renamed repository is still resolved by its old name; notifications carry GitHub's current full_name.
    expect((await resolveDeployment(machine(), { repository: 'acme/gadgets', cli: 'gh' }, probe, path)).repository).toBe('acme/widgets')
  })
  it('names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, github: unknown) =>
      expect(resolveDeployment(machine(), github, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repository = 'acme/widgets'
    await needs('github', 'repositoryUnset', {}, { cli: 'gh' })
    await needs('github', 'agentCliUnset', {}, { repository })
    await needs('github', 'agentCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { repository, cli: join(dir, 'missing') })
    await needs('github', 'agentCliMissing', { output: 'bin/gh must be a command name or an absolute path' }, { repository, cli: 'bin/gh' })
    await needs('github', 'agentCliSignedOut', {}, { repository, cli: program(join(dir, 'bin', 'gh-broken'), 'exit 1') })
    await needs('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }, { repository, cli: gh(join(dir, 'bin', 'gh-reader'), 'Agent-Bot', false) })
    // Signed in, but the account cannot read the repository, or the CLI names no account.
    const unreadable = program(join(dir, 'bin', 'gh-outsider'),
      `case "$*" in\n  "api user") echo '{"login":"Agent-Bot","id":7}' ;;\n  *) echo 'HTTP 404' >&2; exit 1 ;;\nesac`)
    const output = expect.stringContaining('HTTP 404') as unknown
    await needs('github', 'repositoryUnreadable', { account: 'Agent-Bot', repository: 'acme/widgets', output }, { repository, cli: unreadable })
    await needs('github', 'agentCliNoAccount', {}, { repository, cli: program(join(dir, 'bin', 'gh-anonymous'), `echo '{}'`) })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: cliPath(dir, 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    lark({ identities: { bot: { status: 'ready' } } })
    await refuses('feishuNoApp')
    lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } })
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off')
    await refuses('feishuUserIdentity', { mode: 'off' })
    lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} })
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
})
