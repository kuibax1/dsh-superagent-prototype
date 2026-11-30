// A stand-in CLI for the deployment tests: it answers the GitHub and Feishu commands the setup runs.
//
// The POSIX suite writes a shell script with a `case` per command; this program answers the same commands
// from a table, so the Windows form needs no shell quoting. `FAKE_CLI_ANSWERS_FILE` names a JSON file with
// the answers the caller prepared, keyed by the command's arguments.
import { readFileSync, appendFileSync } from 'node:fs'

const file = process.env.FAKE_CLI_ANSWERS_FILE
const answers = file ? JSON.parse(readFileSync(file, 'utf8')) : {}
const argv = process.argv.slice(2)
const key = argv.join(' ')
try { appendFileSync(process.env.FAKE_CLI_TRACE ?? 'fake-cli-trace.log', `key=${JSON.stringify(key)}\n`) } catch { /* the trace is a convenience */ }

const exact = answers[key]
if (exact !== undefined) { console.log(exact); process.exit(0) }

// A stand-in that answers the same for every command carries it under `*`.
if (answers['*'] !== undefined) { console.log(answers['*']); process.exit(0) }

// A stand-in that fails carries its diagnostic under `!`, which the shell script writes to stderr.
if (answers['!'] !== undefined) { process.stderr.write(answers['!']); process.exit(1) }

// The GitHub access query names the repository with the query's own flags; its answer is keyed by the
// repository and the flags, so a lookup of another repository does not match it.
for (const [pattern, value] of Object.entries(answers)) {
  if (!pattern.startsWith('api repos/')) continue
  // The answer's key names the repository after `api repos/`; a renamed repository of the same owner
  // resolves too, as the POSIX stand-in's glob does.
  const repository = pattern.slice('api repos/'.length).split(' ')[0]
  const owner = repository.split('/')[0]
  if (key.startsWith(`api repos/${owner}/`)) { console.log(value); process.exit(0) }
}

process.exit(1)
