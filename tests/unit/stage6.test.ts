import { describe, expect, it } from 'vitest';
import { ContentSearchQuery, TscConfigPath } from '@wsls/shared';
import { buildPreview, contentSearchArgs, RgJsonCollector, CONTENT_MAX_MATCHES } from '../../server/src/services/search-service.js';
import { parseTscOutput, stripJsonc } from '../../server/src/services/tsc-service.js';
import { redact } from '../../server/src/log.js';

const rgMatch = (path: string, line: string, n: number, subs: [number, number][]) =>
  JSON.stringify({
    type: 'match',
    data: { path: { text: path }, lines: { text: line }, line_number: n, submatches: subs.map(([start, end]) => ({ match: { text: '' }, start, end })) },
  });

describe('hledání v obsahu – náhled a sběr výsledků', () => {
  it('bajtové offsety rg → UTF-16 v náhledu i ve sloupci pro editor', () => {
    const line = 'žluťoučký foo kůň foo\n';
    const buf = Buffer.from(line);
    // „žluťoučký “ = 10 znaků, ale 14 bajtů
    const m = buildPreview(
      line,
      buf,
      [
        [14, 17],
        [24, 27],
      ],
      3,
    );
    expect(m).toMatchObject({ line: 3, col: 11, length: 3, text: 'žluťoučký foo kůň foo', cutStart: false, cutEnd: false });
    expect(m.ranges.map(([a, b]) => m.text.slice(a, b))).toEqual(['foo', 'foo']);
  });

  it('emoji (surrogate páry) a odsazení', () => {
    const line = '\t\t😀 x = "😀foo"\r\n';
    const buf = Buffer.from(line);
    const start = Buffer.from('\t\t😀 x = "😀').length;
    const m = buildPreview(line, buf, [[start, start + 3]], 1);
    expect(m.text.startsWith('😀')).toBe(true); // odsazení pryč
    expect(m.text.slice(...m.ranges[0]!)).toBe('foo');
    expect(m.col).toBe('\t\t😀 x = "😀'.length + 1);
    expect(m.text.endsWith('"')).toBe(true); // bez \r
  });

  it('dlouhý řádek: výřez kolem shody, sloupec v celém řádku', () => {
    const line = 'x'.repeat(5000) + 'foo' + 'y'.repeat(5000);
    const m = buildPreview(line, Buffer.from(line), [[5000, 5003]], 1);
    expect(m.text.length).toBeLessThanOrEqual(240);
    expect(m.cutStart && m.cutEnd).toBe(true);
    expect(m.text.slice(...m.ranges[0]!)).toBe('foo');
    expect(m.col).toBe(5001);
  });

  it('collector: seskupení podle souboru, limit shod, neplatné UTF-8 cesty se přeskočí', () => {
    const c = new RgJsonCollector();
    expect(c.push(JSON.stringify({ type: 'begin', data: { path: { text: './a.ts' } } }))).toBe(true);
    c.push(rgMatch('./a.ts', 'foo\n', 1, [[0, 3]]));
    c.push(rgMatch('./a.ts', 'a foo\n', 2, [[2, 5]]));
    c.push(JSON.stringify({ type: 'match', data: { path: { bytes: '/w==' }, lines: { text: 'foo' }, line_number: 1, submatches: [] } }));
    c.push(rgMatch('./b/c.ts', 'foo\n', 7, [[0, 3]]));
    c.push('nesmysl');
    expect(c.files.map((f) => [f.path, f.matches.length])).toEqual([
      ['a.ts', 2],
      ['b/c.ts', 1],
    ]);
    let ok = true;
    for (let i = 0; i < CONTENT_MAX_MATCHES && ok; i++) ok = c.push(rgMatch('./d.ts', 'foo\n', i + 1, [[0, 3]]));
    expect(ok).toBe(false);
    expect(c.truncated).toBe(true);
    expect(c.totalMatches).toBe(CONTENT_MAX_MATCHES);
  });

  it('argumenty rg: dotaz jen jako hodnota --regexp, globy, vyloučení z konfigurace nakonec', () => {
    const q = ContentSearchQuery.parse({ q: '-rf --pre=sh', include: 'src/**, *.ts', exclude: '*.test.ts,!docs/**' });
    const args = contentSearchArgs(q, ['!node_modules']);
    expect(args).toContain('--fixed-strings');
    expect(args).toContain('--ignore-case');
    expect(args.slice(-4)).toEqual(['--regexp', '-rf --pre=sh', '--', '.']);
    const globs = args.flatMap((a, i) => (a === '--glob' ? [args[i + 1]] : []));
    expect(globs).toEqual(['src/**', '*.ts', '!*.test.ts', 'docs/**', '!node_modules']);
    expect(args).not.toContain('--pre');
    const r = contentSearchArgs(ContentSearchQuery.parse({ q: 'a.b', regex: '1', case: '1', word: 'true' }), []);
    expect(r).toEqual(expect.arrayContaining(['--case-sensitive', '--word-regexp']));
    expect(r).not.toContain('--fixed-strings');
  });

  it('schéma dotazu: bez konců řádků a řídicích znaků, limit globů', () => {
    expect(ContentSearchQuery.safeParse({ q: 'a\nb' }).success).toBe(false);
    expect(ContentSearchQuery.safeParse({ q: '' }).success).toBe(false);
    expect(ContentSearchQuery.safeParse({ q: 'x', include: Array(21).fill('a').join(',') }).success).toBe(false);
    expect(ContentSearchQuery.parse({ q: ' mezera ' }).q).toBe(' mezera ');
  });
});

