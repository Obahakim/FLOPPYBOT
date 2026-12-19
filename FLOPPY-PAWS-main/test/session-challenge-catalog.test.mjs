import assert from 'node:assert/strict';
import test from 'node:test';
import { computeChannel } from '@flop-labs/sdk';
import { fetchCatalogOrRequireSession } from '../dist/session-challenge-catalog.js';

const endpoint = 'https://miner.example';

function response(status, headers = {}) {
  return new Response(JSON.stringify({ data: [] }), {
    status,
    headers: { 'content-type': 'application/json', ...Object.fromEntries(new Headers(headers)) },
  });
}

test('challenge-bearing catalog 401 is deferred for authenticated session handling', async () => {
  const result = await fetchCatalogOrRequireSession(
    endpoint,
    computeChannel.fetchCatalog,
    async () => response(401, { 'X-Flop-Session-Challenge': 'nonce' }),
  );
  assert.deepEqual(result, { sessionChallengeRequired: true });
});

test('catalog 401 without a challenge remains rejected', async () => {
  await assert.rejects(
    fetchCatalogOrRequireSession(endpoint, computeChannel.fetchCatalog, async () => response(401)),
    /HTTP 401/,
  );
});

test('other catalog HTTP errors remain rejected', async () => {
  for (const status of [403, 404, 500]) {
    await assert.rejects(
      fetchCatalogOrRequireSession(endpoint, computeChannel.fetchCatalog, async () => response(status, {
        'X-Flop-Session-Challenge': 'ignored unless status is 401',
      })),
      new RegExp(`HTTP ${status}`),
    );
  }
});

test('catalog network errors remain rejected', async () => {
  await assert.rejects(
    fetchCatalogOrRequireSession(endpoint, computeChannel.fetchCatalog, async () => {
      throw new TypeError('network unavailable');
    }),
    /could not read the live model catalog/,
  );
});
