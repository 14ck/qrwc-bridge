import { EventEmitter } from 'node:events';
import type { Backend, BackendEvents } from './backend.ts';
import { ControlCache } from './cache.ts';
import type { Log } from './log.ts';
import { ErrorCode, RpcError, type ComponentInfo, type ControlState, type EngineStatus, type SetRequest } from './types.ts';

export interface MockDesign {
  status: EngineStatus;
  components: { info: ComponentInfo; controls: ControlState[] }[];
}

/** Initial feedback for a control, in the same shape as a TPUG tpug.json `baseline`. */
export type ControlInit =
  | boolean
  | number
  | string
  | {
      value?: number | boolean;
      string?: string;
      position?: number;
      min?: number;
      max?: number;
      choices?: string[];
      direction?: 'Read/Write' | 'Read Only' | 'Write Only';
    };

const isSelector = (name: string) => /^selector\.\d+$/.test(name);
const isText = (c: ControlState) => c.Type === 'Text' || c.Type === 'String' || Array.isArray(c.Choices);
const isNumeric = (c: ControlState) => c.Type === 'Float' || c.Type === 'Integer' || c.Type === 'Time';

function toNumber(v: unknown): number | undefined {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    if (v === 'true') return 1;
    if (v === 'false') return 0;
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

// A knob's String in the style of its StringMin ("-100dB" → "-6.0dB").
function formatNumber(c: ControlState, n: number): string {
  if (c.Type === 'Integer') return String(Math.round(n));
  if (/dB$/.test(c.StringMin ?? '')) return `${n.toFixed(1)}dB`;
  if (/%$/.test(c.StringMin ?? '')) return `${Math.round(n)}%`;
  return String(Number(n.toFixed(2)));
}

/**
 * Mock mode: an in-memory Core. Writes behave roughly as Q-SYS's do: a number sets Value and its
 * String and Position follow (within ValueMin…ValueMax), selector.N buttons are exclusive, and a
 * Text control takes its text from Value or String. Nothing else in the design reacts: there's
 * no logic, so the bridge's web page stands in for the Core's feedback.
 */
export class MockBackend extends EventEmitter<BackendEvents> implements Backend {
  readonly mode = 'mock';
  readonly cache = new ControlCache();
  /** Triggers fired, newest last, as "Component control". */
  readonly pressed: string[] = [];
  #infos = new Map<string, ComponentInfo>();
  #status: EngineStatus;
  #log: Log;

  constructor(design: MockDesign, log: Log) {
    super();
    this.#status = design.status;
    this.#log = log;
    for (const { info, controls } of design.components) {
      this.#infos.set(info.Name, info);
      for (const c of controls) this.cache.update(info.Name, c);
    }
  }

  status() {
    return this.#status;
  }

  async components() {
    return [...this.#infos.values()];
  }

  async controls(component: string) {
    this.#component(component);
    return this.cache.controls(component);
  }

  async get(component: string, names: string[]) {
    return names.map((n) => this.#control(component, n));
  }

  async set(component: string, controls: SetRequest[], { force = false } = {}) {
    return controls.map((req) => {
      const c = this.#control(component, req.Name);
      if (!force && c.Direction === 'Read Only') {
        throw new RpcError(ErrorCode.InvalidParams, `Control ${req.Name} in component ${component} is Read Only`);
      }
      this.#apply(component, c, req);
      return this.#control(component, req.Name);
    });
  }

  async watch(component: string, names: string[]) {
    for (const n of names) this.#control(component, n);
  }

  close() {}

  /** Sets a control from a ControlInit (seed files, the bridge's web page). */
  seed(component: string, name: string, init: ControlInit) {
    const c = this.#control(component, name);
    if (typeof init !== 'object') {
      if (typeof init === 'string' && isText(c)) return this.cache.update(component, { Name: name, String: init });
      return this.#apply(component, c, { Name: name, Value: init });
    }
    const meta: ControlState = { Name: name };
    if (init.min !== undefined) meta.ValueMin = init.min;
    if (init.max !== undefined) meta.ValueMax = init.max;
    if (init.choices) meta.Choices = init.choices;
    if (init.direction) meta.Direction = init.direction;
    this.cache.update(component, meta);
    const updated = this.#control(component, name);
    if (init.value !== undefined) this.#apply(component, updated, { Name: name, Value: init.value });
    else if (init.position !== undefined) this.#apply(component, updated, { Name: name, Position: init.position });
    if (init.string !== undefined) this.cache.update(component, { Name: name, String: init.string });
  }

  #component(component: string) {
    const info = this.#infos.get(component);
    if (!info) throw new RpcError(ErrorCode.UnknownComponent, `Unknown component "${component}"`);
    return info;
  }

  #control(component: string, name: string): ControlState {
    this.#component(component);
    const c = this.cache.get(component, name);
    if (!c) throw new RpcError(ErrorCode.UnknownControl, `Unknown control "${name}" in component "${component}"`);
    return c;
  }

  #apply(component: string, c: ControlState, req: SetRequest) {
    const name = c.Name;
    if (c.Type === 'Trigger') {
      this.pressed.push(`${component} ${name}`);
      this.#log.info(`Trigger ${component} ${name}`);
      return;
    }
    if (isText(c)) {
      const s = req.String ?? (req.Value !== undefined ? String(req.Value) : undefined);
      if (s !== undefined) this.cache.update(component, { Name: name, String: s });
      return;
    }
    if (c.Type === 'Boolean') {
      const n = toNumber(req.Value ?? req.String ?? req.Position);
      if (n === undefined) return;
      const on = n >= 0.5;
      // The Core keeps a component's selector.N buttons exclusive.
      if (on && isSelector(name)) {
        for (const other of this.cache.controls(component)) {
          if (other.Name !== name && isSelector(other.Name)) this.#setBool(component, other.Name, false);
        }
      }
      this.#setBool(component, name, on);
      return;
    }
    const min = c.ValueMin, max = c.ValueMax;
    const ranged = min !== undefined && max !== undefined && max !== min;
    let n: number | undefined;
    if (req.Position !== undefined && req.Value === undefined) {
      const p = Math.min(1, Math.max(0, req.Position));
      n = ranged ? min + p * (max - min) : p;
    } else n = toNumber(req.Value ?? req.String);
    if (n === undefined) return;
    if (ranged) n = Math.min(max, Math.max(min, n));
    if (c.Type === 'Integer') n = Math.round(n);
    const position = ranged ? (n - min) / (max - min) : Math.min(1, Math.max(0, n));
    this.cache.update(component, {
      Name: name,
      Value: n,
      String: isNumeric(c) ? formatNumber(c, n) : String(n),
      Position: position,
    });
  }

  #setBool(component: string, name: string, on: boolean) {
    this.cache.update(component, { Name: name, Value: on ? 1 : 0, String: on ? 'true' : 'false', Position: on ? 1 : 0 });
  }
}
