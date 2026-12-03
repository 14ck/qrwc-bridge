import type { ControlChange, ControlState } from './types.ts';

// Fields that describe a control rather than its current value. A change-group Poll leaves them out.
const STATIC_FIELDS = new Set(['Name', 'Type', 'Direction', 'ValueMin', 'ValueMax', 'StringMin', 'StringMax']);

interface Entry {
  state: ControlState;
  version: number;
}

const same = (a: unknown, b: unknown) =>
  a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));

/**
 * The last known state of every control the bridge has seen, shared by every panel. Each change
 * bumps the control's version, and each change group remembers the version it last sent, so a
 * Poll returns exactly what changed since that group's previous Poll.
 */
export class ControlCache {
  #components = new Map<string, Map<string, Entry>>();
  #clock = 0;

  get(component: string, name: string): ControlState | undefined {
    return this.#components.get(component)?.get(name)?.state;
  }

  /** 0 for a control the cache has never seen. */
  version(component: string, name: string): number {
    return this.#components.get(component)?.get(name)?.version ?? 0;
  }

  /** Merges `fields` into the control. Returns true, and bumps its version, if anything changed. */
  update(component: string, fields: ControlState): boolean {
    let controls = this.#components.get(component);
    if (!controls) this.#components.set(component, (controls = new Map()));
    const entry = controls.get(fields.Name);
    if (!entry) {
      controls.set(fields.Name, { state: { ...fields }, version: ++this.#clock });
      return true;
    }
    let changed = false;
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && !same(entry.state[k], v)) {
        entry.state[k] = v;
        changed = true;
      }
    }
    if (changed) entry.version = ++this.#clock;
    return changed;
  }

  /** The control's current value fields, as a Poll reports them. */
  change(component: string, name: string): ControlChange {
    const state = this.get(component, name) ?? { Name: name };
    const out: ControlChange = { Component: component, Name: name };
    for (const [k, v] of Object.entries(state)) if (!STATIC_FIELDS.has(k)) out[k] = v;
    return out;
  }

  components(): string[] {
    return [...this.#components.keys()];
  }

  controls(component: string): ControlState[] {
    return [...(this.#components.get(component)?.values() ?? [])].map((e) => e.state);
  }

  clear() {
    this.#components.clear();
  }
}
