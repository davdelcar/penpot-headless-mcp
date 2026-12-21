import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFile = promisify(execFileCallback);
const bundled = fileURLToPath(new URL('./docker-compose.yaml', import.meta.url));

// Penpot's own compose file(s) first, then the isolated upstream MCP used by the browser.
export function composeFiles(config) {
  return [...(config.composeFiles ?? []), bundled];
}

export async function startContainers(config) {
  if (config.manageContainers === false) return; // Penpot is kept running elsewhere.
  for (const file of composeFiles(config)) {
    await execFile('docker', ['compose', '-f', file, 'up', '-d'], { timeout: 120000 });
  }
}

export async function stopContainers(config) {
  if (config.manageContainers === false) return;
  for (const file of composeFiles(config).reverse()) {
    await execFile('docker', ['compose', '-f', file, 'stop', '--timeout', '30'], { timeout: 120000 });
  }
}
