import { signal } from '@preact/signals';
import { FLOW_CONTROL, TERMINAL_LIMITS, type TerminalRole, type TerminalServerMessage } from '@wsls/shared';
import { ApiRequestError, wsTicket, wsUrl } from './api';
import { BACKOFF, backoffDelay } from './backoff';

export type ConnState = 'connecting' | 'attached' | 'reconnecting' | 'failed' | 'exited' | 'closed';

/** Close kódy serveru, po kterých se znovu nepřipojujeme. */
const FINAL_CLOSE = new Set([4404, 4410, 4503]);

export interface TerminalSink {
  write(data: Uint8Array, cb: () => void): void;
  size(): { cols: number; rows: number };
}

/**
 * WebSocket spojení s jednou terminálovou relací.
 *
 * - výstup přichází jako binární rámce → přímo do xterm (write s callbackem)
 * - po zpracování ≥ 64 KB posílá ACK (flow control na serveru)
 * - při výpadku omezený exponenciální backoff; vstup během výpadku se ZAHAZUJE
 *   (nic se nefrontuje → po reconnectu se žádný příkaz neodešle podruhé)
 */
export class TerminalConnection {
  readonly state = signal<ConnState>('connecting');
  readonly role = signal<TerminalRole>('writer');
  readonly attempt = signal(0);
  readonly lastError = signal<string | null>(null);

  private ws: WebSocket | null = null;
  private timer: number | null = null;
  private disposed = false;
  private intentionalClose = false;
  private processed = 0;
  private lastSize: { cols: number; rows: number } | null = null;

  constructor(
    readonly sessionId: string,
    private readonly sink: TerminalSink,
    private readonly onAuthLost: () => void,
  ) {}

  start(): void {
    void this.connect();
  }

  /** Ruční nové připojení (tlačítko „Zkusit znovu“ / „Znovu připojit“). */
  retry(): void {
    if (this.timer) clearTimeout(this.timer);
    this.attempt.value = 0;
    this.intentionalClose = false;
    void this.connect();
  }

  input(data: string): void {
    if (this.state.value !== 'attached' || this.role.value !== 'writer') return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    // Velké vložení rozdělit pod limit zprávy.
    const max = TERMINAL_LIMITS.maxInputChars / 2;
    for (let i = 0; i < data.length; i += max) {
      ws.send(JSON.stringify({ type: 'input', data: data.slice(i, i + max) }));
    }
  }

  resize(cols: number, rows: number): void {
    const c = Math.max(TERMINAL_LIMITS.minCols, Math.min(TERMINAL_LIMITS.maxCols, cols));
    const r = Math.max(TERMINAL_LIMITS.minRows, Math.min(TERMINAL_LIMITS.maxRows, rows));
    if (this.lastSize && this.lastSize.cols === c && this.lastSize.rows === r) return;
    this.lastSize = { cols: c, rows: r };
    this.sendJson({ type: 'resize', cols: c, rows: r });
  }

  takeover(): void {
    this.sendJson({ type: 'takeover' });
  }

  /** Odpojí okno od relace; relace v tmux běží dál. */
  detach(): void {
    this.intentionalClose = true;
    this.sendJson({ type: 'detach' });
    this.ws?.close(1000);
    this.state.value = 'closed';
  }

  dispose(): void {
    this.disposed = true;
    this.intentionalClose = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close(1000);
    this.ws = null;
  }

  private sendJson(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async connect(): Promise<void> {
    if (this.disposed) return;
    this.state.value = this.attempt.value === 0 ? 'connecting' : 'reconnecting';
    let ticket: string;
    try {
      ticket = await wsTicket(`terminal:${this.sessionId}`);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        this.state.value = 'failed';
        this.lastError.value = 'Nepřihlášeno.';
        this.onAuthLost();
        return;
      }
      this.scheduleReconnect();
      return;
    }
    if (this.disposed) return;
    const { cols, rows } = this.sink.size();
    this.lastSize = { cols, rows };
    const ws = new WebSocket(
      wsUrl(`/ws/terminal/${this.sessionId}?ticket=${encodeURIComponent(ticket)}&cols=${cols}&rows=${rows}`),
    );
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.processed = 0;

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        const chunk = new Uint8Array(ev.data);
        this.sink.write(chunk, () => {
          this.processed += chunk.length;
          if (this.processed >= FLOW_CONTROL.ackEveryBytes) {
            this.sendJson({ type: 'ack', bytes: this.processed });
            this.processed = 0;
          }
        });
        return;
      }
      let msg: TerminalServerMessage;
      try {
        msg = JSON.parse(ev.data as string) as TerminalServerMessage;
      } catch {
        return;
      }
      if (msg.type === 'status') {
        this.state.value = 'attached';
        this.role.value = msg.role;
        this.attempt.value = 0;
        this.lastError.value = null;
      } else if (msg.type === 'exit') {
        this.state.value = 'exited';
        this.intentionalClose = true;
      } else if (msg.type === 'error') {
        this.lastError.value = msg.message;
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.disposed) return;
      if (FINAL_CLOSE.has(ev.code)) {
        this.state.value = ev.code === 4503 ? 'failed' : 'exited';
        return;
      }
      if (this.intentionalClose) {
        if (this.state.value !== 'exited') this.state.value = 'closed';
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    if (this.attempt.value >= BACKOFF.maxAttempts) {
      this.state.value = 'failed';
      this.lastError.value ??= 'Nepodařilo se obnovit spojení.';
      return;
    }
    this.state.value = 'reconnecting';
    const delay = backoffDelay(this.attempt.value);
    this.attempt.value++;
    this.timer = window.setTimeout(() => void this.connect(), delay);
  }
}
