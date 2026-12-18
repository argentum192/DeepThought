import test from 'node:test';
import assert from 'node:assert/strict';
import { apiError } from '../src/adapters/models/gemini/errors.js';
import { checkConnections, keyFingerprints } from '../src/adapters/models/gemini/diagnostics.js';
test('403 retains actionable reason and redacts secrets and URLs', async () => {
  const error = await apiError(
    {
      status: 403,
      json: async () => ({
        error: {
          status: 'PERMISSION_DENIED',
          message:
            'Access requires an eligible paid billing account. secret-value https://example.com/?key=secret-value',
          details: [{ reason: 'BILLING_DISABLED', metadata: { key: 'secret-value' } }],
        },
      }),
    },
    'Carbon',
    ['secret-value'],
  );
  assert.match(error.message, /付费结算账号/);
  assert.match(error.message, /BILLING_DISABLED/);
  assert(!error.message.includes('secret-value'));
  assert(!error.message.includes('example.com'));
});
test('non-JSON errors do not leak the raw body', async () => {
  const e = await apiError(
    {
      status: 403,
      json: async () => {
        throw new Error('secret');
      },
    },
    'Carbon',
  );
  assert.match(e.message, /403/);
  assert(!e.message.includes('secret'));
});
test('connection checks expose Carbon failure independently and do not submit answers', async () => {
  const keys = { DECISIONS_API_KEY: 'd' };
  const results = await checkConnections(keys, async (url, options) => {
    assert(!options.body.includes('inlineData'));
    assert.equal(options.credentials, 'omit');
    assert.equal(new URL(url).hostname, 'generativelanguage.googleapis.com');
    assert.equal(options.headers['x-goog-api-key'], 'd');
    return url.includes('carbon')
      ? {
          ok: false,
          status: 403,
          json: async () => ({
            error: {
              status: 'PERMISSION_DENIED',
              message: 'Access requires an eligible paid billing account in a supported region.',
            },
          }),
        }
      : { ok: true, status: 200 };
  });
  assert.match(results[0], /200/);
  assert.match(results[1], /200/);
  assert.match(results[2], /403/);
  const fingerprints = await keyFingerprints(keys);
  assert.equal(fingerprints.length, 1);
  assert.match(fingerprints[0], /^DECISIONS_API_KEY 指纹：/);
});