describe('tsc – parser a tsconfig', () => {
  const root = '/home/u/p';
  it('diagnostiky s umístěním, pokračovací řádky, globální chyby, soubory mimo projekt', () => {
    const out = [
      "src/a b.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  Type 'x' is not assignable to type 'y'.",
      'src/čeština.ts(10,1): warning TS6133: unused',
      '../shared/x.ts(1,2): error TS2307: Cannot find module.',
      '/home/u/p/src/abs.ts(5,5): error TS1005: ; expected.',
      "error TS5083: Cannot read file '/home/u/p/tsconfig.base.json'.",
      '',
    ].join('\n');
    const d = parseTscOutput(out, root);
    expect(d).toHaveLength(5);
    expect(d[0]).toMatchObject({ path: 'src/a b.ts', line: 3, col: 7, severity: 'error', code: 'TS2322' });
    expect(d[0]!.message).toContain("\n  Type 'x'");
    expect(d[1]).toMatchObject({ path: 'src/čeština.ts', severity: 'warning' });
    expect(d[2]).toMatchObject({ path: null, file: '../shared/x.ts' });
    expect(d[3]).toMatchObject({ path: 'src/abs.ts' });
    expect(d[4]).toMatchObject({ path: null, file: null, code: 'TS5083' });
  });

  it('JSONC: komentáře a koncové čárky, řetězce s // zůstanou', () => {
    const cfg = JSON.parse(
      stripJsonc(`{
      // komentář
      "files": [], /* blok */
      "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json", },],
      "x": "http://a//b \\" /* ne */",
    }`),
    );
    expect(cfg.files).toEqual([]);
    expect(cfg.references).toHaveLength(2);
    expect(cfg.x).toBe('http://a//b " /* ne */');
  });

  it('cesta k tsconfigu jen v projektu', () => {
    expect(TscConfigPath.safeParse('tsconfig.app.json').success).toBe(true);
    expect(TscConfigPath.safeParse('packages/a/tsconfig.json').success).toBe(true);
    expect(TscConfigPath.safeParse('../tsconfig.json').success).toBe(false);
    expect(TscConfigPath.safeParse('a/../../tsconfig.json').success).toBe(false);
    expect(TscConfigPath.safeParse('/etc/tsconfig.json').success).toBe(false);
    expect(TscConfigPath.safeParse('tsconfig.js').success).toBe(false);
  });
});

describe('redakce tajemství', () => {
  it('URL s přihlašovacími údaji, známé tokeny, hlavičky', () => {
    const t = redact(
      'remote: https://oauth2:glpat-abcdefghijklmnopqrst@gitlab.example.com/x.git ghp_' +
        'a'.repeat(36) +
        ' Authorization: token abc123 PRIVATE-TOKEN: xyz sk-ant-api03-' +
        'b'.repeat(30) +
        ' ?api_key=123',
    );
    expect(t).not.toMatch(/glpat-|ghp_a|abc123|xyz|sk-ant|=123/);
    expect(t).toContain('https://[redacted]@gitlab.example.com/x.git');
    expect(redact('cesta /home/u/p/src/main.ts:3 bez tajemství')).toBe('cesta /home/u/p/src/main.ts:3 bez tajemství');
  });

  it('hodnoty tajných proměnných prostředí', () => {
    process.env.WSLS_TEST_API_TOKEN = 'tajna-hodnota-123456';
    try {
      expect(redact('výstup: tajna-hodnota-123456 konec')).toBe('výstup: [redacted] konec');
    } finally {
      delete process.env.WSLS_TEST_API_TOKEN;
    }
  });
});
