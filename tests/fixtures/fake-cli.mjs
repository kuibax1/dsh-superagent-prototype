/**
 * A stand-in CLI for the deployment tests.
 *
 * The POSIX suite writes a shell script whose body is a `case "$*" in … esac` over the command's
 * arguments. This program answers the same commands from a table, so the Windows form needs no shell
 * quoting — a batch file cannot echo JSON with quotes in it.
 *
 * The table comes from `FAKE_CLI_ANSWERS_FILE`, a JSON file with one entry per command pattern:
 * `{"<pattern>": "<output>", "*": "<fallback output>", "!": "<diagnostic on stderr>"}`. A pattern may
 * hold the shell's `*` wildcard, which matches any text.
 */
import { readFileSync } from 'node:fs'

const file = process.env.FAKE_CLI_ANSWERS_FILE
const answers = file ? JSON.parse(readFileSync(file, 'utf8')) : {}
const key = process.argv.slice(2).join(' ')

/** The shell's pattern with `*` as any text, as a regular expression. */
const matches = (pattern, text) => {
  if (!pattern.includes('*')) return pattern === text
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${source}$`).test(text)
}

for (const [pattern, value] of Object.entries(answers)) {
  if (pattern === '*' || pattern === '!') continue
  if (matches(pattern, key)) { console.log(value); process.exit(0) }
}

// A stand-in that answers the same for every command carries it under `*`.
if (answers['*'] !== undefined) { console.log(answers['*']); process.exit(0) }

// A stand-in that fails carries its diagnostic under `!`, which the shell script writes to stderr.
if (answers['!'] !== undefined) { process.stderr.write(answers['!']); process.exit(1) }

process.exit(1)
