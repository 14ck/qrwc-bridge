#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import type { Backend } from './backend.ts';
import { applySeed, loadDesign } from './design.ts';
import { createLog } from './log.ts';
import { MockBackend } from './mock-backend.ts';
import { QrcBackend } from './qrc-backend.ts';
import { QRWC_PATH, startServer } from './server.ts';
import { takeSnapshot } from './snapshot.ts';
import { Traffic } from './traffic.ts';

const USAGE = `qrwc-bridge: a stand-in Q-SYS Core for QRWC panels (qrwc-svelte, @q-sys/qrwc)

Usage:
  qrwc-bridge emulate [--qrc-host <host>] [--qrc-port 1710] [options]
      Bridge panels to Q-SYS Designer in Emulate mode (F6), or any Core's QRC port.
  qrwc-bridge mock <design.json | snapshot.json> [--seed <seed.json | tpug.json>] [options]
      Serve a design from memory. No Designer needed.
  qrwc-bridge snapshot [--qrc-host <host>] [--qrc-port 1710] [-o snapshot.json]
      Save every component and control of the running design, for mock mode.

Options (each also as an environment variable):
  --port <n>            PORT            port panels connect to (default 8080)
  --listen <addr>       LISTEN          address to listen on (default 0.0.0.0: reachable from
                                        touch panels on the network)
  --qrc-host <host>     QRC_HOST        Designer's machine (default 127.0.0.1)
  --qrc-port <n>        QRC_PORT        QRC port (default 1710)
  --qrc-user <name>     QRC_USER        QRC Logon, only for a Core with Access Control
  --qrc-password <pw>   QRC_PASSWORD
  --seed <file>         SEED            mock: initial values ({ "Room": { "Name": "Boardroom" } })
  --api-key <key>       BRIDGE_API_KEY  require this access key from panels, as a Core does
  --tls-cert <file>     TLS_CERT        serve wss:// with this certificate (PEM) …
  --tls-key <file>      TLS_KEY         … and key
  -o, --out <file>                      snapshot: where to write (default snapshot.json)
  -v, --verbose         VERBOSE=1       log every Set and refused request
  -h, --help

Command: the first argument, or MODE. Mock design file: the second argument, or DESIGN.
Point a qrwc-svelte panel at it in .env.local:
  VITE_QSYS_CORE_IP=localhost:8080
  VITE_QSYS_SECURE=false            (true with --tls-cert)
`;

function fail(msg: string): never {
  console.error(`qrwc-bridge: ${msg}\n\nRun qrwc-bridge --help for usage.`);
  process.exit(2);
}

const { values: o, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        listen: { type: 'string' },
        'qrc-host': { type: 'string' },
        'qrc-port': { type: 'string' },
        'qrc-user': { type: 'string' },
        'qrc-password': { type: 'string' },
        seed: { type: 'string' },
        'api-key': { type: 'string' },
        'tls-cert': { type: 'string' },
        'tls-key': { type: 'string' },
        out: { type: 'string', short: 'o' },
        verbose: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    fail((e as Error).message);
  }
})();

if (o.help) {
  console.log(USAGE);
  process.exit(0);
}

const env = process.env;
const pick = (flag: string | undefined, name: string) => flag ?? (env[name] || undefined);
const int = (v: string | undefined, fallback: number, what: string) => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) fail(`${what} must be a port number, not "${v}"`);
  return n;
};

const command = positionals[0] ?? env.MODE;
const log = createLog(o.verbose ?? env.VERBOSE === '1');
const qrc = {
  host: pick(o['qrc-host'], 'QRC_HOST') ?? '127.0.0.1',
  port: int(pick(o['qrc-port'], 'QRC_PORT'), 1710, '--qrc-port'),
  user: pick(o['qrc-user'], 'QRC_USER'),
  password: pick(o['qrc-password'], 'QRC_PASSWORD'),
};

if (command === 'snapshot') {
  const out = o.out ?? 'snapshot.json';
  try {
    const snap = await takeSnapshot(qrc);
    fs.writeFileSync(out, JSON.stringify(snap, null, 2) + '\n');
    const controls = snap.components.reduce((n, c) => n + c.Controls.length, 0);
    console.log(`Wrote ${out}: design "${snap.engineStatus.DesignName}", ${snap.components.length} components, ${controls} controls.`);
    if (!snap.components.length) console.log('No components: set Code Access (Script Access) to External or All on the ones the panel uses.');
  } catch (e) {
    fail(`snapshot from ${qrc.host}:${qrc.port} failed: ${(e as Error).message}`);
  }
  process.exit(0);
}

let backend: Backend;
let traffic: Traffic | undefined;
if (command === 'emulate') {
  traffic = new Traffic();
  const b = new QrcBackend({ ...qrc, log, traffic });
  b.start();
  backend = b;
} else if (command === 'mock') {
  const file = positionals[1] ?? env.DESIGN;
  if (!file) fail('mock needs a design file: a qsys/design.json schema or a snapshot.json');
  let m: MockBackend;
  try {
    m = new MockBackend(loadDesign(file), log);
  } catch (e) {
    fail((e as Error).message);
  }
  const seed = pick(o.seed, 'SEED');
  if (seed) for (const w of applySeed(m, seed)) log.warn(w);
  const names = (await m.components()).map((c) => c.Name);
  log.info(`Mock design "${m.status().DesignName}" from ${file}: ${names.join(', ') || 'no components'}`);
  backend = m;
} else {
  fail(command ? `unknown command "${command}"` : 'give a command: emulate, mock or snapshot');
}

const certFile = pick(o['tls-cert'], 'TLS_CERT'), keyFile = pick(o['tls-key'], 'TLS_KEY');
if (!!certFile !== !!keyFile) fail('--tls-cert and --tls-key go together');
const tls = certFile && keyFile ? { cert: certFile, key: keyFile } : undefined;
const port = int(pick(o.port, 'PORT'), 8080, '--port');
const listen = pick(o.listen, 'LISTEN') ?? '0.0.0.0';

try {
  const server = await startServer({ backend, port, listen, apiKey: pick(o['api-key'], 'BRIDGE_API_KEY'), tls, log, traffic });
  const scheme = tls ? 'wss' : 'ws', web = tls ? 'https' : 'http';
  log.info(`Panels: ${scheme}://localhost:${server.port}${QRWC_PATH}  (VITE_QSYS_CORE_IP=localhost:${server.port}, VITE_QSYS_SECURE=${!!tls})`);
  log.info(`Control page: ${web}://localhost:${server.port}/`);
  if (command === 'emulate') log.info(`Q-SYS: QRC at ${qrc.host}:${qrc.port}`);
  const stop = async () => {
    backend.close();
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (e) {
  fail(`can't listen on ${listen}:${port}: ${(e as Error).message}`);
}
