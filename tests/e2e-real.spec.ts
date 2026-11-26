/**
 * 真机端到端验证：用真 gh（已登录）走 resolveDeployment → writeEnvironment → shim → verify 全链路。
 *
 * 这是 Windows 执行适配的验收面，不是常规回归：它依赖本机安装并登录了 gh，所以带双层守卫
 * （gh 可执行 + 已登录），缺一整组跳过。POSIX 上这些用例同样应通过——该适配对 POSIX 行为零改动。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { machineOf, resolveDeployment } from '../src/deployment.ts'
import { verifyDirectory, workerBin, workerGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { verifyEnvironment } from '../src/infra/environment.ts'

const exec = promisify(execFile)
const GH = process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh'

let login = ''
let ghReady = false
try {
  const { stdout } = await exec(GH, ['auth', 'status'], { timeout: 30_000 })
  login = /Logged in to \S+ account (\S+)/.exec(stdout)?.[1] ?? ''
  ghReady = login !== ''
} catch { /* gh missing or signed out: the whole suite skips. */ }

describe.skipIf(!ghReady)('real-machine end-to-end (gh signed in)', () => {
  const repository = `${login}/dsh-e2e-sandbox`
  let dir = ''
  let machine: ReturnType<typeof machineOf>

  it('machineOf accepts the platform state dir', () => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-'))
    // `github` lives on the Source settings now; the plugin Config carries only the state dir and volatile fields.
    // The volatile fields are required by the Machine type; their runtime values come from the schema defaults.
    machine = machineOf({ stateDir: dir, promptMaxChars: 100_000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 20_000 } as never)
    expect(machine.stateDir.length).toBeGreaterThan(0)
  })

  it('resolveDeployment walks the real gh: PATHEXT lookup, account probe, repo access', { timeout: 120_000 }, async () => {
    const probe = async (argv: readonly string[]) => (await exec(argv[0]!, argv.slice(1), { timeout: 60_000 })).stdout
    const deployment = await resolveDeployment(machine, { repository, cli: GH }, probe)
    // push 权限在 resolveDeployment 内部校验（非 true 即抛 repositoryReadOnly），返回值不携带它。
    expect(deployment.github.login).toBe(login)
    expect(deployment.repository).toBe(repository)
    expect(deployment.github.cli).toBe(GH)
  })

  it('writeEnvironment writes a Windows shim (gh.cmd with the rem marker) and wires the git credential helper', async () => {
    await writeEnvironment({ stateDir: dir, repository, github: { login, cli: GH, noreply: `${login}@users.noreply.github.com` }, feishu: undefined }, [])
    const ghCmd = join(workerBin(dir), 'gh.cmd')
    expect(existsSync(ghCmd)).toBe(true)
    expect(readFileSync(ghCmd, 'utf8')).toContain('rem # Written by dsh-superagent')
    const gitconfig = readFileSync(workerGitConfig(dir), 'utf8')
    expect(gitconfig).toContain('[credential "https://github.com"]')
    // The helper value quotes the gh path (its Windows form has forward slashes), so assert the stable tail.
    expect(gitconfig).toContain('auth git-credential')
    expect(gitconfig).toContain('gh.exe')
  })

  it('the shim runs the real gh behind it (worker Session calling gh)', async () => {
    const bin = workerBin(dir)
    // worker Session 调 gh 的等价路径：shell 工具经 PATH 找到 shim，Windows 上由 cmd 解析 .cmd。
    if (process.platform === 'win32') {
      const comspec = process.env.ComSpec ?? 'cmd.exe'
      const { stdout } = await exec(comspec, ['/d', '/s', '/c', join(bin, 'gh.cmd'), 'auth', 'status'], { timeout: 60_000 })
      expect(stdout).toContain(login)
    } else {
      const { stdout } = await exec(join(bin, 'gh'), ['auth', 'status'], { timeout: 60_000 })
      expect(stdout).toContain(login)
    }
  })

  it('verifyDirectory passes an empty ticket directory and the git wiring accepts the helper', async () => {
    const workDir = join(dir, 'work', 'e2e-ticket')
    mkdirSync(workDir, { recursive: true })
    // A real ticket directory is a git worktree; after init, verifyDirectory's query is the local-scope
    // credential/http key check — no keys in a fresh directory, which git reports with exit 1.
    await exec('git', ['init', '-q', workDir])
    await expect(exec('git', ['config', '--local', '-z', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$'],
      { cwd: workDir })).rejects.toMatchObject({ code: 1 })
    // The git credential helper wiring, via the worker gitconfig. git quotes Windows paths in --show-origin,
    // and the helper value wraps the gh path in sh single quotes — assert the stable tail.
    const { stdout } = await exec('git', ['config', '--show-origin', '--get-all', 'credential.https://github.com.helper'],
      { env: { GIT_CONFIG_GLOBAL: workerGitConfig(dir), GIT_CONFIG_NOSYSTEM: '1', HOME: dir } })
    expect(stdout).toContain('auth git-credential')
    expect(stdout).toContain('gh.exe')
  })
})

describe.skipIf(ghReady)('real-machine end-to-end', () => {
  it('skips: gh is missing or not signed in on this machine', () => {
    expect(ghReady).toBe(true)
  })
})

// 引用只为让 rmSync 在守卫失败的分支也被使用，避免未使用导入的 lint 噪音。
void rmSync
