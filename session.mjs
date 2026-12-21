import { chromium, request } from 'playwright';
import { writeFile, rename } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { wrapExecuteCode, augmentResult, workspaceLink } from './assist.mjs';

export class SerialQueue {
  tail = Promise.resolve();
  run(fn) {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
}

export function pluginResult(response) {
  response = normalizeToolResult(response);
  if (response.isError) throw new Error('Penpot MCP rejected the operation');
  const text = response.content?.find(item => item.type === 'text')?.text;
  const value = text ? JSON.parse(text) : {};
  if ('error' in value) throw new Error('Penpot plugin failed to execute the operation');
  return value.result;
}

export function normalizeToolResult(response) {
  // Penpot 2.18.1's Tool.execute catches failures into TextResponse, without
  // setting the MCP isError flag. Preserve the message but restore semantics.
  const failed = response.content?.some(item => item.type === 'text' && item.text.startsWith('Tool execution failed:'));
  return failed ? { ...response, isError: true } : response;
}

export class HeadlessSession {
  queue = new SerialQueue();
  browser = null;
  context = null;
  page = null;
  client = null;
  ready = false;
  stopping = false;
  saveRequests = new Set();
  saveFailed = false;
  // What the agent is doing right now, for the activity indicator.
  activity = { busy: false, tool: null, startedAt: null, endedAt: null };

  constructor(config, configPath) {
    this.config = config;
    this.configPath = configPath;
  }

  async persistConfig() {
    await writeFile(this.configPath + '.tmp', JSON.stringify(this.config, null, 2), { mode: 0o600 });
    await rename(this.configPath + '.tmp', this.configPath);
  }

  async connectClient() {
    if (this.client) return;
    const client = new Client({ name: 'penpot-headless-worker', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.config.upstreamMcpUrl)));
    this.client = client;
  }

  async rpc(command, data = {}) {
    const api = this.context?.request ?? await request.newContext({
      baseURL: this.config.origin, storageState: this.config.statePath,
    });
    try {
      const response = await api.post(`${this.config.origin}/api/rpc/command/${command}`, {
        data, headers: { accept: 'application/json', 'x-client': 'penpot-headless' },
      });
      if (!response.ok()) throw new Error(`Penpot RPC ${command} failed (${response.status()})`);
      return await response.json();
    } finally {
      if (!this.context) await api.dispose();
    }
  }

  async start() {
    this.stopping = false;
    if (!this.config.document) {
      const profile = await this.rpc('get-profile');
      if (profile.id !== this.config.profileId) throw new Error('Browser session belongs to a different profile');
      const file = await this.rpc('create-file', {
        name: 'Headless MCP — Prueba', projectId: profile.defaultProjectId,
      });
      this.config.document = { fileId: file.id, projectId: file.projectId, teamId: profile.defaultTeamId, teamName: await this.teamName(profile.defaultTeamId), name: file.name };
      await this.persistConfig();
    }
    await this.connectClient();
    if (this.browser?.isConnected() && this.page?.isClosed()) await this.browser.close();
    if (!this.browser?.isConnected()) {
      this.saveRequests.clear();
      this.browser = await chromium.launch({ headless: true,
        handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
        args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--enable-unsafe-swiftshader'],
      });
      this.browser.on('disconnected', () => { this.ready = false; });
      this.context = await this.browser.newContext({ storageState: this.config.statePath,
        viewport: { width: 1440, height: 1000 }, locale: 'en-US',
      });
      // Override only this context's MCP endpoint, leaving the production app
      // and all human browser sessions on their original upstream.
      await this.context.route(url => url.pathname === '/js/config.js', async route => {
        const response = await route.fetch();
        const body = await response.text();
        await route.fulfill({ response, body: body + '\nwindow.penpotMcpServerURI = ' + JSON.stringify(this.config.browserWebSocketUrl) + ';\n' });
      });
      // Penpot 2.20's WASM renderer never settles waitForLayoutUpdate after
      // text.resize() in headless Chromium. Use the SVG renderer in this
      // browser only; the stored profile preference is left untouched.
      await this.context.route(url => url.pathname.endsWith('/get-profile'), async route => {
        const response = await route.fetch();
        const body = await response.text();
        await route.fulfill({ response, body: body.replace('"~:renderer","~:wasm"', '"~:renderer","~:svg"') });
      });
      // When the browser reaches Penpot through a different address than its
      // public URI (e.g. http://localhost:9001 for a plain-HTTP install), the
      // backend still returns public URLs for assets and exports. Serve those
      // from the browser's own origin, with this session's cookies.
      const publicOrigin = this.config.publicUri && new URL(this.config.publicUri).origin;
      if (publicOrigin && publicOrigin !== new URL(this.config.origin).origin) {
        await this.context.route(url => url.origin === publicOrigin, async route => {
          const target = new URL(route.request().url());
          const local = new URL(target.pathname + target.search, this.config.origin);
          const response = await route.fetch({ url: local.toString() });
          await route.fulfill({ response, headers: { ...response.headers(),
            'access-control-allow-origin': new URL(this.config.origin).origin,
            'access-control-allow-credentials': 'true' } });
        });
      }
      this.page = await this.context.newPage();
      this.page.on('request', req => {
        if (new URL(req.url()).pathname.endsWith('/update-file')) this.saveRequests.add(req);
      });
      this.page.on('requestfinished', req => this.saveRequests.delete(req));
      this.page.on('requestfailed', req => {
        if (this.saveRequests.delete(req)) this.saveFailed = true;
      });
      this.page.on('response', res => {
        if (new URL(res.url()).pathname.endsWith('/update-file') && !res.ok()) this.saveFailed = true;
      });
      this.context.on('page', p => { if (p !== this.page) void p.close(); });
    }
    await this.loadDocument();
  }

