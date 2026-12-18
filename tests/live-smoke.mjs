// Explicit opt-in: sends only the two teacher-provided handwriting fixtures to Google.
// Usage: node tests/live-smoke.mjs <path-to-env>
import { readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from '../src/persistence/env.js';
import { TASK, DEFAULTS } from '../src/app/task.js';
import { createGeminiProviders } from '../src/adapters/models/gemini/providers.js';
const providers = createGeminiProviders({ task: TASK });
if (!process.argv[2]) throw new Error('Provide an env file path to run the paid API smoke test');
const keys = parseEnv(await readFile(process.argv[2], 'utf8'));
const jobs = [];
for (const n of [1, 2]) {
  const image =
    'data:image/png;base64,' +
    (await readFile(new URL(`fixtures/handwritten-${n}.png`, import.meta.url))).toString('base64');
  for (const [model, call, key] of [
    ['Decisions', providers.decision.grade, keys.DECISIONS_API_KEY],
    ['Hydrogen', providers.review.grade, keys.DECISIONS_API_KEY],
    ['Carbon', providers.carbon.grade, keys.DECISIONS_API_KEY],
  ]) {
    jobs.push(
      (async () => {
        try {
          const r = await call(image, DEFAULTS, key);
          const result = {
            sample: n,
            model,
            score: r.score,
            confidence: r.confidence,
            reason: r.reason,
            elapsedMs: r.elapsedMs,
          };
          console.log(JSON.stringify(result));
          return result;
        } catch (e) {
          const result = {
            sample: n,
            model,
            error:
              e.name === 'TimeoutError'
                ? 'timeout'
                : String(e.message).replace(/(?:AIza|AQ\.)[\w.-]+/g, '[redacted]'),
          };
          console.log(JSON.stringify(result));
          return result;
        }
      })(),
    );
  }
}
const results = await Promise.all(jobs);
await writeFile(
  new URL('live-results.json', import.meta.url),
  JSON.stringify({ provider: 'AI Studio', time: new Date().toISOString(), results }, null, 2),
);
if (results.some((r) => r.error || r.score !== 3)) process.exitCode = 1;
