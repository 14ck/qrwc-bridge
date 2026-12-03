import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySeed, loadDesign, SNAPSHOT_FORMAT } from '../src/design.ts';
import { silentLog } from '../src/log.ts';
import { MockBackend } from '../src/mock-backend.ts';
import { mockBackend } from './helpers.ts';

const tmp = (name: string, data: unknown) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrwc-bridge-')), name);
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
};

describe('mock design', () => {
  it('expands counted schema controls with their format', async () => {
    const file = tmp('design.json', {
      version: 1, design: 'D', managedBy: 'agent',
      types: { Sources: { controls: { selector: { kind: 'button', count: 3, first: 0, format: '{name}.{i}' }, Name: { kind: 'text', count: 2 } } } },
      components: { Src: 'Sources' },
    });
    const m = new MockBackend(loadDesign(file), silentLog);
    expect((await m.controls('Src')).map((c) => c.Name)).toEqual(['selector.0', 'selector.1', 'selector.2', 'Name 1', 'Name 2']);
  });

  it('keeps selector buttons exclusive', async () => {
    const file = tmp('design.json', {
      version: 1, design: 'D', managedBy: 'agent',
      types: { Sources: { controls: { selector: { kind: 'button', count: 3, first: 0, format: '{name}.{i}' } } } },
      components: { Src: 'Sources' },
    });
    const m = new MockBackend(loadDesign(file), silentLog);
    await m.set('Src', [{ Name: 'selector.1', Value: 1 }]);
    await m.set('Src', [{ Name: 'selector.2', Value: true }]);
    expect((await m.controls('Src')).map((c) => c.Value)).toEqual([0, 0, 1]);
  });

  it('clamps knobs to their range and keeps String and Position in step', async () => {
    const m = mockBackend();
    const [g] = await m.set('ProgramGain', [{ Name: 'gain', Value: 50 }]);
    expect(g).toMatchObject({ Value: 20, String: '20.0dB', Position: 1 });
  });

  it('refuses panel writes to Read Only controls, but not the bridge page', async () => {
    const m = mockBackend();
    await expect(m.set('Room', [{ Name: 'Power', Value: 1 }])).rejects.toMatchObject({ code: -32602 });
    m.seed('Room', 'Power', true);
    expect(m.cache.get('Room', 'Power')?.Value).toBe(1);
  });

  it('applies a seed file or a tpug.json baseline, warning about unknown names', () => {
    const m = mockBackend();
    const warnings = applySeed(m, tmp('tpug.json', { baseline: { Room: { Name: 'Boardroom', Nope: 1 }, ProgramGain: { gain: { position: 0.5 } } } }));
    expect(m.cache.get('Room', 'Name')?.String).toBe('Boardroom');
    expect(m.cache.get('ProgramGain', 'gain')?.Value).toBe(-40);
    expect(warnings).toHaveLength(1);
  });

  it('loads a snapshot with its real control metadata', async () => {
    const file = tmp('snapshot.json', {
      format: SNAPSHOT_FORMAT, version: 1, taken: '', source: 'x',
      engineStatus: { Platform: 'Core 110f', State: 'Active', DesignName: 'Real' },
      components: [{ Name: 'Mixer', Type: 'mixer', Properties: [], Controls: [{ Name: 'input.1.mute', Type: 'Boolean', Direction: 'Read/Write', Value: 1, String: 'muted', Position: 1 }] }],
    });
    const m = new MockBackend(loadDesign(file), silentLog);
    expect(m.status()).toMatchObject({ DesignName: 'Real', IsEmulator: true });
    expect((await m.components())[0]).toMatchObject({ Name: 'Mixer', Controls: null });
    expect(m.cache.get('Mixer', 'input.1.mute')?.String).toBe('muted');
  });
});
