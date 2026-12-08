import { describe, expect, it } from 'vitest';
import { gitEnv, gitError, parseStatusV2, type GitRunResult } from '../../server/src/services/git.js';
import { GitBranchName, GitCommitRequest, TerminalPrefill } from '@wsls/shared';

const run = (stderr: string, stdout = '', extra: Partial<GitRunResult> = {}): GitRunResult => ({
  code: 1,
  stdout: Buffer.from(stdout),
  stderr,
  truncated: false,
  timedOut: false,
  ...extra,
});

describe('parseStatusV2', () => {
  it('hlavička větve, změny, přejmenování (NUL), konflikty, nesledované – cesty s mezerami a češtinou', () => {
    const out = [
      '# branch.oid 1234567890abcdef',
      '# branch.head feature/č 1',
      '# branch.upstream origin/feature/č 1',
      '# branch.ab +2 -3',
      '1 .M N... 100644 100644 100644 aaa aaa a b.ts',
      '1 A. N... 000000 100644 100644 000 bbb -dash.ts',
      '2 R. N... 100644 100644 100644 ccc ccc R100 nový název.ts',
      'starý název.ts',
      'u UU N... 100644 100644 100644 100644 d1 d2 d3 konflikt.ts',
      '1 .M S.M. 160000 160000 160000 eee eee vendor/sub',
      '? soubor s * a ?.ts',
      '! ignorovaný.log',
      '',
    ].join('\0');
    const s = parseStatusV2(out);
    expect(s).toMatchObject({ oid: '1234567890abcdef', initial: false, head: 'feature/č 1', upstream: 'origin/feature/č 1', ahead: 2, behind: 3 });
    expect(s.entries).toEqual([
      { kind: '1', xy: '.M', submodule: false, path: 'a b.ts', origPath: null },
      { kind: '1', xy: 'A.', submodule: false, path: '-dash.ts', origPath: null },
      { kind: '2', xy: 'R.', submodule: false, path: 'nový název.ts', origPath: 'starý název.ts' },
      { kind: 'u', xy: 'UU', submodule: false, path: 'konflikt.ts', origPath: null },
      { kind: '1', xy: '.M', submodule: true, path: 'vendor/sub', origPath: null },
      { kind: '?', xy: '??', submodule: false, path: 'soubor s * a ?.ts', origPath: null },
    ]);
  });

  it('repozitář bez commitu a odpojená HEAD', () => {
    expect(parseStatusV2('# branch.oid (initial)\0# branch.head main\0')).toMatchObject({ initial: true, oid: null, head: 'main', ahead: null });
    expect(parseStatusV2('# branch.oid abc\0# branch.head (detached)\0')).toMatchObject({ head: null, oid: 'abc' });
  });
});

describe('gitError', () => {
  it('rozpozná přihlášení, zámek, identitu, upstream, odmítnutý push a timeout', () => {
    expect(gitError('git push', run("fatal: could not read Username for 'https://x': terminal prompts disabled")).code).toBe('GIT_AUTH_REQUIRED');
    expect(gitError('git push', run('git@github.com: Permission denied (publickey).')).status).toBe(403);
    expect(gitError('git add', run("fatal: Unable to create '/r/.git/index.lock': File exists.")).code).toBe('GIT_LOCKED');
    expect(gitError('git commit', run('*** Please tell me who you are.')).code).toBe('GIT_IDENTITY_MISSING');
    expect(gitError('git commit', run('', 'On branch main\nnothing to commit, working tree clean')).code).toBe('NOTHING_TO_COMMIT');
    expect(gitError('git push', run('fatal: The current branch x has no upstream branch.')).code).toBe('GIT_NO_UPSTREAM');
    const rej = gitError('git push', run(' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs'));
    expect(rej.message).toMatch(/pull/);
    expect(gitError('git fetch', run('', '', { timedOut: true, code: null })).message).toMatch(/časový limit/);
    const other = gitError('git switch x', run("fatal: invalid reference: x\nhint: neco"));
    expect(other.code).toBe('GIT_FAILED');
    expect(other.message).toContain('invalid reference');
    expect(other.message).not.toContain('hint');
  });
});

describe('gitEnv', () => {
  it('bez interaktivních dotazů, doslovné pathspecy, bez proměnných měnících repozitář', () => {
    const env = gitEnv(
      { network: true, readOnly: true },
      { PATH: '/bin', HOME: '/h', GIT_DIR: '/jinde', GIT_ASKPASS: '/askpass', VSCODE_GIT_IPC_HANDLE: 'x', npm_config_x: '1', GIT_SSH_COMMAND: 'ssh -i k' },
    );
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', PATH: '/bin' });
    expect(env.GIT_SSH_COMMAND).toBe('ssh -i k -o BatchMode=yes');
    for (const k of ['GIT_DIR', 'GIT_ASKPASS', 'VSCODE_GIT_IPC_HANDLE', 'npm_config_x']) expect(env[k]).toBeUndefined();
    expect(gitEnv({}, {}).GIT_OPTIONAL_LOCKS).toBeUndefined();
  });
});

describe('schémata', () => {
  it('větev, zpráva commitu, předvyplněný příkaz', () => {
    expect(GitBranchName.safeParse('feature/čeština-1').success).toBe(true);
    for (const bad of ['-f', 'a b', 'a~1', 'x:y', 'a\nb', '']) expect(GitBranchName.safeParse(bad).success).toBe(false);
    expect(GitCommitRequest.safeParse({ message: ' \n ' }).success).toBe(false);
    expect(GitCommitRequest.safeParse({ message: 'ok' }).success).toBe(true);
    expect(TerminalPrefill.safeParse('git push -u origin main').success).toBe(true);
    for (const bad of ['git push\n', 'a\u001b[2J', '--x', '']) expect(TerminalPrefill.safeParse(bad).success).toBe(false);
  });
});
