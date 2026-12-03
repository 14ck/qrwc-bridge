import net from 'node:net';
import { Qrwc } from '@q-sys/qrwc';
import { loadDesign } from '../src/design.ts';
import { silentLog } from '../src/log.ts';
import { MockBackend } from '../src/mock-backend.ts';
import { QRWC_PATH, startServer, type BridgeServer } from '../src/server.ts';
import type { Backend } from '../src/backend.ts';
import type { ControlState, EngineStatus } from '../src/types.ts';

export const EXAMPLE = new URL('../data/example.design.json', import.meta.url).pathname;

export const mockBackend = () => new MockBackend(loadDesign(EXAMPLE), silentLog);

export async function bridge(backend: Backend, apiKey?: string): Promise<BridgeServer & { url: string; http: string }> {
  const server = await startServer({ backend, port: 0, listen: '127.0.0.1', apiKey, log: silentLog });
  return { ...server, close: server.close, url: `ws://127.0.0.1:${server.port}${QRWC_PATH}`, http: `http://127.0.0.1:${server.port}` };
}

/** The real QRWC client, as qrwc-svelte drives it: its own socket, fast polling. */
export async function qrwc(url: string, apiKey?: string) {
  const q = await Qrwc.createQrwc({ socket: new WebSocket(url), pollingInterval: 35, apiKey });
  if (!q) throw new Error('Qrwc.createQrwc failed');
  return q;
}

export const until = async (check: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/**
 * A stand-in for Q-SYS Designer's QRC port: JSON-RPC over TCP with null-terminated messages,
 * serving a MockBackend's design. Change groups behave like QRC's: the first Poll reports every
 * control, later ones what changed. Records every method it receives.
 */
export async function qrcStub(listen = { host: '127.0.0.1', port: 0 }, status: EngineStatus = { Platform: 'Emulator', State: 'Active', DesignName: 'StubDesign', DesignCode: 'x', IsRedundant: false, IsEmulator: true, Status: { Code: 0, String: 'OK' } }) {
  const mock = mockBackend();
  const methods: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    const groups = new Map<string, Map<string, { c: string; n: string; sent: number }>>();
    let buf = '';
    const reply = (id: unknown, body: object) => sock.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\0');
    sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'EngineStatus', params: status }) + '\0');
    sock.on('data', async (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\0')) !== -1) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        methods.push(m.method);
        try {
          const p = m.params;
          let result: unknown = true;
          switch (m.method) {
            case 'StatusGet': result = status; break;
            case 'NoOp': break;
            case 'Component.GetComponents': result = await mock.components(); break;
            case 'Component.GetControls': result = { Name: p.Name, Controls: await mock.controls(p.Name) }; break;
            case 'Component.Get': result = { Name: p.Name, Controls: await mock.get(p.Name, p.Controls.map((c: ControlState) => c.Name)) }; break;
            case 'Component.Set': await mock.set(p.Name, p.Controls); break;
            case 'ChangeGroup.AddComponentControl': {
              let g = groups.get(p.Id);
              if (!g) groups.set(p.Id, (g = new Map()));
              for (const { Name } of p.Component.Controls) {
                await mock.watch(p.Component.Name, [Name]);
                g.set(`${p.Component.Name}:${Name}`, { c: p.Component.Name, n: Name, sent: 0 });
              }
              break;
            }
            case 'ChangeGroup.Poll': {
              const changes = [];
              for (const e of groups.get(p.Id)?.values() ?? []) {
                const v = mock.cache.version(e.c, e.n);
                if (v !== e.sent) { e.sent = v; changes.push(mock.cache.change(e.c, e.n)); }
              }
              result = { Id: p.Id, Changes: changes };
              break;
            }
            default: throw Object.assign(new Error('Method not found'), { code: -32601 });
          }
          reply(m.id, { result });
        } catch (e) {
          reply(m.id, { error: { code: (e as { code?: number }).code ?? -32603, message: (e as Error).message } });
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(listen.port, listen.host, r));
  return {
    mock,
    methods,
    port: (server.address() as net.AddressInfo).port,
    /** Drop every connection, as when Designer leaves Emulate mode. */
    drop: () => { for (const s of sockets) s.destroy(); },
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
