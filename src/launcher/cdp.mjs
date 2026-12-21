import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const AUXILIARY_ROUTES = [
  '/avatar-overlay',
  '/chatgpt/quick-chat',
  '/spotlight',
  '/dictation',
  '/global-dictation',
];

export function isMainDocument(address) {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  const route = url.searchParams.get('initialRoute') ?? '';
  return url.protocol === 'app:' && url.hostname === '-' && url.pathname === '/index.html'
    && !AUXILIARY_ROUTES.some(prefix => route.startsWith(prefix));
}

export function selectTarget(targets) {
  const pages = targets.filter(target => {
    if (target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
    return isMainDocument(target.url);
  });
  return pages.find(target => target.url === 'app://-/index.html') ?? pages[0];
}

export class Cdp extends EventEmitter {
  constructor(socket, timeout = 10_000) {
    super();
    this.socket = socket;
    this.timeout = timeout;
    this.sequence = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch (error) { this.fail(error); return; }
      if (!message.id) { this.emit(message.method, message.params); return; }
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
      else request.resolve(message.result);
    });
    socket.addEventListener('close', () => this.fail(new Error('本机调试连接已关闭')));
    socket.addEventListener('error', () => this.fail(new Error('本机调试连接出错')));
  }

  static async connect(url, port) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' || parsed.port !== String(port)) {
      throw new Error('拒绝连接非本次启动的本机调试端点');
    }
    const socket = new WebSocket(url);
    const cdp = new Cdp(socket);
    try { await once(socket, 'open', { signal: AbortSignal.timeout(10_000) }); }
    catch (error) { socket.close(); throw error; }
    return cdp;
  }

  send(method, params = {}) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  fail(error) {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  close() { this.socket.close(); }
}

export async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function waitForTarget(port, child) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('原版进程已退出，无法注入');
    let response;
    try { response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }); }
    catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      await delay(150);
      continue;
    }
    if (!response.ok) throw new Error(`本机调试端点返回 HTTP ${response.status}`);
    const target = selectTarget(await response.json());
    if (target) return target;
    await delay(150);
  }
  throw new Error('45 秒内未发现原版主窗口的调试端点');
}
