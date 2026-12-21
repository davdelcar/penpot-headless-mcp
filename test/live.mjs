import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { request } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { pluginResult } from '../session.mjs';

const config = JSON.parse(await readFile(new URL('../secrets/config.json', import.meta.url), 'utf8'));
const base = `http://127.0.0.1:${config.port}`;
const token = new URL(config.upstreamMcpUrl).searchParams.get('userToken');
assert.equal((await fetch(base + '/mcp', { method: 'POST', body: '{}' })).status, 401);
const client = new Client({ name: 'headless-live-verification', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
}));
const api = await request.newContext({ storageState: config.statePath });
const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
const execute = async code => pluginResult(await call('execute_code', { code }));
async function rpc(name, data) {
  const response = await api.post(config.origin + '/api/rpc/command/' + name, { data, headers: { accept: 'application/json' } });
  assert.equal(response.status(), 200);
  return response.json();
}
try {
  const tools = (await client.listTools()).tools.map(t => t.name);
  for (const name of ['execute_code', 'export_shape', 'headless_status', 'headless_open_file', 'headless_restart']) assert.ok(tools.includes(name));
  const profile = await rpc('get-profile', {});
  const file = await rpc('create-file', { name: 'Headless MCP — Verificación ' + new Date().toISOString(), projectId: profile.defaultProjectId });
  const opened = await call('headless_open_file', { fileId: file.id });
  assert.ok(!opened.isError, JSON.stringify(opened));
  const created = await execute(`
    const board = penpot.createBoard(); board.name = 'Headless verification'; board.resize(480,240);
    board.fills = [{fillColor:'#FFFFFF',fillOpacity:1}];
    const rectangle = penpot.createRectangle(); rectangle.name='Saved rectangle'; rectangle.resize(100,80);
    board.appendChild(rectangle); rectangle.x=32; rectangle.y=80; rectangle.fills=[{fillColor:'#227A66',fillOpacity:1}];
    const text = penpot.createText('Chromium headless: edición y guardado verificados'); text.name='Saved text';
    text.fontSize='20'; text.resize(410,55); board.appendChild(text); text.x=32; text.y=20;
    text.fills=[{fillColor:'#18211D',fillOpacity:1}];
    storage.verificationSentinel='ephemeral';
    await penpot.waitForLayoutUpdate(30000);
    return {boardId:board.id,rectangleId:rectangle.id,textId:text.id,fileId:penpot.currentFile.id};
  `);
  assert.equal(created.fileId, file.id);
  const exported = await call('export_shape', { shapeId: created.boardId, format: 'png' });
  assert.ok(!exported.isError, 'PNG export succeeds');
  const image = exported.content.find(c => c.type === 'image');
  assert.ok(image?.data);
  const bytes = Buffer.from(image.data, 'base64');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const output = new URL('../output/playwright/', import.meta.url);
  await mkdir(output, { recursive: true });
  await writeFile(new URL('headless-verification.png', output), bytes);
  assert.ok(!(await call('headless_restart')).isError, 'browser restarts');
  const reopened = await execute(`return {fileId:penpot.currentFile.id,
    rectangle:penpotUtils.findShapeById('${created.rectangleId}')?.name,
    text:penpotUtils.findShapeById('${created.textId}')?.characters,
    sentinel:storage.verificationSentinel ?? null};`);
  assert.equal(reopened.fileId, file.id);
  assert.equal(reopened.rectangle, 'Saved rectangle');
  assert.match(reopened.text, /Chromium headless/);
  assert.equal(reopened.sentinel, null, 'plugin context recreated after restart');
  const saved = await rpc('get-file', { id: file.id });
  assert.ok(saved.revn > file.revn, 'backend revision advanced');
  const invalid = await call('headless_open_file', { fileId: 'invalid' });
  assert.ok(invalid.isError);
  assert.equal((await execute('return {fileId:penpot.currentFile.id};')).fileId, file.id);
  const other = await rpc('create-file', { name: 'Headless MCP — Cambio de documento', projectId: profile.defaultProjectId });
  assert.ok(!(await call('headless_open_file', { fileId: other.id })).isError);
  assert.equal((await execute('return {fileId:penpot.currentFile.id};')).fileId, other.id);
  assert.ok(!(await call('headless_open_file', { fileId: file.id })).isError);
  const failure = await call('execute_code', { code: "const r=penpot.createRectangle();r.name='Partial operation persisted once';throw new Error('Intentional verification failure');" });
  assert.ok(failure.isError, 'plugin failure must reach the client');
  assert.match(failure.content[0].text, /removed 1 shape/, 'failed code reports the rollback');
  assert.ok(!(await call('headless_restart')).isError);
  const partial = await execute("return {count:penpotUtils.findShapes(s=>s.name==='Partial operation persisted once').length};");
  assert.equal(partial.count, 0, 'shapes created by failed code are rolled back and never replayed');
  const status = JSON.parse((await call('headless_status')).content[0].text);
  const publicOrigin = new URL(config.publicUri ?? config.origin).origin;
  assert.ok(status.link?.startsWith(publicOrigin + '/#/workspace?'), 'status links to the public address');
  const activity = await (await fetch(base + '/activity')).json();
  assert.equal(activity.busy, false); assert.equal(activity.file?.id, file.id);
  assert.match(await (await fetch(base + '/activity.js')).text(), /Un agente está editando este archivo/);
  const report = { verifiedAt: new Date().toISOString(), fileId: file.id, pageId: (await execute('return {pageId:penpot.currentPage.id};')).pageId,
    revision: (await rpc('get-file', { id: file.id })).revn, tools,
    checks: ['authentication', 'real MCP edit', 'PNG export', 'backend save', 'browser restart and reopen', 'invalid target rejection', 'document switch', 'failed code rolled back without replay', 'public link', 'activity endpoint'] };
  await writeFile(new URL('../output/verification.json', import.meta.url), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await client.close(); await api.dispose(); }
