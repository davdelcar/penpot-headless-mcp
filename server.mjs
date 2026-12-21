import http from 'node:http';
import { OnDemandLifecycle } from './lifecycle.mjs';
import { startContainers, stopContainers } from './compose.mjs';
import { readFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { HeadlessSession } from './session.mjs';

const configPath = process.env.PENPOT_HEADLESS_CONFIG ?? fileURLToPath(new URL('./secrets/config.json', import.meta.url));
const config = JSON.parse(await readFile(configPath, 'utf8'));
const token = new URL(config.upstreamMcpUrl).searchParams.get('userToken');
let worker = new HeadlessSession(config, configPath);
const cachedTools = JSON.parse(await readFile(new URL('./tools-cache.json', import.meta.url), 'utf8'));
const activityScript = await readFile(new URL('./activity.js', import.meta.url), 'utf8');
const lifecycle = new OnDemandLifecycle({
  async start() {
    console.log('Starting Penpot on demand (24 hour lease)');
    await startContainers(config);
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(new URL('/api/rpc/command/get-profile', config.origin), { signal: AbortSignal.timeout(5000) });
        if (response.status === 200 || response.status === 401) return;
      } catch { /* Backend is still starting. */ }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('Penpot backend did not become available');
  },
  async stop() {
    try { await worker.close(); }
    finally {
      worker = new HeadlessSession(config, configPath);
      await stopContainers(config);
    }
    console.log('Penpot containers and Chromium stopped');
  },
  onError: () => console.error('Penpot automatic shutdown failed; inspect service status'),
});
const transports = new Map();
const servers = new Map();
const tools = [
  { name: 'headless_start', description: 'Starts Penpot containers and Chromium headless on demand for a maximum of 24 hours.', inputSchema: { type: 'object', properties: {} } },
  { name: 'headless_stop', description: 'Saves pending edits and stops Chromium and all Penpot containers. The MCP gateway remains available.', inputSchema: { type: 'object', properties: {} } },
  { name: 'headless_status', description: 'Returns headless browser health, the active document (with its team) and `link`, the public address to give people for it.', inputSchema: { type: 'object', properties: {} } },
  { name: 'headless_open_file', description: 'Saves pending edits and opens a Penpot file in the headless editor. All subsequent operations target this file. Selection and plugin storage reset on navigation.',
    inputSchema: { type: 'object', properties: { fileId: { type: 'string', format: 'uuid' }, pageId: { type: 'string', format: 'uuid' } }, required: ['fileId'] } },
  { name: 'headless_restart', description: 'Saves edits and restarts Chromium headless, reopening the same document.', inputSchema: { type: 'object', properties: {} } },
];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

async function createServer() {
  const server = new Server({ name: 'penpot-headless', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: [...cachedTools, ...tools] };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if (params.name === 'headless_status') return text({ ...worker.status(), ...lifecycle.status() });
      if (params.name === 'headless_stop') { await lifecycle.stop(); return text({ ...worker.status(), ...lifecycle.status() }); }
      return await lifecycle.run(async () => {
      if (params.name === 'headless_start') { await worker.queue.run(() => worker.ensure()); return text({ ...worker.status(), ...lifecycle.status() }); }
      if (params.name === 'headless_restart') return text(await worker.restart());
      if (params.name === 'headless_open_file') {
        const { fileId, pageId } = params.arguments ?? {};
        if (!uuid.test(fileId ?? '') || (pageId && !uuid.test(pageId))) throw new Error('Invalid file or page UUID');
        return text(await worker.openFile(fileId, pageId));
      }
      return await worker.call(params.name, params.arguments ?? {});
      });
    } catch (error) {
      // No raw URLs, cookies, upstream stack traces or code in service logs.
      const message = error.message.replaceAll(config.upstreamMcpUrl, '[upstream]').replaceAll(token, '[redacted]');
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });
  let sessionId;
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID,
    onsessioninitialized: id => { sessionId = id; transports.set(id, transport); servers.set(id, server); },
  });
  transport.onclose = () => { transports.delete(sessionId); servers.delete(sessionId); };
  await server.connect(transport);
  return transport;
}

function authorized(req, url) {
  const supplied = req.headers.authorization?.replace(/^Bearer /, '') ?? url.searchParams.get('userToken') ?? '';
  return Buffer.byteLength(supplied) === Buffer.byteLength(token) && timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
}

const service = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  // Token-free endpoints for the activity indicator shown to people (activity.js).
  if (url.pathname === '/activity') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(worker.publicActivity()));
  }
  if (url.pathname === '/activity.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=300' });
    return res.end(activityScript);
  }
  if (url.pathname === '/health') {
    res.writeHead(worker.status().ready ? 200 : 503, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(worker.status()));
  }
  if (url.pathname !== '/mcp') { res.writeHead(404); return res.end(); }
  if (!authorized(req, url)) { res.writeHead(401); return res.end(); }
  try {
    let transport = transports.get(req.headers['mcp-session-id']);
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (Buffer.byteLength(raw) > 2 * 1024 * 1024) { res.writeHead(413); return res.end(); }
      }
      const body = JSON.parse(raw);
      if (!transport && body.method === 'initialize') transport = await createServer();
      if (!transport) { res.writeHead(404); return res.end(); }
      await transport.handleRequest(req, res, body);
    } else if (transport) {
      await transport.handleRequest(req, res);
    } else { res.writeHead(404); res.end(); }
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});

service.listen(config.port, '127.0.0.1', () => console.log(`Headless MCP listening on 127.0.0.1:${config.port}`));
let recoveryRunning = false;
async function recover() {
  if (recoveryRunning) return;
  recoveryRunning = true;
  try {
    await lifecycle.whileRunning(() => worker.queue.run(async () => {
      await worker.ensure();
      await worker.checkBrowserIdentity();
      await worker.saveState();
    }));
  } catch (error) {
    worker.ready = false;
    const message = error.message.replaceAll(token, '[redacted]').replaceAll(config.upstreamMcpUrl, '[upstream]');
    console.error('Headless recovery:', message);
    if (worker.page && !worker.page.isClosed()) {
      await mkdir(new URL('./output/playwright/', import.meta.url), { recursive: true });
      await worker.page.screenshot({ path: fileURLToPath(new URL('./output/playwright/startup.png', import.meta.url)) }).catch(() => {});
    }
  } finally { recoveryRunning = false; }
}
// Remain idle until a tool call explicitly starts Penpot.
const watchdog = setInterval(recover, 20000);
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(watchdog);
  service.close();
  const deadline = setTimeout(() => process.exit(1), 70000);
  try {
    await lifecycle.stop();
    await Promise.all([...servers.values()].map(s => s.close()));
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) {
    console.error('Shutdown:', error.message.replaceAll(token, '[redacted]').replaceAll(config.upstreamMcpUrl, '[upstream]'));
    process.exit(1);
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGUSR1', async () => {
  if (worker.page && !worker.page.isClosed()) {
    await mkdir(new URL('./output/playwright/', import.meta.url), { recursive: true });
    await worker.page.screenshot({ path: fileURLToPath(new URL('./output/playwright/debug.png', import.meta.url)) });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(new URL('./output/playwright/debug.txt', import.meta.url), await worker.page.locator('body').innerText(), { mode: 0o600 });
  }
});
