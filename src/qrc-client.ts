import { EventEmitter } from 'node:events';
import net from 'node:net';
import { RpcError } from './types.ts';

// A QRC client: JSON-RPC 2.0 over TCP (port 1710), each message ended by a null byte.

interface Pending {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface QrcClientEvents {
  /** A message from the Core with a method and no id, e.g. EngineStatus. */
  notification: [method: string, params: unknown];
  /** Every message as sent or received, for the Debug tab. `method` is the request's, for a response. */
  traffic: [dir: 'tx' | 'rx', text: string, method: string | undefined];
  close: [reason: string];
}

export class QrcClient extends EventEmitter<QrcClientEvents> {
  #socket: net.Socket;
  #buffer = Buffer.alloc(0);
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #closed = false;
  readonly host: string;
  readonly port: number;

  private constructor(socket: net.Socket, host: string, port: number) {
    super();
    this.#socket = socket;
    this.host = host;
    this.port = port;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (e) => this.#shutdown(e.message));
    socket.on('close', () => this.#shutdown('connection closed'));
  }

  static connect(host: string, port: number, timeoutMs = 5000): Promise<QrcClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`no answer from ${host}:${port} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      socket.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        socket.setKeepAlive(true, 10_000);
        resolve(new QrcClient(socket, host, port));
      });
    });
  }

  get closed() {
    return this.#closed;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 5000): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(`QRC connection to ${this.host} is closed`));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.#pending.set(id, { method, resolve: resolve as (r: unknown) => void, reject, timer });
      const text = JSON.stringify({ jsonrpc: '2.0', method, params, id });
      this.#socket.write(text + '\0');
      this.emit('traffic', 'tx', text, method);
    });
  }

  close() {
    this.#socket.destroy();
    this.#shutdown('closed by the bridge');
  }

  #onData(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    let end: number;
    while ((end = this.#buffer.indexOf(0)) !== -1) {
      const text = this.#buffer.subarray(0, end).toString('utf8');
      this.#buffer = this.#buffer.subarray(end + 1);
      if (text.trim()) this.#onMessage(text);
    }
  }

  #onMessage(text: string) {
    let m: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      m = JSON.parse(text);
    } catch {
      this.emit('traffic', 'rx', text, undefined);
      return;
    }
    if (m.id !== undefined && m.id !== null) {
      const p = this.#pending.get(m.id);
      this.emit('traffic', 'rx', text, p?.method);
      if (!p) return;
      this.#pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new RpcError(m.error.code ?? -32603, m.error.message ?? `${p.method} failed`));
      else p.resolve(m.result);
    } else {
      this.emit('traffic', 'rx', text, m.method);
      if (m.method) this.emit('notification', m.method, m.params);
    }
  }

  #shutdown(reason: string) {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`${p.method} failed: ${reason}`));
    }
    this.#pending.clear();
    this.emit('close', reason);
  }
}
