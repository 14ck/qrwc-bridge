export interface Log {
  info(msg: string): void;
  warn(msg: string): void;
  debug(msg: string): void;
}

const stamp = () => new Date().toISOString().slice(11, 23);

export function createLog(verbose = false): Log {
  return {
    info: (msg) => console.log(`${stamp()} ${msg}`),
    warn: (msg) => console.warn(`${stamp()} WARN ${msg}`),
    debug: (msg) => {
      if (verbose) console.log(`${stamp()} ${msg}`);
    },
  };
}

export const silentLog: Log = { info() {}, warn() {}, debug() {} };
