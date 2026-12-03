// Shapes of the JSON-RPC payloads QRWC and QRC share. Field names are Q-SYS's (PascalCase).

export type ControlValue = number | string | boolean;

/** One control, as Component.GetControls returns it. Only Name is always present. */
export interface ControlState {
  Name: string;
  Type?: string;
  Direction?: string;
  Value?: ControlValue;
  String?: string;
  Position?: number;
  ValueMin?: number;
  ValueMax?: number;
  StringMin?: string;
  StringMax?: string;
  Choices?: string[];
  [extra: string]: unknown;
}

/** One entry in a ChangeGroup.Poll result. */
export interface ControlChange extends Partial<ControlState> {
  Component: string;
  Name: string;
}

export interface ComponentInfo {
  Name: string;
  ID?: string;
  Type: string;
  Properties: { Name: string; Value: string; PrettyName?: string }[];
  Controls?: null;
  ControlSource?: number;
}

export interface EngineStatus {
  Platform?: string;
  State: string;
  DesignName?: string;
  DesignCode?: string;
  IsRedundant?: boolean;
  IsEmulator?: boolean;
  Status?: { Code: number; String: string };
}

/** One control in a Component.Set request. */
export interface SetRequest {
  Name: string;
  Value?: ControlValue;
  String?: string;
  Position?: number;
  Ramp?: number;
  [extra: string]: unknown;
}

/** A JSON-RPC error to send back to the client, with QRC's error codes. */
export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// QRC error codes (Q-SYS help: QRC > Error Codes) plus the JSON-RPC standard ones.
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  ServerError: -32603,
  UnknownChangeGroup: 6,
  UnknownComponent: 7,
  UnknownControl: 8,
} as const;
