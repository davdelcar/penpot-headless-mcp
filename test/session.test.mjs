import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialQueue, pluginResult, normalizeToolResult } from '../session.mjs';

test('a failed operation does not poison or overtake the navigation queue', async () => {
  const queue = new SerialQueue();
  const events = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const edit = queue.run(async () => { events.push('edit'); await gate; events.push('saved'); });
  const failed = queue.run(async () => { events.push('failure'); throw new Error('expected'); });
  const reopen = queue.run(async () => { events.push('open'); });
  await Promise.resolve();
  assert.deepEqual(events, ['edit']);
  release();
  await edit;
  await assert.rejects(failed, /expected/);
  await reopen;
  assert.deepEqual(events, ['edit', 'saved', 'failure', 'open']);
});

test('plugin errors cannot be mistaken for successful readiness', () => {
  assert.throws(() => pluginResult({ isError: true, content: [{ type: 'text', text: 'not connected' }] }), /rejected/);
  assert.equal(pluginResult({ content: [{ type: 'text', text: '{"result":{"fileId":"expected"},"log":""}' }] }).fileId, 'expected');
});

test('upstream text-only failures are reported as MCP errors', () => {
  const response = { content: [{ type: 'text', text: 'Tool execution failed: Error handling task: intentional failure' }] };
  assert.equal(normalizeToolResult(response).isError, true);
  assert.throws(() => pluginResult(response), /rejected/);
});
