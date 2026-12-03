// Emulate mode: @q-sys/qrwc → bridge → QRC (a stub standing in for Q-SYS Designer).
import { afterEach, describe, expect, it } from 'vitest';
import { silentLog } from '../src/log.ts';
import { QrcBackend } from '../src/qrc-backend.ts';
import { bridge, qrcStub, qrwc, until } from './helpers.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function setup() {
  const stub = await qrcStub();
  cleanup.push(() => stub.close());
  const backend = new QrcBackend({ host: '127.0.0.1', port: stub.port, log: silentLog, pollMs: 20 });
  backend.start();
  cleanup.push(() => backend.close());
  await until(() => !!backend.status());
  const server = await bridge(backend);
  cleanup.push(() => server.close());
  return { stub, backend, server };
}

describe('emulate mode', () => {
  it('passes the design through and reports it as emulated', async () => {
    const { server } = await setup();
    const q = await qrwc(server.url);
    cleanup.push(() => q.close());
    expect(q.engineStatus).toMatchObject({ DesignName: 'StubDesign', IsEmulator: true });
    expect(Object.keys(q.components).sort()).toEqual(['ProgramGain', 'Room']);
  });

  it('shares one upstream change group, batched per component', async () => {
    const { server, stub } = await setup();
    const adds = () => stub.methods.filter((m) => m === 'ChangeGroup.AddComponentControl').length;
    const a = await qrwc(server.url);
    cleanup.push(() => a.close());
    const first = adds();
    // 12 controls, batched: far fewer upstream calls than one per control.
    expect(first).toBeLessThanOrEqual(4);
    const b = await qrwc(server.url);
    cleanup.push(() => b.close());
    // The second panel's controls are already watched: nothing more upstream.
    expect(adds()).toBe(first);
  });

  it('sets controls on Designer and polls Designer-side changes back', async () => {
    const { server, stub } = await setup();
    const q = await qrwc(server.url);
    cleanup.push(() => q.close());
    expect(await q.components.ProgramGain!.controls.gain!.update(-12)).toMatchObject({ Value: -12, String: '-12.0dB' });
    expect(stub.mock.cache.get('ProgramGain', 'gain')?.Value).toBe(-12);
    // A script in the design turns the room on.
    stub.mock.seed('Room', 'Power', true);
    await until(() => q.components.Room!.controls.Power!.state.Bool);
  });

  it('drops panels when Designer goes away and serves them again when it is back', async () => {
    const { server, stub, backend } = await setup();
    const q = await qrwc(server.url);
    let closed = false;
    q.on('disconnected', () => (closed = true));
    stub.drop();
    await until(() => closed && !backend.status());
    // Panels are turned away until the bridge reconnects (1 s backoff).
    await until(() => !!backend.status(), 4000);
    const again = await qrwc(server.url);
    cleanup.push(() => again.close());
    await again.components.Room!.controls.MicMute!.update(true);
    await until(() => stub.mock.cache.get('Room', 'MicMute')?.Value === 1);
  });

  it('turns panels away while there is no Designer', async () => {
    const stub = await qrcStub();
    const port = stub.port;
    await stub.close();
    const backend = new QrcBackend({ host: '127.0.0.1', port, log: silentLog });
    backend.start();
    cleanup.push(() => backend.close());
    const server = await bridge(backend);
    cleanup.push(() => server.close());
    const ws = new WebSocket(server.url);
    const code = await new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
    expect(code).toBe(1013);
  });
});
