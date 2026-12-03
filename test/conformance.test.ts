// The real @q-sys/qrwc client against the bridge: what qrwc-svelte does on a panel.
import { afterEach, describe, expect, it } from 'vitest';
import { bridge, mockBackend, qrwc, until } from './helpers.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

async function setup(apiKey?: string) {
  const backend = mockBackend();
  const server = await bridge(backend, apiKey);
  cleanup.push(() => server.close());
  return { backend, server };
}

describe('@q-sys/qrwc against mock mode', () => {
  it('connects and reads every component and control', async () => {
    const { server } = await setup();
    const q = await qrwc(server.url);
    cleanup.push(() => q.close());
    expect(q.engineStatus.DesignName).toBe('RoomTemplate');
    expect(Object.keys(q.components).sort()).toEqual(['ProgramGain', 'Room']);
    expect(Object.keys(q.components.Room!.controls)).toContain('Power');
    expect(q.components.ProgramGain!.controls.gain!.state).toMatchObject({ Type: 'Float', ValueMin: -100, ValueMax: 20 });
  });

  it('writes a knob, a button and text, and sees the new state', async () => {
    const { server, backend } = await setup();
    const q = await qrwc(server.url);
    cleanup.push(() => q.close());
    const gain = q.components.ProgramGain!.controls.gain!;
    expect(await gain.update(-6)).toMatchObject({ Value: -6, String: '-6.0dB' });
    expect(await gain.update({ Position: 0.5 })).toMatchObject({ Value: -40 });
    const mic = q.components.Room!.controls.MicMute!;
    expect((await mic.update(true)).Bool).toBe(true);
    expect(backend.cache.get('Room', 'MicMute')?.Value).toBe(1);
    await q.components.Room!.controls.PowerOn!.update(1);
    expect(backend.pressed).toEqual(['Room PowerOn']);
  });

  it('pushes feedback set on the bridge (the Core) to the panel', async () => {
    const { server } = await setup();
    const q = await qrwc(server.url);
    cleanup.push(() => q.close());
    const power = q.components.Room!.controls.Power!;
    const updates: boolean[] = [];
    power.on('update', (s) => updates.push(s.Bool));
    const r = await fetch(`${server.http}/api/set`, { method: 'POST', body: JSON.stringify({ component: 'Room', control: 'Power', value: true }) });
    expect(r.ok).toBe(true);
    await until(() => power.state.Bool);
    expect(updates).toEqual([true]);
  });

  it('keeps two panels in step', async () => {
    const { server } = await setup();
    const a = await qrwc(server.url), b = await qrwc(server.url);
    cleanup.push(() => a.close(), () => b.close());
    await a.components.ProgramGain!.controls.mute!.update(true);
    await until(() => b.components.ProgramGain!.controls.mute!.state.Bool);
  });

  it('requires the access key when one is set', async () => {
    const { server } = await setup('secret');
    expect(await import('@q-sys/qrwc').then(({ Qrwc }) => Qrwc.createQrwc({ socket: new WebSocket(server.url), apiKey: 'wrong' }))).toBeUndefined();
    const q = await qrwc(server.url, 'secret');
    cleanup.push(() => q.close());
    expect(Object.keys(q.components)).toHaveLength(2);
  });
});
