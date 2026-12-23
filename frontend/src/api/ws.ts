import { Envelope, parseEnvelope } from '../types/protocol';

export type WsState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface WsOptions {
  baseUrl: string;
  token: string;
  getLastSeq: () => number;
  onEnvelope: (env: Envelope) => void;
  onStateChange: (state: WsState, rttMs?: number) => void;
  onReconnected?: () => void;
}

const PING_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 7_000;

export function buildWsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }
  if (trimmed.startsWith('https://')) {
    return `wss://${trimmed.slice('https://'.length)}/ws`;
  }
  if (trimmed.startsWith('http://')) {
    return `ws://${trimmed.slice('http://'.length)}/ws`;
  }
  return `${trimmed}/ws`;
}

/**
 * Reconnecting WebSocket client with Sec-WebSocket-Protocol token auth,
 * lastSeq cursor catch-up, 15s heartbeat + 7s pong watchdog, and
 * automatic wake-up / network-switch recovery for WAN & mobile tunnels.
 */
export class AgentSocket {
  private opts: WsOptions;
  private socket: WebSocket | null = null;
  private closedByUser = false;
  private hasConnectedOnce = false;
  private retryAttempt = 0;
  private retryTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongTimer: number | null = null;
  private lastPingSentAt = 0;
  private listenersBound = false;

  constructor(opts: WsOptions) {
    this.opts = opts;
  }

  connect(): void {
    this.closedByUser = false;
    this.bindLifecycleListeners();
    this.openSocket(false);
  }

  disconnect(): void {
    this.closedByUser = true;
    this.unbindLifecycleListeners();
    this.clearTimers();
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.opts.onStateChange('disconnected');
  }

  private handleWakeOrOnline = (): void => {
    if (this.closedByUser) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    const ws = this.socket;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      this.retryAttempt = 0;
      this.openSocket(true);
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      // Probe immediately to catch silently dropped NAT/Funnel/5G sockets within seconds.
      this.sendPing(ws, 4_000);
    }
  };

  private bindLifecycleListeners(): void {
    if (this.listenersBound || typeof window === 'undefined') return;
    this.listenersBound = true;
    window.addEventListener('online', this.handleWakeOrOnline);
    document.addEventListener('visibilitychange', this.handleWakeOrOnline);
  }

  private unbindLifecycleListeners(): void {
    if (!this.listenersBound || typeof window === 'undefined') return;
    this.listenersBound = false;
    window.removeEventListener('online', this.handleWakeOrOnline);
    document.removeEventListener('visibilitychange', this.handleWakeOrOnline);
  }

  private sendPing(ws: WebSocket, timeoutMs = PONG_TIMEOUT_MS): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      this.lastPingSentAt = Date.now();
      ws.send(JSON.stringify({ type: 'ping' }));
      this.clearPongTimer();
      this.pongTimer = window.setTimeout(() => {
        if (this.socket === ws && !this.closedByUser) {
          // Half-open zombie connection detected: force-close to trigger immediate reconnect.
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, timeoutMs);
    } catch {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  private openSocket(isReconnect: boolean): void {
    this.clearTimers();
    if (this.socket) {
      try {
        this.socket.onclose = null;
        this.socket.onerror = null;
        this.socket.onmessage = null;
        this.socket.onopen = null;
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }

    this.opts.onStateChange(isReconnect ? 'reconnecting' : 'connecting');

    const url = buildWsUrl(this.opts.baseUrl);
    const protocols = this.opts.token
      ? ['codex-remote.v1', `codex-remote.token.${this.opts.token}`]
      : ['codex-remote.v1'];

    const ws = new WebSocket(url, protocols);
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      const shouldRefresh = this.hasConnectedOnce || isReconnect;
      this.hasConnectedOnce = true;
      this.retryAttempt = 0;
      this.opts.onStateChange('connected');
      ws.send(JSON.stringify({ type: 'hello', lastSeq: this.opts.getLastSeq() }));
      if (shouldRefresh) {
        this.opts.onReconnected?.();
      }

      this.pingTimer = window.setInterval(() => {
        this.sendPing(ws, PONG_TIMEOUT_MS);
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      // Any inbound frame proves the tunnel is alive.
      this.clearPongTimer();
      try {
        const raw = JSON.parse(String(event.data));
        const env = parseEnvelope(raw);
        if (!env) return;
        if (env.type === 'pong' && this.lastPingSentAt > 0) {
          this.opts.onStateChange('connected', Math.max(1, Date.now() - this.lastPingSentAt));
        }
        this.opts.onEnvelope(env);
      } catch {
        // Ignore malformed frames safely.
      }
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.clearTimers();
      this.socket = null;
      if (this.closedByUser) {
        this.opts.onStateChange('disconnected');
        return;
      }
      this.opts.onStateChange('reconnecting');
      const delayMs = Math.min(8_000, Math.round(800 * Math.pow(1.6, this.retryAttempt)));
      this.retryAttempt += 1;
      this.retryTimer = window.setTimeout(() => this.openSocket(true), delayMs);
    };

    ws.onerror = () => {
      // onclose will handle reconnect
    };
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearPongTimer();
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}
