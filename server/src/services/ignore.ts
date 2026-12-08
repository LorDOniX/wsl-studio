import picomatch from 'picomatch';

type Test = (input: string) => boolean;

/**
 * Ignorovací pravidla Exploreru/watcheru/hledání.
 * Vzor bez '/' se porovnává s názvem položky (kdekoli ve stromu), vzor s '/' s celou relativní cestou.
 */
export class IgnoreRules {
  private readonly hideName: Test;
  private readonly hidePath: Test;
  private readonly exclName: Test;
  private readonly exclPath: Test;

  constructor(
    readonly hide: string[],
    readonly exclude: string[],
  ) {
    const split = (list: string[]) => ({
      names: list.filter((p) => !p.includes('/')),
      paths: list.filter((p) => p.includes('/')).map((p) => p.replace(/^\/+|\/+$/g, '')),
    });
    const h = split(hide);
    const e = split(exclude);
    const opts = { dot: true };
    const none: Test = () => false;
    const mk = (list: string[]): Test => {
      if (!list.length) return none;
      const m = picomatch(list, opts);
      return (input) => m(input) === true;
    };
    this.hideName = mk(h.names);
    this.hidePath = mk(h.paths);
    this.exclName = mk(e.names);
    this.exclPath = mk(e.paths);
  }

  isHidden(rel: string, name = rel.slice(rel.lastIndexOf('/') + 1)): boolean {
    return this.hideName(name) || this.hidePath(rel);
  }

  isExcluded(rel: string, name = rel.slice(rel.lastIndexOf('/') + 1)): boolean {
    return this.exclName(name) || this.exclPath(rel);
  }

  /** true, pokud je skrytá/vyloučená položka nebo některý z jejích předků. */
  isIgnoredDeep(rel: string): boolean {
    if (!rel) return false;
    const parts = rel.split('/');
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (this.isHidden(acc, part) || this.isExcluded(acc, part)) return true;
    }
    return false;
  }

  /** Glob vzory pro `rg --glob '!…'`. */
  rgExcludeGlobs(): string[] {
    return [...this.hide, ...this.exclude].map((p) => (p.includes('/') ? `!/${p.replace(/^\/+/, '')}` : `!${p}`));
  }
}
