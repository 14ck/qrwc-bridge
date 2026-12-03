import type { WebSocket } from 'ws';
import type { Backend } from './backend.ts';
import type { Log } from './log.ts';
import type { Traffic } from './traffic.ts';
import { ErrorCode, RpcError, type ControlChange, type EngineStatus, type SetRequest } from './types.ts';

// One panel's QRWC connection. QRWC is QRC's JSON-RPC over a WebSocket at /qrc-public-api/v0:
//   - the Core speaks first, with an EngineStatus notification (the client waits up to 5 s for it)
//   - every request carries the access key as a top-level `apiKey`
//   - the client polls a change group (ChangeGroup.Poll) for updates and sends NoOp every 5 s
// See @q-sys/qrwc (MIT), whose client this mirrors.

interface Request {
  jsonrpc?: string;
  method?: unknown;
  params?: unknown;
  id?: string | number | null;
  apiKey?: unknown;
}

interface Group {
  /** "component\0control" → the names. */
  controls: Map<string, { component: string; name: string }>;
  /** "component\0control" → the cache version this group last reported. */
  sent: Map<string, number>;
}

const key = (component: string, name: string) => `${component}\0${name}`;

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RpcError(ErrorCode.InvalidParams, `${what} must be an object`);
  return v as Record<string, unknown>;
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v) throw new RpcError(ErrorCode.InvalidParams, `${what} must be a non-empty string`);
  return v;
}

function controlNames(v: unknown): string[] {
  if (!Array.isArray(v)) throw new RpcError(ErrorCode.InvalidParams, 'Controls must be an array');
  return v.map((c) => str(typeof c === 'string' ? c : (c as { Name?: unknown })?.Name, 'Controls[].Name'));
}

export interface SessionOptions {
  backend: Backend;
  /** When set, requests must carry this apiKey, as on a Core with Access Control. */
  apiKey?: string;
  log: Log;
  label: string;
  /** Records every message to and from the panel, for the Debug tab. */
  traffic?: Traffic;
}

export class Session {
  #ws: WebSocket;
  #opt: SessionOptions;
  #groups = new Map<string, Group>();

