/**
 * Kontrola Host / Origin / Sec-Fetch-Site.
 *
 * - Host allowlist chrání před DNS rebindingem.
 * - Přesný Origin chrání mutační API a WS handshake před cizími stránkami,
 *   včetně preview na jiném localhost portu (je "same-site", cookie by se poslala).
 * - Sec-Fetch-Site (Chrome/Edge ho na localhost posílají) blokuje i čtecí útoky.
 */
export interface OriginPolicy {
  allowedHosts: ReadonlySet<string>;
  allowedOrigins: ReadonlySet<string>;
  isHostAllowed(host: string | undefined): boolean;
  isOriginAllowed(origin: string | undefined): boolean;
  /** true, pokud hlavička chybí (ne-prohlížečový klient) nebo je same-origin/none. */
  isFetchSiteAllowed(value: string | undefined): boolean;
  /** Kanonický host pro přesměrování (localhost:port), nebo null. */
  canonicalHost(host: string | undefined): string | null;
}

export function createOriginPolicy(ports: number[]): OriginPolicy {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  for (const p of ports) {
    for (const name of ['localhost', '127.0.0.1']) {
      hosts.add(`${name}:${p}`);
      origins.add(`http://${name}:${p}`);
    }
  }
  return {
    allowedHosts: hosts,
    allowedOrigins: origins,
    isHostAllowed: (host) => typeof host === 'string' && hosts.has(host.toLowerCase()),
    isOriginAllowed: (origin) => typeof origin === 'string' && origins.has(origin),
    isFetchSiteAllowed: (value) => value === undefined || value === 'same-origin' || value === 'none',
    canonicalHost: (host) => {
      if (!host) return null;
      const m = /^127\.0\.0\.1:(\d+)$/.exec(host);
      return m ? `localhost:${m[1]}` : null;
    },
  };
}
