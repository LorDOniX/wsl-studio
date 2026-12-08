import { describe, expect, it } from 'vitest';
import { buildMatcher, expandReplacement, previewReplacements, replaceInText, ContentReplaceRequest } from '@wsls/shared';

const q = (text: string, o: Partial<{ regex: boolean; case: boolean; word: boolean }> = {}) => ({ q: text, regex: false, case: false, word: false, ...o });

describe('nahrazování – sdílená logika', () => {
  it('prostý text: speciální znaky doslova, bez rozlišení velikosti, $ v náhradě doslova', () => {
    const r = replaceInText('a.b(c) A.B(C) axb\n', q('a.b(c)'), '$1 & $$');
    expect(r).toEqual({ text: '$1 & $$ $1 & $$ axb\n', count: 2 });
    expect(replaceInText('Foo foo', q('foo', { case: true }), 'x')).toEqual({ text: 'Foo x', count: 1 });
  });

  it('celá slova včetně diakritiky', () => {
    expect(replaceInText('kůň koňský kůň_x kůň.', q('kůň', { word: true }), 'pes')).toEqual({ text: 'pes koňský kůň_x pes.', count: 2 });
    expect(replaceInText('žába', q('ž', { word: true }), 'x').count).toBe(0);
  });

  it('regex: skupiny $1, $<jméno>, $&, $$; shoda nikdy přes konec řádku', () => {
    const r = replaceInText('let a = 1;\nlet bb = 22;\n', q('let (?<n>\\w+) = (\\d+)', { regex: true }), 'const $<n> = $2 /* $& */ $$');
    expect(r.text).toBe('const a = 1 /* let a = 1 */ $;\nconst bb = 22 /* let bb = 22 */ $;\n');
    expect(r.count).toBe(2);
    expect(replaceInText('a\nb', q('a\\s*b', { regex: true }), 'x').count).toBe(0);
    // $12 bez 12 skupin = skupina 1 + „2“; neexistující skupina zůstane
    expect(replaceInText('ab', q('(a)(b)', { regex: true }), '$12|$3|$<x>')).toEqual({ text: 'a2|$3|$<x>', count: 1 });
  });

  it('CRLF a BOM zůstanou, $ před \\r neodpovídá (jako rg bez --crlf)', () => {
    const r = replaceInText('foo\r\nfoo\r\n', q('foo'), 'bar');
    expect(r.text).toBe('bar\r\nbar\r\n');
    expect(replaceInText('foo\r\n', q('foo$', { regex: true }), 'x').count).toBe(0);
  });

  it('prázdná shoda se odmítne, neplatný regex vyhodí výjimku', () => {
    expect(() => replaceInText('abc', q('x*', { regex: true }), 'y')).toThrow(/prázdnému/);
    expect(() => buildMatcher(q('(', { regex: true }))).toThrow(SyntaxError);
  });

  it('náhled: náhrada podle rozsahů z rg, neshodný rozsah → null', () => {
    const text = 'id = 10; id = 20';
    const p = previewReplacements(
      text,
      [
        [5, 7],
        [14, 16],
        [0, 2],
      ],
      q('\\d+', { regex: true }),
      '<$&>',
    );
    expect(p).toEqual(['<10>', '<20>', null]);
    expect(expandReplacement('$1', /(x)/.exec('x')!, false)).toBe('$1');
  });

  it('schéma požadavku: potvrzení, bez konců řádků v náhradě, limit souborů', () => {
    const base = { q: 'a', replacement: 'b', files: [{ path: 'a.ts', expected: 1 }], confirm: true };
    expect(ContentReplaceRequest.parse(base)).toMatchObject({ regex: false, files: [{ capped: false }] });
    expect(ContentReplaceRequest.safeParse({ ...base, confirm: false }).success).toBe(false);
    expect(ContentReplaceRequest.safeParse({ ...base, replacement: 'a\nb' }).success).toBe(false);
    expect(ContentReplaceRequest.safeParse({ ...base, replacement: 'a\tb' }).success).toBe(true);
    expect(ContentReplaceRequest.safeParse({ ...base, files: [] }).success).toBe(false);
  });
});
