import net from 'node:net';
import { readdir, stat, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const MAX_FRAME = 8 * 1024 * 1024;
const allowedTools = new Set(['list_threads', 'read_thread', 'send_message_to_thread', 'set_thread_title']);

// Use the desktop's bundled codex-app-tools transport. Never resume a desktop
// conversation in a separate CLI daemon, which would create another executor.
export class DesktopBridge {
  constructor({ pipePath, callerThreadId, configPath = '.local/client-bridge.json', pipeDirectory = '/tmp/codex-app-tools', timeoutMs = 25000 } = {}) {
    this.pipePath = pipePath;
    this.callerThreadId = callerThreadId;
    this.configPath = configPath;
    this.pipeDirectory = pipeDirectory;
    this.timeoutMs = timeoutMs;
  }

  async configuration() {
    let config = {};
    try { config = JSON.parse(await readFile(this.configPath, 'utf8')); } catch { /* Report missing configuration below. */ }
    const callerThreadId = this.callerThreadId || config.callerThreadId || process.env.CODEX_THREAD_ID;
    if (!/^[a-f0-9-]{36}$/.test(callerThreadId || '')) throw new Error('尚未配置工作台所属的客户端会话。');
    let pipePath = this.pipePath || process.env.CODEX_APP_TOOLS_PIPE_PATH;
    if (!this.pipePath && pipePath) {
      // A running workbench can outlive the desktop process that supplied its
      // environment. Resolve the new socket after the desktop restarts.
      try {
        const info = await stat(pipePath);
        if (!info.isSocket() || info.uid !== process.getuid()) pipePath = undefined;
      } catch { pipePath = undefined; }
    }
    if (!pipePath) {
      const directory = this.pipeDirectory;
      const candidates = [];
      let names;
      try { names = await readdir(directory); }
      catch { throw new Error('客户端连接不可用，请确认 Codex 客户端正在运行。'); }
      for (const name of names) {
        if (!name.endsWith('.sock')) continue;
        const path = join(directory, name);
        try {
          const info = await stat(path);
          if (info.isSocket() && info.uid === process.getuid()) candidates.push(path);
        } catch { /* The desktop may remove an old socket during discovery. */ }
      }
      if (candidates.length !== 1) throw new Error('无法唯一定位当前客户端，请检查客户端连接。');
      [pipePath] = candidates;
    }
    return { pipePath, callerThreadId };
  }

  async rpc(method, params) {
    const { pipePath } = await this.configuration();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(pipePath);
      let buffer = Buffer.alloc(0);
      let sent = false;
      let finished = false;
      const finish = (error, result) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) { error.uncertain = sent; reject(error); } else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error('客户端响应超时，请先到原会话核对是否已收到指令。')), this.timeoutMs);
      socket.once('error', cause => {
        const error = new Error('客户端连接不可用，请确认 Codex 客户端正在运行。');
        error.code = cause.code;
        finish(error);
      });
      socket.once('close', () => { if (!finished) finish(new Error('客户端连接中断，请先核对原会话。')); });
      socket.once('connect', () => {
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
        if (body.length > MAX_FRAME) return finish(new Error('请求过大。'));
        const frame = Buffer.alloc(body.length + 4);
        frame.writeUInt32LE(body.length, 0); body.copy(frame, 4);
        sent = true;
        socket.write(frame);
      });
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32LE(0);
        if (length > MAX_FRAME) return finish(new Error('客户端响应过大。'));
        if (buffer.length < length + 4) return;
        try {
          const response = JSON.parse(buffer.subarray(4, length + 4).toString('utf8'));
          if (response.id !== 1) return finish(new Error('客户端响应编号不匹配。'));
          if (response.error) {
            sent = false; // An explicit rejection is safe to report as not accepted.
            return finish(new Error(response.error.message || '客户端拒绝请求。'));
          }
          finish(null, response.result);
        } catch { finish(new Error('客户端响应无法读取，请先核对原会话。')); }
      });
    });
  }

  async call(name, args = {}) {
    if (!allowedTools.has(name)) throw new Error('工作台未开放该客户端操作。');
    const { callerThreadId } = await this.configuration();
    let tools;
    try { ({ tools } = await this.rpc('tools/list', { threadStartKind: 'all' })); }
    catch (error) { error.uncertain = false; throw error; }
    const tool = tools.find(tool => tool.name === name);
    if (!tool) throw new Error('当前客户端不支持所需会话操作。');
    const result = await this.rpc('tools/call', {
      arguments: args, callerSource: 'codex', hostId: 'local',
      callId: `workbench-${randomUUID()}`, namespace: tool.namespace,
      threadId: callerThreadId, tool: tool.name, turnId: `workbench-${randomUUID()}`,
    });
    const content = (result.contentItems || []).filter(item => item.type === 'inputText').map(item => item.text).join('\n');
    if (!result.success) throw new Error(content || '客户端拒绝会话操作。');
    try { return JSON.parse(content); } catch {
      const error = new Error('客户端未返回可核对的操作结果。');
      error.uncertain = name === 'send_message_to_thread'; throw error;
    }
  }

  async readThread(threadId) {
    const result = await this.call('read_thread', { threadId, hostId: 'local', turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 300 });
    return result.thread;
  }

  async send(threadId, prompt) {
    return this.call('send_message_to_thread', { threadId, hostId: 'local', prompt });
  }

  async rename(threadId, title) {
    if (!/^[a-f0-9-]{36}$/.test(threadId || '') || !title?.trim()) throw new Error('会话编号或名称不合法。');
    return this.call('set_thread_title', { source: 'codex', threadId, title });
  }
}
