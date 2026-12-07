import { describe, expect, it } from 'vitest';
import { createOriginPolicy } from '../../server/src/security/origin-policy.js';

describe('origin policy', () => {
  const p = createOriginPolicy([4170, 5173]);

  it('povolí jen loopback hosty na povolených portech', () => {
    expect(p.isHostAllowed('localhost:4170')).toBe(true);
    expect(p.isHostAllowed('127.0.0.1:5173')).toBe(true);
    expect(p.isHostAllowed('LOCALHOST:4170')).toBe(true);
    expect(p.isHostAllowed('localhost:4171')).toBe(false);
    expect(p.isHostAllowed('evil.example:4170')).toBe(false); // DNS rebinding
    expect(p.isHostAllowed('localhost')).toBe(false);
    expect(p.isHostAllowed(undefined)).toBe(false);
  });

  it('vyžaduje přesný origin', () => {
    expect(p.isOriginAllowed('http://localhost:4170')).toBe(true);
    expect(p.isOriginAllowed('http://localhost:5174')).toBe(false); // preview na jiném portu
    expect(p.isOriginAllowed('https://localhost:4170')).toBe(false);
    expect(p.isOriginAllowed('http://localhost:4170/')).toBe(false);
    expect(p.isOriginAllowed('null')).toBe(false);
    expect(p.isOriginAllowed(undefined)).toBe(false);
  });

  it('Sec-Fetch-Site', () => {
    expect(p.isFetchSiteAllowed(undefined)).toBe(true);
    expect(p.isFetchSiteAllowed('same-origin')).toBe(true);
    expect(p.isFetchSiteAllowed('none')).toBe(true);
    expect(p.isFetchSiteAllowed('same-site')).toBe(false);
    expect(p.isFetchSiteAllowed('cross-site')).toBe(false);
  });

  it('kanonický host', () => {
    expect(p.canonicalHost('127.0.0.1:4170')).toBe('localhost:4170');
    expect(p.canonicalHost('localhost:4170')).toBeNull();
  });
});
