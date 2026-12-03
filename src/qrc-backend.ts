import { EventEmitter } from 'node:events';
import type { Backend, BackendEvents } from './backend.ts';
import { ControlCache } from './cache.ts';
import type { Log } from './log.ts';
import { QrcClient } from './qrc-client.ts';
import type { Traffic } from './traffic.ts';
import { ErrorCode, RpcError, type ComponentInfo, type ControlChange, type ControlState, type EngineStatus, type SetRequest } from './types.ts';

export interface QrcBackendOptions {
  host: string;
  port: number;
  user?: string;
  password?: string;
  /** How often the bridge polls Designer for changes. */
  pollMs?: number;
  log: Log;
  /** Records every QRC message, for the Debug tab. */
  traffic?: Traffic;
}

// QRC allows only 4 change groups per connection, so every panel shares this one. Each panel's own
// change groups live in the bridge (see session.ts) on top of the shared cache.
const GROUP_ID = 'qrwc-bridge';
// QRC drops a connection that has been silent for 60 s.
const NOOP_MS = 20_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 10_000;

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
}

/**
 * Emulate mode: QRWC panels talk to the bridge, the bridge talks QRC to Q-SYS Designer (Emulate,
 * F6) or to any Core's port 1710. Reconnects on its own; while disconnected, status() is
 * undefined and the server turns panels away.
 */
export class QrcBackend extends EventEmitter<BackendEvents> implements Backend {
  readonly mode = 'emulate';
  readonly cache = new ControlCache();
  #opt: QrcBackendOptions & { pollMs: number };
  #client: QrcClient | undefined;
  #status: EngineStatus | undefined;
  #watched = new Map<string, Set<string>>();
  #queued = new Map<string, { names: Set<string>; waiters: Waiter[] }>();
  #flushScheduled = false;
  #pollTimer: NodeJS.Timeout | undefined;
  #noopTimer: NodeJS.Timeout | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #retryMs = RETRY_MIN_MS;
  #polling = false;
  #closed = false;
  #lastFailure = '';

  constructor(options: QrcBackendOptions) {
    super();
    this.#opt = { pollMs: 50, ...options };
  }

  get target() {
    return `${this.#opt.host}:${this.#opt.port}`;
  }

  start() {
    void this.#connect();
  }

  status() {
    return this.#status;
  }

  async components(): Promise<ComponentInfo[]> {
    return this.#rpc<ComponentInfo[]>('Component.GetComponents', 'test');
  }

  async controls(component: string): Promise<ControlState[]> {
    const r = await this.#rpc<{ Controls?: ControlState[] }>('Component.GetControls', { Name: component });
    const controls = r?.Controls ?? [];
    for (const c of controls) this.cache.update(component, c);
    return controls;
  }

