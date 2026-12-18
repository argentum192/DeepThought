import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/app/task.js';
import {
  createSettingsStore,
  validateSettings,
  SETTINGS_KEY,
} from '../src/persistence/settings.js';
import { createCredentialStore } from '../src/persistence/credentials.js';

test('settings read only the current namespace and never rewrite teacher rules', async () => {
  const reads = [];
  const storage = {
    get: async (key) => {
      reads.push(key);
      return { [SETTINGS_KEY]: { rubric: '保留教师原文' } };
    },
  };
  const settings = await createSettingsStore(storage).load();
  assert.deepEqual(reads, [SETTINGS_KEY]);
  assert.equal(settings.rubric, '保留教师原文');
  assert.equal(settings.question, DEFAULTS.question);
  for (const value of [
    { limit: -1 },
    { limit: 1.5 },
    { limit: 10001 },
    { threshold: NaN },
    { reviewThreshold: 0.1 },
    { rubric: ' ' },
    { mode: 'other' },
    { reportCropped: 'true' },
    { autoTrustHighReview: 'true' },
    { pointComparisonEnabled: 'false' },
    { compareOnPreview: 1 },
    { requireReviewForNonDecision: 'true' },
    { defaultImageZoom: 3 },
    { precedentMode: 'auto' },
    { precedentImageLimit: -1 },
    { precedentImageLimit: 4 },
  ])
    assert.throws(() => validateSettings({ ...DEFAULTS, ...value }));
  const fastSettings = validateSettings({
    ...DEFAULTS,
    mode: 'FAST',
    autoTrustHighReview: true,
  });
  assert.equal(fastSettings.mode, 'FAST');
  assert.equal(fastSettings.autoTrustHighReview, true);
});

test('credential import is atomic and rejects retired and unknown fields', async () => {
  const data = { geminiCredential: 'original' };
  const store = createCredentialStore({
    get: async () => ({ ...data }),
    set: async (value) => Object.assign(data, value),
    remove: async (key) => delete data[key],
  });
  for (const body of [
    'DECISIONS_API_KEY=new\nHYDROGEN_API_KEY=old',
    'DECISIONS_API_KEY=new\nCARBON_API_KEY=old',
    'DECISIONS_API_KEY=new\nOTHER=unknown',
  ]) {
    await assert.rejects(store.importFile({ size: 100, text: async () => body }), /仅接受/);
    assert.equal(await store.read(), 'original');
  }
  await store.importFile({ size: 30, text: async () => 'DECISIONS_API_KEY=new' });
  assert.equal(await store.require(), 'new');
  await store.clear();
  await assert.rejects(store.require(), /导入/);
});
