import { describe, expect, it } from 'vitest';
import { sanitizedEnv } from '../../server/src/services/tmux.js';

describe('sanitizedEnv', () => {
  it('odstraní proměnné npm, IDE a Node', () => {
    const env = sanitizedEnv({
      PATH: '/usr/bin',
      HOME: '/home/u',
      npm_lifecycle_event: 'dev',
      WSL_STUDIO_SECRET: 'x',
      NODE_OPTIONS: '--conditions=development',
      VITE_FOO: '1',
      INIT_CWD: '/x',
      TMUX: '/tmp/tmux',
      LANG: 'cs_CZ.UTF-8',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/u', LANG: 'cs_CZ.UTF-8' });
  });
});
