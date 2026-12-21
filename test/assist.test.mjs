import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapExecuteCode, augmentResult, workspaceLink, GATEWAY_NOTES } from '../assist.mjs';

const AsyncFunction = (async () => {}).constructor;

// Minimal stand-in for the plugin context: a flat page of shapes.
function fakePenpot(existing = []) {
  const shapes = [];
  const root = { id: 'root', type: 'board', children: [] };
  const add = (shape) => { shape.remove = () => shapes.splice(shapes.indexOf(shape), 1); shapes.push(shape); return shape; };
  add(root); existing.forEach(add);
  let n = 0;
  const penpot = {
    root, currentPage: { id: 'page-1' },
    createRectangle: () => add({ id: `new-${++n}`, type: 'rect', parent: root, height: 10, width: 10 }),
    waitForLayoutUpdate: async () => {},
  };
  const penpotUtils = { findShapes: (pred) => shapes.filter(pred) };
  const logs = [];
  const console = { warn: (...a) => logs.push(a.join(' ')), log: () => {} };
  return { penpot, penpotUtils, shapes, logs, console };
}
const run = (code, env) => new AsyncFunction('penpot', 'penpotUtils', 'console', wrapExecuteCode(code))(env.penpot, env.penpotUtils, env.console);

test('successful code returns its value and keeps its shapes', async () => {
  const env = fakePenpot([{ id: 'old', type: 'rect' }]);
  const value = await run('const r = penpot.createRectangle(); return { id: r.id };', env);
  assert.deepEqual(value, { id: 'new-1' });
  assert.deepEqual(env.shapes.map(s => s.id), ['root', 'old', 'new-1']);
});

test('failing code removes the shapes it created and says so', async () => {
  const env = fakePenpot([{ id: 'old', type: 'rect' }]);
  await assert.rejects(run("penpot.createRectangle(); penpot.createRectangle(); throw new Error('boom');", env),
    /boom \[gateway: removed 2 shape\(s\)/);
  assert.deepEqual(env.shapes.map(s => s.id), ['root', 'old']);
});

test('failing code that created nothing reports no removal', async () => {
  const env = fakePenpot();
  await assert.rejects(run("throw new Error('nope');", env), /nope \[gateway: no new shapes to remove\]/);
});

test('wrapping is idempotent and keeps code with a trailing comment working', async () => {
  const once = wrapExecuteCode('return 1 // trailing');
  assert.equal(wrapExecuteCode(once), once);
  assert.equal(await run('return 1 // trailing', fakePenpot()), 1);
});

test('auto-height stretch rows smaller than their content are reported in the log', async () => {
  const env = fakePenpot();
  env.shapes.push({ id: 'row', name: 'Gráficos', type: 'board', height: 0.01, width: 800,
    flex: { dir: 'row', alignItems: 'stretch', verticalSizing: 'auto' }, children: [{ height: 300, width: 200 }] });
  await run('return 1', env);
  assert.match(env.logs.join('\n'), /layout bug.*"Gráficos"/);
});

test('internal browser address is rewritten to the public one', () => {
  const result = augmentResult('execute_code', { content: [{ type: 'text', text: '{"href":"http://localhost:9001/#/workspace?file-id=x"}' }] },
    { origin: 'http://localhost:9001', publicUri: 'http://penpot.example.com' });
  assert.equal(result.content[0].text, '{"href":"http://penpot.example.com/#/workspace?file-id=x"}');
});

test('known Penpot errors get a hint and the overview gets the gateway notes', () => {
  const error = augmentResult('execute_code', { isError: true, content: [{ type: 'text', text: 'Cannot add property strokeWidthTop, object is not extensible' }] });
  assert.match(error.content[0].text, /\[gateway hint\].*1px Rectangle/);
  const overview = augmentResult('high_level_overview', { content: [{ type: 'text', text: 'Overview' }] });
  assert.equal(overview.content[0].text, 'Overview' + GATEWAY_NOTES);
});

test('workspace links use the public origin', () => {
  assert.equal(workspaceLink('http://penpot.example.com/', { fileId: 'f', teamId: 't' }), 'http://penpot.example.com/#/workspace?team-id=t&file-id=f');
  assert.equal(workspaceLink('http://penpot.example.com', null), null);
});
