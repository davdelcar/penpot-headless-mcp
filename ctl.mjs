import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const config = JSON.parse(await readFile(new URL(process.env.PENPOT_HEADLESS_CONFIG ?? new URL('./secrets/config.json', import.meta.url), 'file:'), 'utf8'));
const client = new Client({ name: 'penpot-headless-cli', version: '1.0.0' });
const token = new URL(config.upstreamMcpUrl).searchParams.get('userToken');
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${config.port}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
}));
try {
  const [command = 'status', ...args] = process.argv.slice(2);
  let name, parameters;
  if (command === 'start') { name = 'headless_start'; parameters = {}; }
  else if (command === 'stop') { name = 'headless_stop'; parameters = {}; }
  else if (command === 'status') { name = 'headless_status'; parameters = {}; }
  else if (command === 'restart') { name = 'headless_restart'; parameters = {}; }
  else if (command === 'open' && args[0]) { name = 'headless_open_file'; parameters = { fileId: args[0], ...(args[1] ? { pageId: args[1] } : {}) }; }
  else if (command === 'tools') { console.log((await client.listTools()).tools.map(t => t.name).join('\n')); process.exitCode = 0; }
  else if (command === 'execute' && args[0]) { name = 'execute_code'; parameters = { code: await readFile(args[0], 'utf8') }; }
  else throw new Error('Usage: node ctl.mjs status | start | stop | tools | restart | open FILE_UUID [PAGE_UUID] | execute SCRIPT.js');
  if (name) {
    const result = await client.callTool({ name, arguments: parameters }, undefined, { timeout: 180000 });
    for (const item of result.content ?? []) if (item.type === 'text') console.log(item.text);
    if (result.isError) process.exitCode = 1;
  }
} finally { await client.close(); }
