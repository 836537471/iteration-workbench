import { createInterface } from 'node:readline';
import { GATEWAY_ORIGIN, GatewayUsageClient, normalizeGatewayRecord } from '../lib/gateway-usage.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Read one JSON line from a private pipe. Never accept passwords as command arguments.
const input = createInterface({input: process.stdin, terminal: false});
for await (const line of input) {
  input.close();
  try {
    const value = JSON.parse(line), client = new GatewayUsageClient();
    const login = await client.login(value);
    const sample = await client.page({page_size: 100});
    const row = sample.items.find(row => row.api_key?.name === 'coding');
    if (!row) throw new Error('No verified coding key');
    await client.persistSession();
    const directory = fileURLToPath(new URL('../.local/menu-bar/', import.meta.url));
    await mkdir(directory, {recursive: true, mode: 0o700});
    await writeFile(directory + '/gateway-settings.json', JSON.stringify({origin: GATEWAY_ORIGIN, keyID: row.api_key_id, keyName: 'coding'}), {mode: 0o600});
    console.log(JSON.stringify({connected: true, userID: login.userID, totalRequests: sample.total,
      pageSize: sample.page_size, fields: Object.keys(row ?? {}), row: row ? {...normalizeGatewayRecord(row), keyID: row.api_key_id, keyName: row.api_key?.name ?? row.key_name, model: row.model} : null}));
  } catch (error) { console.error(JSON.stringify({connected: false, code: error.code ?? 'LOGIN_FAILED', message: error.code ? error.message : '登录未完成。'})); process.exitCode = 1; }
  break;
}