  async get(component: string, names: string[]): Promise<ControlState[]> {
    const r = await this.#rpc<{ Controls?: ControlState[] }>('Component.Get', {
      Name: component,
      Controls: names.map((Name) => ({ Name })),
    });
    const controls = r?.Controls ?? [];
    for (const c of controls) this.cache.update(component, c);
    return controls;
  }

  // QRC's Component.Set answers only `true`, so read the controls back to have their new state.
  async set(component: string, controls: SetRequest[]): Promise<ControlState[]> {
    await this.#rpc('Component.Set', { Name: component, Controls: controls });
    return this.get(component, controls.map((c) => c.Name));
  }

  watch(component: string, names: string[]): Promise<void> {
    let watched = this.#watched.get(component);
    if (!watched) this.#watched.set(component, (watched = new Set()));
    const fresh = names.filter((n) => !watched.has(n));
    if (!fresh.length) return Promise.resolve();
    for (const n of fresh) watched.add(n);
    // Panels add controls one RPC each, hundreds at once: batch them into one upstream call per component.
    return new Promise((resolve, reject) => {
      let q = this.#queued.get(component);
      if (!q) this.#queued.set(component, (q = { names: new Set(), waiters: [] }));
      for (const n of fresh) q.names.add(n);
      q.waiters.push({ resolve, reject });
      if (!this.#flushScheduled) {
        this.#flushScheduled = true;
        setImmediate(() => void this.#flush());
      }
    });
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#stopTimers();
    this.#client?.close();
  }

  async #flush() {
    this.#flushScheduled = false;
    const batches = [...this.#queued];
    this.#queued.clear();
    await Promise.all(
      batches.map(async ([component, { names, waiters }]) => {
        const failed = await this.#addToGroup(component, [...names]);
        for (const n of failed.keys()) this.#watched.get(component)?.delete(n);
        const err = failed.size ? [...failed.values()][0] : undefined;
        for (const w of waiters) (err ? w.reject(err) : w.resolve());
      }),
    );
  }

  /** Adds controls to the upstream change group. Returns the ones Designer refused, with why. */
  async #addToGroup(component: string, names: string[]): Promise<Map<string, Error>> {
    const failed = new Map<string, Error>();
    const add = (list: string[]) =>
      this.#rpc('ChangeGroup.AddComponentControl', {
        Id: GROUP_ID,
        Component: { Name: component, Controls: list.map((Name) => ({ Name })) },
      });
    try {
      await add(names);
    } catch (e) {
      // One unknown control fails the whole call: retry one by one to find it.
      if (names.length === 1) failed.set(names[0]!, e as Error);
      else for (const n of names) await add([n]).catch((err: Error) => failed.set(n, err));
    }
    return failed;
  }

  #rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
    const client = this.#client;
    if (!client || client.closed) {
      return Promise.reject(new RpcError(ErrorCode.ServerError, `The bridge is not connected to Q-SYS (${this.target})`));
    }
    return client.request<T>(method, params);
  }

  async #connect() {
    if (this.#closed) return;
    const { host, port, log, traffic } = this.#opt;
    let client: QrcClient | undefined;
    try {
      client = await QrcClient.connect(host, port);
      if (traffic) {
        traffic.record('design', 'event', this.target, `Connected to ${this.target}`);
        client.on('traffic', (dir, text, method) => traffic.record('design', dir, this.target, text, method));
      }
      client.on('notification', (method, params) => {
        if (method === 'EngineStatus' && params && typeof params === 'object') this.#setStatus(params as EngineStatus);
      });
      if (this.#opt.user) await client.request('Logon', { User: this.#opt.user, Password: this.#opt.password ?? '' });
      const status = await client.request<EngineStatus>('StatusGet', 0);
      this.#client = client;
      client.on('close', (reason) => this.#lost(reason));
      // A new QRC connection has no change group: add every control the panels watch again.
      for (const [component, names] of this.#watched) {
        const failed = await this.#addToGroup(component, [...names]);
        for (const n of failed.keys()) names.delete(n);
      }
      this.#retryMs = RETRY_MIN_MS;
      this.#lastFailure = '';
      this.#startTimers();
      log.info(
        `Connected to ${this.target}: ${status.Platform ?? '?'}, design "${status.DesignName ?? '?'}", ${status.State}${status.IsEmulator ? ' (emulating)' : ''}`,
      );
      this.#setStatus(status);
    } catch (e) {
      client?.close();
      this.#client = undefined;
      const why = (e as Error).message || String(e);
      // Log each distinct failure once, not every retry.
      if (why !== this.#lastFailure) {
        log.warn(`Can't reach Q-SYS at ${this.target}: ${why}. Is Designer open in Emulate mode (F6)? Retrying…`);
        traffic?.record('design', 'event', this.target, `Can't reach ${this.target}: ${why}. Retrying…`);
        this.#lastFailure = why;
      }
      this.#scheduleRetry();
    }
  }

  #lost(reason: string) {
    if (this.#client === undefined) return;
    this.#client = undefined;
    this.#status = undefined;
    this.#stopTimers();
    this.cache.clear();
    if (!this.#closed) this.#opt.log.warn(`Lost Q-SYS at ${this.target} (${reason}). Retrying…`);
    this.#opt.traffic?.record('design', 'event', this.target, `Lost ${this.target}: ${reason}`);
    this.emit('down', reason);
    this.#scheduleRetry();
  }

  #scheduleRetry() {
    if (this.#closed) return;
    this.#retryTimer = setTimeout(() => void this.#connect(), this.#retryMs);
    this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
  }

  #setStatus(status: EngineStatus) {
    const prev = this.#status;
    this.#status = status;
    if (!prev || JSON.stringify(prev) !== JSON.stringify(status)) this.emit('status', status);
  }

  #startTimers() {
    this.#pollTimer = setInterval(() => void this.#poll(), this.#opt.pollMs);
    this.#noopTimer = setInterval(() => void this.#rpc('NoOp', {}).catch(() => {}), NOOP_MS);
  }

  #stopTimers() {
    clearInterval(this.#pollTimer);
    clearInterval(this.#noopTimer);
  }

  async #poll() {
    if (this.#polling || !this.#watched.size) return;
    this.#polling = true;
    try {
      const r = await this.#rpc<{ Changes?: ControlChange[] }>('ChangeGroup.Poll', { Id: GROUP_ID });
      for (const { Component, ...state } of r?.Changes ?? []) {
        if (Component) this.cache.update(Component, state as ControlState);
      }
    } catch (e) {
      this.#opt.log.debug(`Poll failed: ${(e as Error).message}`);
    } finally {
      this.#polling = false;
    }
  }
}
