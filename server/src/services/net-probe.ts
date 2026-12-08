import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';

/**
 * Sondy jen na loopback (127.0.0.1 a ::1) – žádné jiné cíle (ochrana proti SSRF).
 * Volající navíc omezuje porty na porty náhledu daného projektu.
 */
const LOOPBACK = ['127.0.0.1', '::1'] as const;

function tcpOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** Naslouchá na portu něco (IPv4 nebo IPv6 loopback)? */
export async function isPortListening(port: number, timeoutMs = 400): Promise<boolean> {
  const res = await Promise.all(LOOPBACK.map((h) => tcpOpen(h, port, timeoutMs)));
  return res.some(Boolean);
}

export interface HttpProbeResult {
  status: number;
  headers: IncomingHttpHeaders;
  host: string;
}

function httpGet(host: string, port: number, path: string, timeoutMs: number): Promise<HttpProbeResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: HttpProbeResult | null) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const req = request(
      {
        host,
        port,
        path,
        method: 'GET',
        // Host jako u prohlížeče – dev servery (Vite) kontrolují allowedHosts.
        headers: { host: `localhost:${port}`, accept: 'text/html,*/*', 'user-agent': 'wsl-studio-preview-check' },
        timeout: timeoutMs,
      },
      (res) => {
        finish({ status: res.statusCode ?? 0, headers: res.headers, host });
        res.destroy(); // tělo nepotřebujeme
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

/** HTTP GET na loopback; první odpověď vyhrává (IPv4, pak IPv6). */
export async function httpProbe(port: number, path: string, timeoutMs = 1500): Promise<HttpProbeResult | null> {
  for (const h of LOOPBACK) {
    const r = await httpGet(h, port, path, timeoutMs);
    if (r) return r;
  }
  return null;
}

/* ---------------- lze stránku vložit do iframe IDE? ---------------- */

/** Odpovídá zdrojový výraz CSP (host-source / scheme-source) originu? */
export function cspSourceMatches(source: string, origin: URL): boolean {
  const src = source.trim();
  if (src === '*') return true;
  if (/^[a-z][a-z0-9+.-]*:$/i.test(src)) return src.toLowerCase() === origin.protocol;
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|(?:\*\.)?[a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\*|\d+))?(\/.*)?$/i.exec(src);
  if (!m) return false;
  const [, scheme, host, port] = m;
  if (scheme && `${scheme.toLowerCase()}:` !== origin.protocol) return false;
  const h = host!.toLowerCase();
  const oh = origin.hostname.toLowerCase();
  if (h === '*') {
    /* libovolný host */
  } else if (h.startsWith('*.')) {
    if (!oh.endsWith(h.slice(1))) return false;
  } else if (h !== oh) return false;
  const oport = origin.port || (origin.protocol === 'https:' ? '443' : '80');
  if (port === '*') return true;
  if (port) return port === oport;
  return oport === (origin.protocol === 'https:' ? '443' : '80');
}

export interface FrameVerdict {
  frameable: boolean;
  reason: string | null;
}

/**
 * Vyhodnotí X-Frame-Options a CSP frame-ancestors odpovědi vůči originům IDE.
 * Ochrana cílové stránky se nikdy neobchází – jen se zjistí, zda ji prohlížeč vloží.
 */
export function frameVerdict(headers: IncomingHttpHeaders, ideOrigins: string[], previewOrigin: string): FrameVerdict {
  const cspRaw = headers['content-security-policy'];
  const csps = (Array.isArray(cspRaw) ? cspRaw : cspRaw ? [cspRaw] : []).flatMap((v) => v.split(','));
  const ancestors: string[][] = [];
  for (const csp of csps) {
    for (const directive of csp.split(';')) {
      const parts = directive.trim().split(/\s+/);
      if (parts[0]?.toLowerCase() === 'frame-ancestors') ancestors.push(parts.slice(1));
    }
  }
  const ide = ideOrigins.map((o) => new URL(o));
  if (ancestors.length) {
    // CSP frame-ancestors má přednost před X-Frame-Options; všechny politiky musí projít.
    for (const list of ancestors) {
      const ok = ide.some((o) =>
        list.some((s) => {
          if (s === "'none'") return false;
          if (s === "'self'") return o.origin === new URL(previewOrigin).origin;
          return cspSourceMatches(s, o);
        }),
      );
      if (!ok) return { frameable: false, reason: `Stránka zakazuje vložení (CSP frame-ancestors ${list.join(' ') || "'none'"}).` };
    }
    return { frameable: true, reason: null };
  }
  const xfoRaw = headers['x-frame-options'];
  const xfo = (Array.isArray(xfoRaw) ? xfoRaw.join(',') : (xfoRaw ?? '')).trim().toUpperCase();
  if (xfo.includes('DENY')) return { frameable: false, reason: 'Stránka zakazuje vložení (X-Frame-Options: DENY).' };
  if (xfo.includes('SAMEORIGIN')) {
    return { frameable: false, reason: 'Stránka povoluje vložení jen ze stejného originu (X-Frame-Options: SAMEORIGIN).' };
  }
  return { frameable: true, reason: null };
}
