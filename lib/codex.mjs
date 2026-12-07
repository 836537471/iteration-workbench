import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import WebSocket from 'ws';

export const DEFAULT_SOCKET = path.join(os.homedir(), '.codex/app-server-control/app-server-control.sock');

// Attach to the existing server. Never start/restart the user's session service.
export class CodexReader extends EventEmitter {
  constructor(socketPath = DEFAULT_SOCKET) {
    super();
    this.socketPath = socketPath;
    this.sequence = 0;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket('ws://localhost/', {
      createConnection: () => net.createConnection(this.socketPath),
      handshakeTimeout: 5000,
    });
    this.ws.on('message', (data) => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } else if (message.method && message.id === undefined) {
        this.emit('notification', message);
      }
    });
    this.ws.on('close', () => this.failPending('会话服务已断开'));
    this.ws.on('error', () => this.failPending('无法连接本地会话服务'));
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.info = await this.request('initialize', {
      clientInfo: { name: 'iteration_workbench', title: 'Iteration Workbench', version: '0.1.0' },
    });
    this.ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    return this.info;
  }

  request(method, params) {
    const allowed = new Set(['initialize', 'thread/read', 'thread/list', 'thread/loaded/list', 'thread/turns/list']);
    if (!allowed.has(method)) return Promise.reject(new Error('当前接入验证仅开放读取'));
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('会话服务未连接'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`会话读取超时：${method}`));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  failPending(message) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }

  close() {
    this.failPending('读取结束');
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.close();
    else this.ws?.terminate();
  }
}