  async loadDocument() {
    this.ready = false;
    this.saveFailed = false;
    if (!this.config.document.teamId) {
      const profile = await this.rpc('get-profile');
      this.config.document.teamId = profile.defaultTeamId;
    }
    const { fileId, projectId, teamId, pageId } = this.config.document;
    const url = new URL(this.config.origin);
    const params = new URLSearchParams({ 'file-id': fileId, 'project-id': projectId, 'team-id': teamId });
    if (pageId) params.set('page-id', pageId);
    url.hash = `/workspace?${params}`;
    // A fragment-only goto reuses the SPA and can expose the previous file's
    // toolbar during initialization. Start a fresh document and plugin realm.
    await this.page.goto('about:blank');
    await this.page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await this.page.waitForSelector('[class*="status-notification"]', { timeout: 60000 });
    // The integrated plugin is not always auto-connected when a workspace
    // opens. Use the normal toolbar command rather than patching app state.
    const mcpButton = this.page.getByTestId('mcp-btn');
    await mcpButton.click();
    const connectItem = this.page.locator('[class*="toolbar-mcp-dropdown-item"]');
    try {
      await connectItem.waitFor({ state: 'visible', timeout: 2000 });
      await connectItem.click();
    } catch {
      await this.page.keyboard.press('Escape');
    }
    const deadline = Date.now() + 75000;
    while (Date.now() < deadline && !this.stopping) {
      try {
        const current = await this.inspect();
        if (current.fileId === fileId && (!pageId || current.pageId === pageId)) {
          await this.checkBrowserIdentity();
          this.ready = true;
          await this.saveState();
          return;
        }
      } catch { /* A newly loaded plugin can take time to connect. */ }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('Headless editor did not connect to the expected MCP document');
  }

  async checkBrowserIdentity() {
    const profile = await this.rpc('get-profile');
    if (profile.id !== this.config.profileId) throw new Error('Headless browser profile mismatch');
  }

  async inspect() {
    const params = { name: 'execute_code', arguments: {
      code: 'return {fileId:penpot.currentFile.id,pageId:penpot.currentPage.id,name:penpot.currentFile.name};',
    } };
    let response;
    try {
      response = await this.client.callTool(params, undefined, { timeout: 10000 });
    } catch {
      // Only this read-only readiness probe may be retried after transport
      // loss. Mutations are never replayed, even after an upstream restart.
      await this.client?.close().catch(() => {});
      this.client = null;
      await this.connectClient();
      response = await this.client.callTool(params, undefined, { timeout: 10000 });
    }
    return pluginResult(response);
  }

  async ensure() {
    if (this.stopping) throw new Error('Service is stopping');
    if (!this.ready || !this.browser?.isConnected() || this.page?.isClosed()) {
      await this.start();
    } else {
      let current;
      try { current = await this.inspect(); } catch { /* Reconnect below. */ }
      if (current?.fileId !== this.config.document.fileId ||
          (this.config.document.pageId && current?.pageId !== this.config.document.pageId)) {
        await this.loadDocument();
      }
    }
  }

  async saveState() {
    const state = await this.context.storageState();
    await writeFile(this.config.statePath + '.tmp', JSON.stringify(state), { mode: 0o600 });
    await rename(this.config.statePath + '.tmp', this.config.statePath);
  }

  async waitSaved(timeoutMs = 60000) {
    // Drain layout before observing the persistence widget. Give the editor's
    // 200ms pending notifier a full turn so an old saved marker cannot win.
    await this.client.callTool({ name: 'execute_code', arguments: {
      code: 'await penpot.waitForLayoutUpdate(30000); return {layoutSettled:true};',
    } }, undefined, { timeout: 35000 }).then(pluginResult);
    await this.page.waitForTimeout(500);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = await this.page.locator('[class*="status-notification"]').first().getAttribute('class');
      if (this.saveFailed || status?.includes('error-status')) throw new Error('Penpot reported a failed save; operation will not be retried');
      if (status?.includes('saved-status') && this.saveRequests.size === 0) {
        await this.saveState();
        return;
      }
      await this.page.waitForTimeout(250);
    }
    throw new Error('Timed out waiting for Penpot to save; operation will not be retried');
  }