  constructor(ws: WebSocket, options: SessionOptions) {
    this.#ws = ws;
    this.#opt = options;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) void this.#onMessage(data.toString());
    });
  }

  get label() {
    return this.#opt.label;
  }

  sendStatus(status: EngineStatus) {
    this.#send({ jsonrpc: '2.0', method: 'EngineStatus', params: status }, 'EngineStatus');
  }

  close(code = 1001, reason = '') {
    this.#ws.close(code, reason);
  }

  /** `method`: the request this answers, for the Debug tab. */
  #send(message: unknown, method?: string) {
    if (this.#ws.readyState !== this.#ws.OPEN) return;
    const text = JSON.stringify(message);
    this.#ws.send(text);
    this.#opt.traffic?.record('panel', 'tx', this.label, text, method);
  }

  async #onMessage(text: string) {
    let req: Request;
    try {
      req = JSON.parse(text);
    } catch {
      this.#opt.traffic?.record('panel', 'rx', this.label, text);
      this.#send({ jsonrpc: '2.0', id: null, error: { code: ErrorCode.ParseError, message: 'Parse error' } });
      return;
    }
    const method = typeof req.method === 'string' ? req.method : undefined;
    this.#opt.traffic?.record('panel', 'rx', this.label, text, method);
    const id = req.id ?? null;
    try {
      const result = await this.#handle(req);
      // @q-sys/qrwc only resolves a response whose result is truthy.
      if (id !== null) this.#send({ jsonrpc: '2.0', id, result: result || true }, method);
    } catch (e) {
      const err = e instanceof RpcError ? e : new RpcError(ErrorCode.ServerError, (e as Error).message ?? String(e));
      if (!(e instanceof RpcError)) this.#opt.log.warn(`${this.label}: ${String(req.method)} failed: ${err.message}`);
      else this.#opt.log.debug(`${this.label}: ${String(req.method)} → error ${err.code} ${err.message}`);
      if (id !== null) this.#send({ jsonrpc: '2.0', id, error: { code: err.code, message: err.message } }, method);
    }
  }

  async #handle(req: Request): Promise<unknown> {
    const { backend, apiKey } = this.#opt;
    if (typeof req.method !== 'string') throw new RpcError(ErrorCode.InvalidRequest, 'Invalid Request');
    if (apiKey !== undefined && req.apiKey !== apiKey) {
      throw new RpcError(ErrorCode.InvalidRequest, req.apiKey === undefined ? 'Authentication required' : 'Authentication failed');
    }
    const p = req.params;
    switch (req.method) {
      case 'NoOp':
        return true;
      case 'StatusGet':
        return backend.status();
      case 'Component.GetComponents':
        return backend.components();
      case 'Component.GetControls': {
        const name = str(obj(p, 'params').Name, 'Name');
        return { Name: name, Controls: await backend.controls(name) };
      }
      case 'Component.Get': {
        const q = obj(p, 'params');
        const name = str(q.Name, 'Name');
        return { Name: name, Controls: await backend.get(name, controlNames(q.Controls)) };
      }
      case 'Component.Set': {
        const q = obj(p, 'params');
        const name = str(q.Name, 'Name');
        if (!Array.isArray(q.Controls)) throw new RpcError(ErrorCode.InvalidParams, 'Controls must be an array');
        const controls = (q.Controls as unknown[]).map((c) => {
          const o = obj(c, 'Controls[]');
          str(o.Name, 'Controls[].Name');
          return o as SetRequest;
        });
        const states = await backend.set(name, controls);
        this.#opt.log.debug(`${this.label}: Set ${name} ${controls.map((c) => `${c.Name}=${JSON.stringify(c.Value ?? c.Position ?? c.String)}`).join(', ')}`);
        // @q-sys/qrwc merges the first element into its copy of the control.
        return q.ResponseValues ? states.map((s) => backend.cache.change(name, s.Name)) : true;
      }
      case 'ChangeGroup.AddComponentControl': {
        const q = obj(p, 'params');
        const groupId = str(q.Id, 'Id');
        const component = obj(q.Component, 'Component');
        const name = str(component.Name, 'Component.Name');
        const names = controlNames(component.Controls);
        await backend.watch(name, names);
        const group = this.#group(groupId, true);
        for (const n of names) group.controls.set(key(name, n), { component: name, name: n });
        return { Id: groupId, Controls: names };
      }
      case 'ChangeGroup.Poll': {
        const groupId = str(obj(p, 'params').Id, 'Id');
        return { Id: groupId, Changes: this.#poll(this.#group(groupId)) };
      }
      case 'ChangeGroup.Invalidate':
        this.#group(str(obj(p, 'params').Id, 'Id')).sent.clear();
        return true;
      case 'ChangeGroup.Clear': {
        const group = this.#group(str(obj(p, 'params').Id, 'Id'));
        group.controls.clear();
        group.sent.clear();
        return true;
      }
      case 'ChangeGroup.Destroy':
        this.#groups.delete(str(obj(p, 'params').Id, 'Id'));
        return true;
      case 'Control.Get':
      case 'Control.Set':
      case 'ChangeGroup.AddControl':
        throw new RpcError(ErrorCode.MethodNotFound, `${req.method}: Named Controls aren't supported by qrwc-bridge (QRWC uses component controls)`);
      default:
        throw new RpcError(ErrorCode.MethodNotFound, `Method not found: ${req.method}`);
    }
  }

  #group(id: string, create = false): Group {
    let group = this.#groups.get(id);
    if (!group) {
      if (!create) throw new RpcError(ErrorCode.UnknownChangeGroup, `Unknown change group "${id}"`);
      this.#groups.set(id, (group = { controls: new Map(), sent: new Map() }));
    }
    return group;
  }

  // Like QRC: the first Poll after a control is added reports it, later ones only what changed.
  #poll(group: Group): ControlChange[] {
    const { cache } = this.#opt.backend;
    const changes: ControlChange[] = [];
    for (const [k, { component, name }] of group.controls) {
      const version = cache.version(component, name);
      if (version && version !== group.sent.get(k)) {
        changes.push(cache.change(component, name));
        group.sent.set(k, version);
      }
    }
    return changes;
  }
}
