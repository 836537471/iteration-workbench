#!/usr/bin/env node
/**
 * Lightweight local stdio <-> Streamable HTTP MCP bridge for Qingzhou (Efficiency MCP).
 * Reads PAT from EFFICIENCY_MCP_PAT / EFFICIENCY_MCP_TOKEN / ~/.config/efficiency-mcp/pat
 * so no secret token is ever hardcoded into client MCP config files.
 */
import readline from 'node:readline';
import {
  DEFAULT_EFFICIENCY_MCP_URL,
  parseMcpResponseText,
  readEfficiencyPat,
  sanitizeSecretError,
} from '../lib/efficiency-mcp.mjs';

const endpoint = process.env.EFFICIENCY_MCP_URL || DEFAULT_EFFICIENCY_MCP_URL;
const timeoutMs = Number(process.env.EFFICIENCY_MCP_TIMEOUT_MS || 60000);
let sessionId = null;
let initChain = Promise.resolve();

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') process.exit(0);
});

function writeLine(obj) {
  if (!process.stdout.writable) return;
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleMessage(msg) {
  const isNotification = msg.id === undefined || msg.id === null;
  const pat = readEfficiencyPat();
  if (!pat) {
    if (!isNotification) {
      writeLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message: 'Missing Efficiency MCP PAT. Save it to ~/.config/efficiency-mcp/pat (chmod 600) or set EFFICIENCY_MCP_PAT.',
        },
      });
    }
    return;
  }

  const headers = {
    Authorization: `Bearer ${pat}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
      signal: controller.signal,
    });
    const nextSid = res.headers.get('mcp-session-id');
    if (nextSid) sessionId = nextSid;
    const text = await res.text();

    if (!res.ok) {
      if (!isNotification) {
        writeLine({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32002,
            message: sanitizeSecretError(`Efficiency MCP HTTP ${res.status}: ${text.slice(0, 300)}`, pat),
          },
        });
      }
      return;
    }

    if (isNotification || !text.trim()) return;
    const parsed = parseMcpResponseText(text, res.headers.get('content-type') || '', msg.id);
    if (parsed) {
      writeLine(parsed);
    } else {
      writeLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: 'Empty or unparseable response from Efficiency MCP server' },
      });
    }
  } catch (err) {
    if (!isNotification) {
      writeLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32003,
          message: sanitizeSecretError(err?.name === 'AbortError' ? `Request timeout (>${timeoutMs}ms)` : (err?.message || String(err)), pat),
        },
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[efficiency-mcp-bridge] invalid JSON-RPC input: ${err.message}\n`);
    return;
  }
  if (msg.method === 'initialize' || msg.method === 'notifications/initialized') {
    initChain = initChain.then(() => handleMessage(msg));
  } else {
    void initChain.then(() => handleMessage(msg));
  }
});
