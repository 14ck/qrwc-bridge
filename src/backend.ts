import type { EventEmitter } from 'node:events';
import type { ControlCache } from './cache.ts';
import type { ComponentInfo, ControlState, EngineStatus, SetRequest } from './types.ts';

export interface BackendEvents {
  /** The design's status changed: the server sends it to every panel as EngineStatus. */
  status: [EngineStatus];
  /** The design went away: the server closes every panel's socket, as a Core going offline would. */
  down: [string];
}

/**
 * Where the design lives: Q-SYS Designer in Emulate mode (QrcBackend) or memory (MockBackend).
 * Sessions read current values from `cache`, which the backend keeps up to date for every control
 * passed to `watch`.
 */
export interface Backend extends EventEmitter<BackendEvents> {
  readonly mode: 'emulate' | 'mock';
  readonly cache: ControlCache;
  /** undefined while there is no design to talk to: the server then turns panels away. */
  status(): EngineStatus | undefined;
  components(): Promise<ComponentInfo[]>;
  controls(component: string): Promise<ControlState[]>;
  get(component: string, names: string[]): Promise<ControlState[]>;
  /** Writes the controls and resolves with their new state. `force` lets the bridge's own UI write Read Only controls. */
  set(component: string, controls: SetRequest[], options?: { force?: boolean }): Promise<ControlState[]>;
  /** Keeps these controls' values current in `cache`. Rejects for an unknown component or control. */
  watch(component: string, names: string[]): Promise<void>;
  close(): void;
}
