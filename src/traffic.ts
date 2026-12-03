// The raw JSON-RPC messages between panels, the bridge and the design, for the control page's
// Debug tab (GET /api/traffic).

export type TrafficSide = 'panel' | 'design';
/** rx: the bridge received it. tx: the bridge sent it. event: a connection came or went. */
export type TrafficDir = 'rx' | 'tx' | 'event';

export interface TrafficEntry {
  seq: number;
  time: number;
  side: TrafficSide;
  dir: TrafficDir;
  /** Which panel (its label), or the design's host:port. */
  who: string;
  /** The request's method; for a response, the method it answers. */
  method?: string;
  text: string;
}

// Per side: at most this many messages, and this many characters in all.
const MAX_ENTRIES = 1000;
const MAX_CHARS = 8_000_000;
const MAX_TEXT = 200_000;

// Keep secrets off the page: the bridge's own access key, and QRC Logon's password.
const SECRET = /("(?:apiKey|Password)"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
const ANSWER = /"(?:result|error)"\s*:/;
const EMPTY_CHANGES = /"Changes"\s*:\s*\[\s*\]/;

export class Traffic {
  /**
   * Record NoOps and change-group Polls that report nothing too. Off by default: the bridge polls
   * Designer every 50 ms and each panel polls the bridge, which would push everything else out.
   */
  polls = false;
  #seq = 0;
  #sides: Record<TrafficSide, { entries: TrafficEntry[]; chars: number }> = {
    panel: { entries: [], chars: 0 },
    design: { entries: [], chars: 0 },
  };

  get seq() {
    return this.#seq;
  }

  record(side: TrafficSide, dir: TrafficDir, who: string, text: string, method?: string) {
    if (!this.polls && dir !== 'event' && Traffic.isPoll(text, method)) return;
    text = text.replace(SECRET, '$1"…"');
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}… (${text.length} characters, cut)`;
    const s = this.#sides[side];
    s.entries.push({ seq: ++this.#seq, time: Date.now(), side, dir, who, method, text });
    s.chars += text.length;
    while (s.entries.length > MAX_ENTRIES || s.chars > MAX_CHARS) s.chars -= s.entries.shift()!.text.length;
  }

  /** Both sides' entries after `seq`, oldest first. */
  since(seq: number): TrafficEntry[] {
    return [...this.#sides.panel.entries, ...this.#sides.design.entries].filter((e) => e.seq > seq).sort((a, b) => a.seq - b.seq);
  }

  /** A NoOp, a Poll request, or a Poll answer with no changes. */
  static isPoll(text: string, method?: string) {
    if (method === 'NoOp') return true;
    return method === 'ChangeGroup.Poll' && (!ANSWER.test(text) || EMPTY_CHANGES.test(text));
  }
}
