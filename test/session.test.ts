// The wire protocol, frame by frame, with a raw WebSocket.
import { afterEach, describe, expect, it } from 'vitest';
import { bridge, mockBackend } from './helpers.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

async function client(apiKey?: string) {
  const server = await bridge(mockBackend(), apiKey);
  cleanup.push(() => server.close());
  const ws = new WebSocket(server.url);
  const inbox: any[] = [];
  const waiters: (() => void)[] = [];
  ws.addEventListener('message', (e) => { inbox.push(JSON.parse(String(e.data))); waiters.splice(0).forEach((w) => w()); });
  cleanup.push(() => ws.close());
  const next = async () => { while (!inbox.length) await new Promise<void>((r) => waiters.push(r)); return inbox.shift(); };
  let id = 0;
  const rpc = async (method: string, params?: unknown, key = apiKey) => {
    ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id: `r${++id}`, ...(key ? { apiKey: key } : {}) }));
    return next();
  };
  return { ws, server, next, rpc };
}

describe('QRWC session', () => {
  it('speaks first with EngineStatus', async () => {
    const { next } = await client();
    expect(await next()).toMatchObject({ jsonrpc: '2.0', method: 'EngineStatus', params: { State: 'Active', DesignName: 'RoomTemplate' } });
  });

  it('answers the heartbeat and echoes string ids', async () => {
    const { next, rpc } = await client();
    await next();
    expect(await rpc('NoOp', {})).toEqual({ jsonrpc: '2.0', id: 'r1', result: true });
  });

  it('reports every control on the first Poll, then only changes', async () => {
    const { next, rpc } = await client();
    await next();
    await rpc('ChangeGroup.AddComponentControl', { Id: 'g', Component: { Name: 'Room', Controls: [{ Name: 'Power' }, { Name: 'Source' }] } });
    const first = await rpc('ChangeGroup.Poll', { Id: 'g' });
    expect(first.result.Changes.map((c: any) => c.Name)).toEqual(['Power', 'Source']);
    expect(first.result.Changes[0]).toEqual({ Component: 'Room', Name: 'Power', Value: 0, String: 'false', Position: 0 });
    expect((await rpc('ChangeGroup.Poll', { Id: 'g' })).result.Changes).toEqual([]);
    const set = await rpc('Component.Set', { ResponseValues: true, Name: 'Room', Controls: [{ Name: 'Source', Value: 3 }] });
    expect(set.result).toEqual([{ Component: 'Room', Name: 'Source', Value: 3, String: '3', Position: 0.03 }]);
    // QRWC only raises its update event from Poll, so the change must still be in the next one.
    expect((await rpc('ChangeGroup.Poll', { Id: 'g' })).result.Changes).toEqual([{ Component: 'Room', Name: 'Source', Value: 3, String: '3', Position: 0.03 }]);
  });

  it('takes text as Value, as qrwc-svelte sends it', async () => {
    const { next, rpc } = await client();
    await next();
    await rpc('Component.Set', { ResponseValues: true, Name: 'Room', Controls: [{ Name: 'Name', Value: 'Boardroom' }] }).then((r) => expect(r.error).toMatchObject({ code: -32602 }));
    const r = await rpc('Component.Set', { ResponseValues: true, Name: 'ProgramGain', Controls: [{ Name: 'gain', String: '-3' }] });
    expect(r.result[0]).toMatchObject({ Value: -3 });
  });

  it('returns QRC errors for unknown names and methods', async () => {
    const { next, rpc } = await client();
    await next();
    expect((await rpc('Component.GetControls', { Name: 'Nope' })).error).toMatchObject({ code: 7 });
    expect((await rpc('ChangeGroup.AddComponentControl', { Id: 'g', Component: { Name: 'Room', Controls: [{ Name: 'Nope' }] } })).error).toMatchObject({ code: 8 });
    expect((await rpc('ChangeGroup.Poll', { Id: 'missing' })).error).toMatchObject({ code: 6 });
    expect((await rpc('Mixer.SetCrossPointGain', {})).error).toMatchObject({ code: -32601 });
  });

  it('rejects a missing or wrong access key with -32600', async () => {
    const { next, rpc } = await client('k');
    await next();
    expect((await rpc('NoOp', {}, '')).error).toEqual({ code: -32600, message: 'Authentication required' });
    expect((await rpc('NoOp', {}, 'x')).error).toEqual({ code: -32600, message: 'Authentication failed' });
    expect((await rpc('NoOp', {}, 'k')).result).toBe(true);
  });

  it('drops panels and refuses new ones while offline', async () => {
    const { ws, server, next } = await client();
    await next();
    const closed = new Promise((r) => ws.addEventListener('close', r));
    await fetch(`${server.http}/api/offline`, { method: 'POST', body: JSON.stringify({ offline: true }) });
    await closed;
    const again = new WebSocket(server.url);
    const code = await new Promise<number>((r) => again.addEventListener('close', (e) => r(e.code)));
    expect(code).toBe(1013);
  });
});
