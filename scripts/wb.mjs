#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWbCommand } from '../lib/wb-cli.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

try {
  const output = await runWbCommand(process.argv.slice(2), { rootDir });
  console.log(JSON.stringify(output, null, 2));
  if (output.ok === false) process.exit(1);
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exit(1);
}
