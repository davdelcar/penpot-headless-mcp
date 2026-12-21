import test from 'node:test';
import assert from 'node:assert/strict';
import { OnDemandLifecycle } from '../lifecycle.mjs';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('discovery stays idle, concurrent calls start once, and calls do not extend the lease', async () => {
  let starts = 0, stops = 0;
  const lifecycle = new OnDemandLifecycle({ start: async () => { starts++; }, stop: async () => { stops++; }, ttlMs: 100 });
  assert.equal(lifecycle.status().running, false);
  await lifecycle.whileRunning(() => assert.fail('idle watchdog must not run'));
  assert.equal(starts, 0);
  await Promise.all([lifecycle.run(() => 1), lifecycle.run(() => 2)]);
  const expires = lifecycle.status().expiresAt;
  await delay(30);
  await lifecycle.run(() => 3);
  assert.equal(lifecycle.status().expiresAt, expires);
  assert.equal(starts, 1);
  await delay(100);
  assert.equal(stops, 1);
  assert.equal(lifecycle.status().running, false);
  await lifecycle.run(() => 4);
  assert.equal(starts, 2);
  await lifecycle.stop();
});

test('expiry waits for an in-flight operation before saving and stopping', async () => {
  const events = [];
  const lifecycle = new OnDemandLifecycle({ start: async () => {}, stop: async () => { events.push('stop'); }, ttlMs: 20 });
  await lifecycle.run(async () => { await delay(60); events.push('saved'); });
  await delay(20);
  assert.deepEqual(events, ['saved', 'stop']);
});

test('failed startup is cleaned up and can be retried', async () => {
  let attempts = 0, stops = 0;
  const lifecycle = new OnDemandLifecycle({ start: async () => { if (++attempts === 1) throw new Error('failed'); }, stop: async () => { stops++; } });
  await assert.rejects(lifecycle.run(() => {}), /failed/);
  assert.equal(lifecycle.status().running, false);
  assert.equal(stops, 1);
  await lifecycle.run(() => {});
  assert.equal(attempts, 2);
  await lifecycle.stop();
});


test('an old queued expiry cannot stop a new lease', async () => {
  let starts = 0, stops = 0;
  const lifecycle = new OnDemandLifecycle({ start: async () => { starts++; }, stop: async () => { stops++; }, ttlMs: 80 });
  const first = lifecycle.run(() => delay(110));
  const second = lifecycle.run(() => {});
  await Promise.all([first, second]);
  await delay(10);
  assert.equal(starts, 2);
  assert.equal(stops, 1);
  assert.equal(lifecycle.status().running, true);
  await lifecycle.stop();
});
