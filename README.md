# qrwc-bridge

A stand-in Q-SYS Core for QRWC touch panels (qrwc-svelte, `@q-sys/qrwc`), so you can develop and
test a panel without a real Core.

Q-SYS Designer's Emulate mode doesn't serve QRWC: QSC's help says *"Connecting to a design using
QRWC is not supported in Emulation Mode"*. Emulate mode does serve QRC, the older JSON-RPC API on
TCP port 1710, and QRWC is the same JSON-RPC carried over a WebSocket. The bridge speaks QRWC to
panels and QRC to Designer.

| Mode      | What the panel talks to                                                   | Needs Designer |
| --------- | ------------------------------------------------------------------------- | -------------- |
| `emulate` | Your design running in Designer's Emulate mode (or any Core's QRC port)   | yes            |
| `mock`    | An in-memory design from a `qsys/design.json` schema or a snapshot        | no             |

Both modes serve a control page at `http://localhost:8080/`. Use it to see every control, set
values (in mock mode, this fakes the Core's feedback, Read Only controls included), drop the
panels, or take the "Core" offline to test the panel's connecting screen.

## Install

You need Node 22+ and pnpm (`npm install -g pnpm`, or `mise use -g pnpm`).

```sh
pnpm install          # also builds dist/
pnpm test
```

## Point the panel at it

In the qrwc-svelte project's `.env.local`:

```ini
VITE_QSYS_CORE_IP=localhost:8080
VITE_QSYS_SECURE=false
VITE_QSYS_API_KEY=
```

Then `pnpm dev` as usual. `pnpm qsys verify` and `pnpm qsys discover` work against the bridge too.
Put the real Core's address back before you `pnpm bundle`: `.env.local` is compiled into the
build.

To test on a real touch panel, use the bridge machine's IP address instead of `localhost`. The
bridge listens on every network interface by default; pass `--listen 127.0.0.1` to keep it local.

## Emulate mode

1. Open the design in Q-SYS Designer and press **F6** (Emulate).
2. On every component the panel uses, set **Code Access** (Script Access) to **External** or **All**.
   Otherwise QRC doesn't list it.
3. Start the bridge (see below), with `QRC_HOST` set to Designer's machine.

| You're on                       | Designer runs on                  | Start the bridge with                                                       |
| ------------------------------- | --------------------------------- | --------------------------------------------------------------------------- |
| Windows                         | the same PC                       | `pnpm start emulate`                                                        |
| Linux or Mac, Designer in a VM  | a Windows VM                      | `pnpm start emulate --qrc-host <VM IP>`, or `QRC_HOST=<VM IP> pnpm start emulate` |
| Anywhere                        | another PC on the network         | as above, with that PC's IP                                                 |
| In the background, with pm2     | any of the above                  | `QRC_HOST=<IP> pm2 start ecosystem.config.cjs --only qrwc-bridge-emulate` (see [pm2](#keep-it-running-with-pm2)) |

When Designer runs on a **different** machine (a VM included), allow inbound TCP 1710 in that
machine's Windows Firewall.

The bridge reconnects on its own. While Designer isn't in Emulate mode, it turns panels away the
way a Core that's starting up does, and qrwc-svelte keeps retrying.

**Debug tab.** In emulate mode the control page has a Debug tab: every JSON-RPC message between
the panels and the bridge on the left, and between the bridge and Designer on the right, with
connects and disconnects. Click a message to see its JSON. NoOps and Polls that report nothing are
left out (the bridge polls Designer 20 times a second) unless you tick *Show polls and NoOps*.
Tick *Hide polling* to hide every Poll and NoOp, Polls that report changes included, and see only
the presses (`Component.Set`), their answers and the connection setup.
Access keys and QRC passwords are blanked. The bridge keeps the last 1000 messages per side.

**What Emulate mode can't do.** There's no audio, so meters, levels and anything else computed
from audio stay still. Control logic, Lua scripts, snapshots and component controls work
(QSC: *Emulate Mode*).

## Mock mode

Mock mode needs only a design file (see below), and optionally a seed with starting values. No
Designer, no network, no firewall rules.

| You want                              | Start the bridge with                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| The example room                      | `pnpm start mock data/example.design.json --seed data/example.seed.json`             |
| Your design                           | `pnpm start mock path/to/qsys/design.json --seed seed.json`, or `node dist/cli.js mock …` |
| A snapshot of a real design           | as above, with `room.snapshot.json` in place of `design.json`                         |
| In the background, with pm2           | `DESIGN=data/room.snapshot.json pm2 start ecosystem.config.cjs --only qrwc-bridge-mock` (see [pm2](#keep-it-running-with-pm2)) |

The design can also come from `DESIGN`, and the seed from `SEED`. The seed is optional.

The design file is one of:

- **A qsys-qrwc-svelte schema** (`qsys/design.json`). It has the panel's own names and kinds, with
  default values: buttons off, text empty, knobs 0 (`gain` knobs run -100…20 dB, other knobs 0…100).
- **A snapshot** of a real design, with its real types, ranges and choices. Take one from
  Designer in Emulate mode (or from a Core's QRC port):

  ```sh
  node dist/cli.js snapshot --qrc-host <Designer's machine> -o data/room.snapshot.json
  ```

`--seed` (`SEED`) sets starting values: `{ "<Code Name>": { "<control>": value } }`. A value is
a boolean (button), a number (knob), a string (text), or
`{ "value", "string", "position", "min", "max", "choices" }`. A TPUG `tpug/tpug.json` works as a
seed too: its `baseline` is used. `data/example.design.json` with `data/example.seed.json` is
the qsys-qrwc-svelte room template.

Mock mode has no design logic. Pressing `PowerOn` doesn't turn `Power` on: set `Power` on the
control page instead. Fired triggers are listed at the bottom of the page. Writes do behave like a
Core's:

- A number sets `Value`, and `String` and `Position` follow, within `ValueMin`…`ValueMax`.
- `selector.N` buttons are exclusive.
- Panels can't write Read Only controls.

## Keep it running with pm2

To run the bridge in the background, restart it if it dies, and start it at boot: install pm2
(`npm install -g pm2`), `pnpm install`, then start **one** of the two apps in
`ecosystem.config.cjs` (they share the port):

```sh
pm2 start ecosystem.config.cjs --only qrwc-bridge-emulate   # or qrwc-bridge-mock
pm2 logs qrwc-bridge-emulate
pm2 save && pm2 startup     # start at boot: run the command pm2 startup prints
```

Settings come from the environment or a `.env` file next to the config (e.g.
`DESIGN=data/room.snapshot.json`). After changing them:
`pm2 restart qrwc-bridge-emulate --update-env`. After `git pull`, run `pnpm build` and restart.
An option error or a port in use stops the app instead of restarting it: see `pm2 logs`.

## Options

`node dist/cli.js --help` lists them all. Each is also an environment variable (handy with pm2):

| Flag                                | Env                           | Default                                   |
| ----------------------------------- | ----------------------------- | ----------------------------------------- |
| `--port`                            | `PORT`                        | 8080                                      |
| `--listen`                          | `LISTEN`                      | 0.0.0.0                                   |
| `--qrc-host` / `--qrc-port`         | `QRC_HOST` / `QRC_PORT`       | 127.0.0.1 / 1710                          |
| `--qrc-user` / `--qrc-password`     | `QRC_USER` / `QRC_PASSWORD`   | QRC Logon, only for a Core with Access Control |
| `--seed`                            | `SEED`                        |                                           |
| `--api-key`                         | `BRIDGE_API_KEY`              | Require this access key from panels, as a 10.5+ Core does. Panels without it get error -32600. |
| `--tls-cert` / `--tls-key`          | `TLS_CERT` / `TLS_KEY`        | Serve `wss://`, to test the production path with `VITE_QSYS_SECURE=true`. The browser must trust the certificate (e.g. `mkcert localhost`). |
| `-v`                                | `VERBOSE=1`                   | Log every Set and refused request         |

## How it works

QRWC (`@q-sys/qrwc`, MIT) is QRC's JSON-RPC over `ws(s)://<core>/qrc-public-api/v0`:

- The Core speaks first, with an `EngineStatus` notification.
- Every request carries `apiKey`.
- The client calls `Component.GetComponents` and `Component.GetControls`, adds every control to a
  change group, polls it every 35–350 ms, and sends `NoOp` every 5 s.

In emulate mode, the bridge keeps **one** QRC connection and **one** upstream change group, since QRC
allows four per connection. That group covers every control any panel watches, and the bridge
polls it every 50 ms into a shared cache. Each panel's change groups live in the bridge, so any
number of panels can connect.

Writes go straight to Designer (`Component.Set`), and are read back with `Component.Get` to
answer the panel.

```
src/session.ts       one panel: the QRWC side
src/qrc-backend.ts   emulate mode: the QRC side
src/mock-backend.ts  mock mode
src/server.ts        HTTP/WebSocket server, control page API
src/traffic.ts       the Debug tab's message log
src/design.ts        design.json / snapshot / seed loading
```

`pnpm test` runs the real `@q-sys/qrwc` client against both modes. Emulate mode is tested
against an in-process QRC stand-in for Designer (`test/helpers.ts`).

## Not covered yet

- Named Controls (`Control.Get/Set`). QRWC only uses component controls.
- Mixer, Snapshot and LoopPlayer QRC methods.
- The exact reply shapes a real Core's QRWC sends for `ChangeGroup.AddComponentControl` and
  `Component.Set` come from `@q-sys/qrwc`'s types, not from captured traffic. If a panel behaves
  differently on a real Core, capture the WebSocket frames (browser devtools > Network > WS) and
  compare.
