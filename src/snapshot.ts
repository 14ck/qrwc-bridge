import { SNAPSHOT_FORMAT, type Snapshot } from './design.ts';
import { QrcClient } from './qrc-client.ts';
import type { ComponentInfo, ControlState, EngineStatus } from './types.ts';

export interface SnapshotOptions {
  host: string;
  port: number;
  user?: string;
  password?: string;
}

/**
 * Reads every component and control a design shares over QRC (Designer in Emulate mode, or a
 * Core), so mock mode can serve the real names, types, ranges and choices without Designer.
 */
export async function takeSnapshot(opt: SnapshotOptions): Promise<Snapshot> {
  const client = await QrcClient.connect(opt.host, opt.port);
  try {
    if (opt.user) await client.request('Logon', { User: opt.user, Password: opt.password ?? '' });
    const engineStatus = await client.request<EngineStatus>('StatusGet', 0);
    const infos = await client.request<ComponentInfo[]>('Component.GetComponents', 'test');
    const components: Snapshot['components'] = [];
    for (const info of infos) {
      const r = await client.request<{ Controls?: ControlState[] }>('Component.GetControls', { Name: info.Name });
      components.push({ ...info, Controls: r?.Controls ?? [] });
    }
    return {
      format: SNAPSHOT_FORMAT,
      version: 1,
      taken: new Date().toISOString(),
      source: `${opt.host}:${opt.port}`,
      engineStatus,
      components,
    };
  } finally {
    client.close();
  }
}
