import assert from 'node:assert/strict';
import test from 'node:test';
import { OwnedTransactionLock, withOwnedTransactionLock } from '../dist/transaction-lock.js';

test('a thrown RPC operation releases its lease so recovery can acquire it next', async () => {
  const lock = new OwnedTransactionLock({ ttlMs: 900_000 });
  await assert.rejects(
    withOwnedTransactionLock(lock, 'inference', async () => {
      throw new Error('RPC probe timed out after 15000 ms');
    }),
    /RPC probe timed out/,
  );
  const recoveryLease = lock.tryAcquire('recovery');
  assert.ok(recoveryLease);
  assert.equal(lock.release(recoveryLease.token), true);
});

test('the next acquire reclaims a lease older than its TTL, and an old owner cannot release the new lease', () => {
  let now = 1_000;
  const lock = new OwnedTransactionLock({ ttlMs: 600_000, now: () => now, pid: 123, isPidAlive: () => true, onStale: () => {} });
  const oldLease = lock.tryAcquire('inference');
  assert.ok(oldLease);
  now += 600_001;
  const newLease = lock.tryAcquire('recovery');
  assert.ok(newLease);
  assert.notEqual(newLease.token, oldLease.token);
  assert.equal(lock.release(oldLease.token), false);
  assert.equal(lock.owns(newLease.token), true);
});

test('a dead owner PID is reclaimed before the TTL', () => {
  let alive = true;
  const lock = new OwnedTransactionLock({ ttlMs: 900_000, pid: 123, isPidAlive: () => alive, onStale: () => {} });
  const lease = lock.tryAcquire('inference');
  assert.ok(lease);
  alive = false;
  assert.equal(lock.isHeld(), false);
  assert.ok(lock.tryAcquire('recovery'));
});
