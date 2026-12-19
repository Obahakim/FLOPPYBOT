import assert from 'node:assert/strict';
import test from 'node:test';
import { guardWalletSubmissionApi } from '../dist/roles.js';

const FLOP = 10n ** 18n;

function makeApi({ free = 10n * FLOP, fee = 1n * FLOP, delayMs = 20 } = {}) {
  let active = 0;
  let maxActive = 0;
  const submissions = [];
  const extrinsic = {
    paymentInfo: async () => ({ partialFee: { toString: () => fee.toString() } }),
    signAndSend: async (...args) => {
      const callback = args.at(-1);
      const options = args.at(-2);
      const nonce = options?.nonce;
      submissions.push({ nonce });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      callback({ status: { isFinalized: true } });
      active -= 1;
      return () => {};
    },
  };
  const api = {
    query: { system: { account: async () => ({ data: { free: { toString: () => free.toString() } } }) } },
    rpc: { system: { accountNextIndex: async () => ({ toString: () => '12' }) } },
    tx: { computeChannel: { timeout: () => extrinsic, openChannel: () => extrinsic } },
  };
  return { api, submissions, maxActive: () => maxActive };
}

test('slow or failed read-only preflight does not hold the shared signing lock', async () => {
  const { api } = makeApi();
  const guarded = guardWalletSubmissionApi(api, 'wallet', ['timeout'], 3n * FLOP);
  let finishPreflight;
  const slowPreflight = new Promise((resolve) => { finishPreflight = resolve; });

  const recovery = guarded.tx.computeChannel.timeout().signAndSend({ nonce: 0 }, () => {});
  await recovery;
  finishPreflight();
  await slowPreflight;

  await assert.rejects(Promise.reject(new Error('miner discovery failed')), /miner discovery failed/);
});

test('concurrent inference and recovery submissions cannot share a nonce or breach the fee reserve', async () => {
  const { api, submissions, maxActive } = makeApi({ free: 10n * FLOP });
  const guarded = guardWalletSubmissionApi(api, 'wallet', ['openChannel', 'timeout'], 3n * FLOP, { openChannel: 6n * FLOP });
  const inferenceSubmission = guarded.tx.computeChannel.openChannel().signAndSend({ nonce: 99 }, () => {});
  await assert.rejects(
    guarded.tx.computeChannel.timeout().signAndSend({ nonce: 99 }, () => {}),
    /handling another paid or recovery transaction/,
  );
  await inferenceSubmission;
  assert.equal(submissions[0].nonce, 12);
  assert.equal(maxActive(), 1);

  const lowBalance = makeApi({ free: 9n * FLOP });
  const lowBalanceGuarded = guardWalletSubmissionApi(lowBalance.api, 'wallet', ['openChannel'], 3n * FLOP, { openChannel: 6n * FLOP });
  await assert.rejects(
    lowBalanceGuarded.tx.computeChannel.openChannel().signAndSend({ nonce: 99 }, () => {}),
    /cannot cover estimated fee, .* reserve, and .* transaction spend/,
  );
});