  // Runs fn while the activity indicator shows `tool` on the active document.
  async track(tool, fn) {
    this.activity = { busy: true, tool, startedAt: new Date().toISOString(), endedAt: null };
    try { return await fn(); }
    finally { this.activity = { ...this.activity, busy: false, endedAt: new Date().toISOString() }; }
  }

  async call(name, args) {
    return this.queue.run(() => this.track(name, async () => {
      await this.ensure();
      if (name === 'execute_code' && typeof args?.code === 'string' && this.config.atomicExecute !== false) {
        args = { ...args, code: wrapExecuteCode(args.code) };
      }
      const result = normalizeToolResult(await this.client.callTool({ name, arguments: args }, undefined, { timeout: 150000 }));
      // An error may follow partial edits. Preserve those before returning it.
      await this.waitSaved();
      return augmentResult(name, result, { origin: this.config.origin, publicUri: this.config.publicUri });
    }));
  }

  async teamName(teamId) {
    try { return (await this.rpc('get-teams')).find(t => t.id === teamId)?.name ?? null; } catch { return null; }
  }

  async openFile(fileId, pageId) {
    return this.queue.run(() => this.track('headless_open_file', async () => {
      await this.ensure();
      await this.waitSaved();
      const file = await this.rpc('get-file', { id: fileId });
      const previous = this.config.document;
      this.config.document = { fileId, projectId: file.projectId, teamId: file.teamId, teamName: await this.teamName(file.teamId),
        name: file.name, ...(pageId ? { pageId } : {}) };
      try {
        await this.loadDocument();
        await this.persistConfig();
      } catch (error) {
        this.config.document = previous;
        this.ready = false;
        throw error;
      }
      return this.status();
    }));
  }

  async restart() {
    return this.queue.run(() => this.track('headless_restart', async () => {
      if (this.browser?.isConnected() && this.ready) await this.waitSaved();
      await this.browser?.close();
      this.browser = this.context = this.page = null;
      this.saveRequests.clear();
      await this.start();
      return this.status();
    }));
  }

  status() {
    return { ready: this.ready && !!this.browser?.isConnected(), headless: true,
      document: this.config.document, saving: this.saveRequests.size > 0,
      editorLoaded: !!this.page && !this.page.isClosed(),
      // Link for people: the public address, never the browser's internal one.
      link: workspaceLink(this.config.publicUri ?? this.config.origin, this.config.document) };
  }

  // Public, token-free view for the activity indicator: no ids beyond the file's.
  publicActivity() {
    const doc = this.config.document ?? {};
    return { ...this.activity, file: doc.fileId ? { id: doc.fileId, name: doc.name ?? null } : null };
  }

  async close() {
    this.stopping = true;
    await this.queue.run(async () => {
      try {
        if (this.ready && this.browser?.isConnected()) await this.waitSaved();
      } finally {
        await this.browser?.close();
        await this.client?.close();
        this.browser = this.context = this.page = this.client = null;
        this.ready = false;
      }
    });
  }
}
