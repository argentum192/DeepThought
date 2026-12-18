import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DEFAULTS } from '../src/app/task.js';
import { makeRequest } from '../src/adapters/models/gemini/decisions.js';
import { makeReviewRequest } from '../src/adapters/models/gemini/review.js';
import { createRoutingPolicy } from '../src/policy/routing.js';
import { TASK } from '../src/app/task.js';
import {
  defineTask,
  classIds,
  criteriaFor,
  pointsFor,
  allowsPoints,
} from '../src/domain/task-spec.js';
import { routingCases } from './task-contract-cases.mjs';

const baseline = JSON.parse(readFileSync(new URL('./contracts.json', import.meta.url), 'utf8'));
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const image = 'data:image/png;base64,YQ==';

test('existing request contracts are preserved for tasks without per-point reporting', () => {
  const task = defineTask({ ...TASK, scoringPoints: [] });
  const actual = {
    defaults: DEFAULTS,
    decision: makeRequest(task, image, DEFAULTS),
    hydrogen: makeReviewRequest(task, image, DEFAULTS),
    carbon: makeReviewRequest(task, image, DEFAULTS, { problemReview: true }),
  };
  for (const [key, value] of Object.entries(actual)) assert.equal(hash(value), baseline[key], key);
});

test('routing and zero exceptions preserve the verified behavior matrix', () => {
  assert.equal(hash(routingCases({ ...createRoutingPolicy(TASK), DEFAULTS })), baseline.routing);
});

test('grade mappings support unrelated identifiers, fractional scores and multi-digit scores', () => {
  const task = defineTask({
    ...TASK,
    grades: [
      { id: 'empty', points: 0, description: '零分' },
      { id: 'partial', points: 0.5, description: '半分' },
      { id: 'full', points: 10, description: '满分' },
    ],
    abstainId: 'unknown',
  });
  assert.deepEqual(classIds(task), ['empty', 'partial', 'full', 'unknown']);
  assert.equal(pointsFor(task, 'empty'), 0);
  assert.equal(pointsFor(task, 'partial'), 0.5);
  assert.equal(pointsFor(task, 'full'), 10);
  assert.equal(pointsFor(task, 'unknown'), null);
  assert.throws(() => pointsFor(task, 'score_0'));
  for (const score of [null, undefined, '10', NaN, Infinity, 3])
    assert.equal(allowsPoints(task, score), false);
  assert.equal(allowsPoints(task, 10), true);
  assert.equal(criteriaFor(task).full, '满分');
});

test('invalid task packs fail early and active rules cannot mutate during a run', () => {
  for (const override of [
    { id: '' },
    { version: '' },
    { question: '' },
    { rubric: '' },
    { grades: [] },
    { grades: [TASK.grades[0], TASK.grades[0]] },
    { grades: [{ ...TASK.grades[0], points: NaN }] },
    { grades: [{ ...TASK.grades[0], id: TASK.abstainId }] },
    { prompts: {} },
    { zeroBases: ['blank', 'blank'] },
    { zeroException: null },
  ])
    assert.throws(() => defineTask({ ...TASK, ...override }));
  assert.throws(() => {
    TASK.version = 'other';
  });
  assert.throws(() => {
    TASK.grades[0].points = 10;
  });
  assert.throws(() => {
    TASK.prompts.review = 'other';
  });
  const criteria = criteriaFor(TASK);
  criteria.score_0 = 'changed';
  assert.notEqual(criteriaFor(TASK).score_0, 'changed');
});

test('custom rubric is used verbatim without migration or appended rules', () => {
  const settings = { ...DEFAULTS, rubric: '教师自定义细则' };
  assert.equal(
    makeRequest(TASK, image, settings).input[0].text,
    `教师提供的题号：${settings.question}\n教师评分细则：教师自定义细则\n`,
  );
  assert.equal(
    makeReviewRequest(TASK, image, settings).contents[0].parts[0].text,
    `题号：${settings.question}\n评分细则：教师自定义细则`,
  );
  assert.equal(TASK.upgradeRubric, undefined);
  assert.equal(TASK.prepareSavedRubric, undefined);
});
