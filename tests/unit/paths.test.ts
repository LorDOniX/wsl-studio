import { describe, expect, it } from 'vitest';
import { normalizeRelativePath } from '@wsls/shared';

describe('normalizeRelativePath', () => {
  it('normalizuje běžné cesty', () => {
    expect(normalizeRelativePath('src/main.ts')).toEqual({ ok: true, path: 'src/main.ts' });
    expect(normalizeRelativePath('./src//a/./b.ts')).toEqual({ ok: true, path: 'src/a/b.ts' });
    expect(normalizeRelativePath('')).toEqual({ ok: true, path: '' });
    expect(normalizeRelativePath('složka s mezerou/čeština.ts')).toEqual({ ok: true, path: 'složka s mezerou/čeština.ts' });
    expect(normalizeRelativePath('-dash/file')).toEqual({ ok: true, path: '-dash/file' });
  });

  it.each([
    ['../etc/passwd'],
    ['src/../../x'],
    ['a/..'],
    ['/etc/passwd'],
    ['C:\\Windows'],
    ['C:/Windows'],
    ['\\\\server\\share'],
    ['a\0b'],
    ['x'.repeat(5000)],
  ])('odmítne %j', (input) => {
    expect(normalizeRelativePath(input).ok).toBe(false);
  });
});
