import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { pluginResult } from '../session.mjs';

const run = promisify(execFile);
const config = JSON.parse(await readFile(new URL('../secrets/config.json', import.meta.url)));
const expected = JSON.parse(await readFile(new URL('../output/verification.json', import.meta.url)));
const base = `http://127.0.0.1:${config.port}`;
const token = new URL(config.upstreamMcpUrl).searchParams.get('userToken');
async function ready() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(base + '/health');
      const status = await response.json();
      if (response.ok && status.ready) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Recovery exceeded 120 seconds');
}
async function verify() {
  console.log('Checking persisted document through MCP…');
  const client = new Client({ name: 'headless-recovery-verification', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  try {
    const result = pluginResult(await client.callTool({ name: 'execute_code', arguments: { code:
      "return {fileId:penpot.currentFile.id,rectangle:penpotUtils.findShapes(s=>s.name==='Saved rectangle').length,partial:penpotUtils.findShapes(s=>s.name==='Partial operation persisted once').length};",
    } }, undefined, { timeout: 180000 }));
    assert.equal(result.fileId, expected.fileId);
    assert.equal(result.rectangle, 1);
    assert.equal(result.partial, 0);
  } finally { await client.close(); }
}

await ready();
console.log('Initial service ready');
await verify();
await run('systemctl', ['--user', 'restart', 'penpot-headless.service']);
await ready();
await verify();
console.log('PASS: graceful systemd restart and saved document');

const servicePid = (await run('systemctl', ['--user', 'show', 'penpot-headless.service', '--property=MainPID', '--value'])).stdout.trim();
const children = (await readFile(`/proc/${servicePid}/task/${servicePid}/children`, 'utf8')).trim().split(/\s+/);
const browser = [];
for (const pid of children) {
  const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
  if (command.includes('chrome-headless-shell') && !command.includes('--type=')) browser.push(Number(pid));
}
assert.equal(browser.length, 1, 'identify only this service Chromium parent');
process.kill(browser[0], 'SIGKILL');
await new Promise(resolve => setTimeout(resolve, 1500));
await ready();
await verify();
console.log('PASS: Chromium crash recovery and saved document');

await run('docker', ['compose', '-f', new URL('../docker-compose.yaml', import.meta.url).pathname, 'restart', 'headless-upstream']);
// Force a real readiness operation; health may briefly retain its prior state.
await verify();
await ready();
await verify();
console.log('PASS: isolated upstream restart and transport reconnection');
await writeFile(new URL('../output/recovery-verification.json', import.meta.url), JSON.stringify({
  verifiedAt: new Date().toISOString(), fileId: expected.fileId,
  checks: ['graceful systemd restart', 'Chromium crash recovery', 'isolated upstream restart', 'persisted edits without replay'],
}, null, 2));
