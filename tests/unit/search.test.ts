import { describe, expect, it } from 'vitest';
import { fuzzyMatch } from '../../server/src/services/search-service.js';
import { IgnoreRules } from '../../server/src/services/ignore.js';

describe('fuzzyMatch', () => {
  it('preferuje shodu v názvu souboru', () => {
    const a = fuzzyMatch('main', 'src/main.ts')!;
    const b = fuzzyMatch('main', 'domain/other.ts')!;
    expect(a.score).toBeGreaterThan(b.score);
    expect(a.matches).toEqual([4, 5, 6, 7]);
  });
  it('subsekvence a neshoda', () => {
    expect(fuzzyMatch('scts', 'src/scene.ts')).not.toBeNull();
    expect(fuzzyMatch('xyz', 'src/scene.ts')).toBeNull();
    expect(fuzzyMatch('ČEŠ', 'docs/čeština.md')).not.toBeNull();
  });
});

describe('IgnoreRules', () => {
  const r = new IgnoreRules(['.git'], ['node_modules', 'dist', 'docs/generated', '*.log']);
  it('názvy kdekoli, cesty od kořene', () => {
    expect(r.isHidden('.git')).toBe(true);
    expect(r.isExcluded('packages/a/node_modules')).toBe(true);
    expect(r.isExcluded('docs/generated')).toBe(true);
    expect(r.isExcluded('x/docs/generated')).toBe(false);
    expect(r.isExcluded('app.log')).toBe(true);
    expect(r.isIgnoredDeep('node_modules/vite/index.js')).toBe(true);
    expect(r.isIgnoredDeep('src/main.ts')).toBe(false);
  });
});
