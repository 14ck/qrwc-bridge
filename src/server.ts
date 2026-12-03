import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { Backend } from './backend.ts';
import type { Log } from './log.ts';
import { MockBackend, type ControlInit } from './mock-backend.ts';
import { Session } from './session.ts';
import type { Traffic } from './traffic.ts';
import { RpcError } from './types.ts';

export const QRWC_PATH = '/qrc-public-api/v0';
const UI_FILE = new URL('../ui/index.html', import.meta.url);

export interface ServerOptions {
  backend: Backend;
  port: number;
  listen: string;
  apiKey?: string;
  tls?: { cert: string; key: string };
  log: Log;
  /** Serves GET/POST /api/traffic for the Debug tab. */
  traffic?: Traffic;
}

export interface BridgeServer {
  port: number;
  sessions: Set<Session>;
  close(): Promise<void>;
}

const readBody = (req: http.IncomingMessage) =>
  new Promise<unknown>((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new RpcError(400, 'Body must be JSON'));
      }
    });
    req.on('error', reject);
  });

/**
 * Serves QRWC at /qrc-public-api/v0 like a Core, plus the bridge's web page at / and its JSON API:
 *   GET  /api/info                        mode, design status, connected panels, offline flag
 *   GET  /api/components                  the design's components
 *   GET  /api/controls?component=<name>   one component's controls, with current values
 *   POST /api/set      {component, control, value}   set a control as the Core would (mock: any
 *                                                     ControlInit, Read Only included)
 *   POST /api/offline  {offline: true|false}         drop panels and refuse new ones, like a Core
 *                                                     that's offline or rebooting
 *   POST /api/disconnect                             drop panels once; they reconnect
 *   GET  /api/traffic?after=<seq>         messages to and from panels and the design (emulate)
 *   POST /api/traffic  {polls: true|false}            also record NoOps and empty Polls
 */
export async function startServer(opt: ServerOptions): Promise<BridgeServer> {
  const { backend, log, traffic } = opt;
  const sessions = new Set<Session>();
  let offline = false;
  let nextId = 1;

  const dropAll = (reason: string) => {
    for (const s of sessions) s.close(1001, reason);
  };

  const onStatus = (status: Parameters<Session['sendStatus']>[0]) => {
    for (const s of sessions) s.sendStatus(status);
  };
  const onDown = (reason: string) => dropAll(`Q-SYS went away: ${reason}`);
  backend.on('status', onStatus);
  backend.on('down', onDown);

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const api = async (req: http.IncomingMessage, url: URL): Promise<unknown> => {
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /api/info':
        return {
          mode: backend.mode,
          status: backend.status() ?? null,
          panels: [...sessions].map((s) => s.label),
          offline,
          traffic: !!traffic,
          pressed: backend instanceof MockBackend ? backend.pressed.slice(-20) : undefined,
        };
      case 'GET /api/components':
        return backend.components();
      case 'GET /api/controls':
        return backend.controls(url.searchParams.get('component') ?? '');
      case 'POST /api/set': {
        const b = (await readBody(req)) as { component?: string; control?: string; value?: ControlInit };
        if (!b.component || !b.control || b.value === undefined) throw new RpcError(400, 'Need component, control and value');
        if (backend instanceof MockBackend) backend.seed(b.component, b.control, b.value);
        else {
          const v = b.value;
          const set = typeof v === 'object' ? { Name: b.control, Value: v.value, String: v.string, Position: v.position } : { Name: b.control, Value: v };
          await backend.set(b.component, [set]);
        }
        return backend.cache.get(b.component, b.control) ?? true;
      }
      case 'POST /api/offline': {
        const b = (await readBody(req)) as { offline?: boolean };
        offline = b.offline === true;
        if (offline) dropAll('Core offline (qrwc-bridge)');
        log.info(offline ? 'Offline: refusing panels.' : 'Online: accepting panels.');
        return { offline };
      }
      case 'POST /api/disconnect':
        dropAll('Dropped by qrwc-bridge');
        return true;
      case 'GET /api/traffic':
        if (!traffic) throw new RpcError(404, 'No traffic log: only in emulate mode');
        return { seq: traffic.seq, polls: traffic.polls, entries: traffic.since(Number(url.searchParams.get('after')) || 0) };
      case 'POST /api/traffic': {
        if (!traffic) throw new RpcError(404, 'No traffic log: only in emulate mode');
        const b = (await readBody(req)) as { polls?: boolean };
        traffic.polls = b.polls === true;
        return { polls: traffic.polls };
      }
      default:
        throw new RpcError(404, `No route ${route}`);
    }
  };

  const handler: http.RequestListener = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://bridge');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(UI_FILE));
      return;
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
    try {
      json(res, 200, await api(req, url));
    } catch (e) {
      const code = e instanceof RpcError && e.code >= 400 && e.code < 600 ? e.code : 400;
      json(res, code, { error: (e as Error).message });
    }
  };

  const server = opt.tls
    ? https.createServer({ cert: fs.readFileSync(opt.tls.cert), key: fs.readFileSync(opt.tls.key) }, handler)
    : http.createServer(handler);

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://bridge');
    if (url.pathname !== QRWC_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const label = `panel ${nextId++} (${req.socket.remoteAddress ?? '?'})`;
      const status = backend.status();
      // A Core that's starting up opens the socket and closes it at once; qrwc-svelte retries.
      if (offline || !status) {
        log.debug(`${label} turned away: ${offline ? 'offline' : 'no design'}`);
        traffic?.record('panel', 'event', label, `Turned away: ${offline ? 'the bridge is offline' : 'no design'}`);
        ws.close(1013, offline ? 'Core offline' : 'Q-SYS design not available');
        return;
      }
      const session = new Session(ws, { backend, apiKey: opt.apiKey, log, label, traffic });
      sessions.add(session);
      log.info(`${label} connected (${sessions.size} connected)`);
      traffic?.record('panel', 'event', label, 'Connected');
      ws.on('close', (code, reason) => {
        sessions.delete(session);
        log.info(`${label} disconnected (${sessions.size} connected)`);
        traffic?.record('panel', 'event', label, `Disconnected (${code}${reason.length ? ` ${reason}` : ''})`);
      });
      session.sendStatus(status);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opt.port, opt.listen, () => resolve());
  });

  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    close: () =>
      new Promise<void>((resolve) => {
        backend.off('status', onStatus);
        backend.off('down', onDown);
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
