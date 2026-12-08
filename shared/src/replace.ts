/**
 * Nahrazování v projektu: stejná logika pro náhled v klientu i zápis na serveru.
 * Hledá se přes rg (Rust regex), nahrazuje JS RegExp sestaveným ze stejného dotazu – proto server před zápisem
 * porovná počet shod s výsledkem hledání a soubory s jiným počtem přeskočí (dialekty se liší jen v okrajových případech).
 * Jako rg (bez --multiline) se pracuje po řádcích – shoda nikdy nepřekročí konec řádku.
 */

export interface ReplaceQuery {
  q: string;
  regex: boolean;
  case: boolean;
  word: boolean;
}

const WORD_CHAR = '[\\p{L}\\p{N}\\p{M}_]';

/** JS RegExp (flag g, u, případně i) odpovídající dotazu rg. U neplatného regexu vyhodí SyntaxError. */
export function buildMatcher(q: ReplaceQuery): RegExp {
  let src = q.regex ? q.q : q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (q.word) src = `(?<!${WORD_CHAR})(?:${src})(?!${WORD_CHAR})`;
  return new RegExp(src, q.case ? 'gu' : 'giu');
}

/**
 * Náhrada pro jednu shodu. Literálně u prostého textu; u regexu `$1`–`$99`, `$<jméno>`, `$&` a `$$`
 * (jako String.prototype.replace; neexistující skupina zůstane doslova).
 */
export function expandReplacement(template: string, m: RegExpExecArray, regex: boolean): string {
  if (!regex) return template;
  return template.replace(/\$(\$|&|<([^>]+)>|(\d{1,2}))/g, (all, what: string, name?: string, num?: string) => {
    if (what === '$') return '$';
    if (what === '&') return m[0];
    if (name !== undefined) return m.groups && name in m.groups ? (m.groups[name] ?? '') : all;
    let n = Number(num);
    // „$12“ bez 12 skupin = skupina 1 + „2“
    if (n >= m.length && num!.length === 2) {
      const one = Number(num![0]);
      if (one >= 1 && one < m.length) return (m[one] ?? '') + num![1];
      return all;
    }
    if (n < 1 || n >= m.length) return all;
    return m[n] ?? '';
  });
}

export class EmptyMatchError extends Error {
  constructor() {
    super('Výraz může odpovídat prázdnému textu – takové nahrazení se nepodporuje.');
  }
}

/** Všechny shody v jednom řádku (bez \n). Prázdná shoda → EmptyMatchError. */
export function matchLine(line: string, re: RegExp): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m[0].length === 0) throw new EmptyMatchError();
    out.push(m);
  }
  return out;
}

/** Nahradí po řádcích; vrací nový text a počet náhrad. */
export function replaceInText(content: string, q: ReplaceQuery, replacement: string): { text: string; count: number } {
  const re = buildMatcher(q);
  let count = 0;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const ms = matchLine(line, re);
    if (!ms.length) continue;
    let out = '';
    let pos = 0;
    for (const m of ms) {
      out += line.slice(pos, m.index) + expandReplacement(replacement, m, q.regex);
      pos = m.index + m[0].length;
    }
    lines[i] = out + line.slice(pos);
    count += ms.length;
  }
  return { text: lines.join('\n'), count };
}

/**
 * Náhled náhrad v řádku z výsledku hledání: pro každý rozsah z rg náhrada, nebo null, když JS regex
 * na stejném místě nenašel stejnou shodu (např. odlišný dialekt nebo oříznutý náhled).
 */
export function previewReplacements(text: string, ranges: [number, number][], q: ReplaceQuery, replacement: string): (string | null)[] {
  let ms: RegExpExecArray[];
  try {
    ms = matchLine(text, buildMatcher(q));
  } catch {
    return ranges.map(() => null);
  }
  return ranges.map(([a, b]) => {
    const m = ms.find((x) => x.index === a && x.index + x[0].length === b);
    return m ? expandReplacement(replacement, m, q.regex) : null;
  });
}
