// Used by systemd before start and after stop: Penpot stays off until a tool call needs it.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { stopContainers } from './compose.mjs';

const configPath = process.env.PENPOT_HEADLESS_CONFIG ?? fileURLToPath(new URL('./secrets/config.json', import.meta.url));
await stopContainers(JSON.parse(await readFile(configPath, 'utf8')));
