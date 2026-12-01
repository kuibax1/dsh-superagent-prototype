import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
// The suites that start real processes (the Feishu event consumer, the service script, the follow-up
// bursts) compete for the machine's resources when many files run at once, and the timing-sensitive
// cases then fail. Fewer workers keep those suites' timings, and one retry covers the remaining
// scheduling jitter.
export default defineConfig({ resolve: { dedupe: ['react', 'react-dom'] },
  test: { include: ['tests/**/*.spec.{ts,tsx}'], maxWorkers: 4, retry: 1 } })
