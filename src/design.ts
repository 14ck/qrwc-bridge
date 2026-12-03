import fs from 'node:fs';
import path from 'node:path';
import type { ControlInit, MockBackend, MockDesign } from './mock-backend.ts';
import type { ComponentInfo, ControlState, EngineStatus } from './types.ts';

// The files mock mode can load:
//   - a snapshot (`qrwc-bridge snapshot`): every component and control of a real design, with
//     real types, ranges and choices
//   - a qsys-qrwc-svelte schema (`qsys/design.json`): only the names and kinds the UI uses, so
//     values start at defaults
// and, optionally, a seed of initial values in the shape of a TPUG `baseline`.

export const SNAPSHOT_FORMAT = 'qrwc-bridge-snapshot';

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  version: 1;
  taken: string;
  source: string;
  engineStatus: EngineStatus;
  components: (Omit<ComponentInfo, 'Controls'> & { Controls: ControlState[] })[];
}

interface SchemaControl {
  kind: 'button' | 'trigger' | 'knob' | 'text' | 'combo' | 'control';
  readOnly?: boolean;
  count?: number;
  first?: number;
  format?: string;
}

interface Schema {
  version: number;
  design: string;
  types: Record<string, { designer?: string; controls: Record<string, SchemaControl> }>;
  components: Record<string, string>;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Can't read ${file}: ${(e as Error).message}`);
  }
};

export function loadDesign(file: string): MockDesign {
  const data = readJson(file) as Partial<Snapshot> & Partial<Schema>;
  if (data.format === SNAPSHOT_FORMAT) return fromSnapshot(data as Snapshot);
  if (data.types && data.components) return fromSchema(data as Schema);
  throw new Error(`${file} is neither a qrwc-bridge snapshot nor a qsys/design.json schema`);
}

function fromSnapshot(s: Snapshot): MockDesign {
  return {
    status: { ...s.engineStatus, State: 'Active', IsEmulator: true, Platform: `${s.engineStatus.Platform ?? 'Core'} (qrwc-bridge mock)` },
    components: s.components.map(({ Controls, ...info }) => ({ info: { ...info, Controls: null }, controls: Controls })),
  };
}

// The same expansion as the schema tool's: "Name 1"…"Name n" for a counted entry.
function expand(key: string, c: SchemaControl): string[] {
  if (c.count === undefined) return [key];
  const first = c.first ?? 1, format = c.format ?? '{name} {i}';
  return Array.from({ length: c.count }, (_, i) => format.replaceAll('{name}', key).replaceAll('{i}', String(first + i)));
}

function defaultControl(name: string, c: SchemaControl): ControlState {
  const Direction = c.readOnly ? 'Read Only' : 'Read/Write';
  switch (c.kind) {
    case 'button':
      return { Name: name, Type: 'Boolean', Direction, Value: 0, String: 'false', Position: 0, ValueMin: 0, ValueMax: 1, StringMin: 'false', StringMax: 'true' };
    case 'trigger':
      return { Name: name, Type: 'Trigger', Direction, Value: 0, String: '', Position: 0 };
    case 'knob':
      // A gain in dB, like Q-SYS's Gain component; anything else 0…100.
      return /gain/i.test(name)
        ? { Name: name, Type: 'Float', Direction, Value: 0, String: '0.0dB', Position: 100 / 120, ValueMin: -100, ValueMax: 20, StringMin: '-100dB', StringMax: '20dB' }
        : { Name: name, Type: 'Float', Direction, Value: 0, String: '0', Position: 0, ValueMin: 0, ValueMax: 100, StringMin: '0', StringMax: '100' };
    case 'text':
      return { Name: name, Type: 'Text', Direction, Value: 0, String: '', Position: 0 };
    case 'combo':
      return { Name: name, Type: 'Text', Direction, Value: 0, String: '', Position: 0, Choices: [] };
    default:
      return { Name: name, Type: 'Float', Direction, Value: 0, String: '0', Position: 0 };
  }
}

function fromSchema(d: Schema): MockDesign {
  return {
    status: {
      Platform: 'qrwc-bridge mock',
      State: 'Active',
      DesignName: d.design,
      DesignCode: 'qrwc-bridge-mock',
      IsRedundant: false,
      IsEmulator: true,
      Status: { Code: 0, String: 'OK' },
    },
    components: Object.entries(d.components).map(([code, typeName]) => {
      const type = d.types[typeName];
      if (!type) throw new Error(`Component ${code} has type ${typeName}, which the schema doesn't define`);
      return {
        info: { Name: code, ID: code, Type: typeName, Properties: [], Controls: null, ControlSource: 0 },
        controls: Object.entries(type.controls).flatMap(([key, c]) => expand(key, c).map((n) => defaultControl(n, c))),
      };
    }),
  };
}

/**
 * Applies a seed file: `{ "<Code Name>": { "<control>": <ControlInit> } }`, or a TPUG tpug.json,
 * whose `baseline` has that shape. Returns warnings for names the design doesn't have.
 */
export function applySeed(backend: MockBackend, file: string): string[] {
  const data = readJson(file) as Record<string, unknown>;
  const seed = (path.basename(file) === 'tpug.json' || 'baseline' in data ? data.baseline : data) as Record<string, Record<string, ControlInit>>;
  const warnings: string[] = [];
  for (const [component, controls] of Object.entries(seed ?? {})) {
    for (const [name, init] of Object.entries(controls ?? {})) {
      try {
        backend.seed(component, name, init);
      } catch (e) {
        warnings.push(`${file}: ${(e as Error).message}`);
      }
    }
  }
  return warnings;
}
