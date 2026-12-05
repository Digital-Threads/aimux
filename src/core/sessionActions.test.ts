import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { respawnSession } from './sessionActions.js';
import type { AimuxConfig } from '../types/index.js';

// The agents view starts claude itself (respawn, stop, --bg, resume) instead of through
// `aimux run`; it has to start it with the same login. A stand-in claude on PATH prints
// what it was given.

let dir: string;
let config: AimuxConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aimux-sessionactions-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), [
    '#!/bin/sh',
    'printf "token=%s\\n" "${CLAUDE_CODE_OAUTH_TOKEN-unset}"',
    'printf "dir=%s\\n" "${CLAUDE_CONFIG_DIR-unset}"',
    'printf "key=%s\\n" "${ANTHROPIC_API_KEY-unset}"',
  ].join('\n') + '\n');
  chmodSync(join(bin, 'claude'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('AIMUX_MANAGED', '');

  for (const name of ['tok', 'api', 'plain']) mkdirSync(join(dir, name));
  writeFileSync(join(dir, 'tok', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-own\n');
  writeFileSync(join(dir, 'api', '.env'), 'ANTHROPIC_API_KEY=sk-ant-api03-own\n');
  config = {
    version: 1,
    shared_source: join(dir, 'src'),
    private: ['.env'],
    profiles: {
      tok: { cli: 'claude', path: join(dir, 'tok') },
      api: { cli: 'claude', path: join(dir, 'api') },
      plain: { cli: 'claude', path: join(dir, 'plain') },
    },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const seen = (profile: string) => respawnSession(config, profile, 'abc123').stdout;

describe('session actions start claude with the profile\'s own login', () => {
  it('a setup-token profile gets its token and its config dir', () => {
    const out = seen('tok');
    expect(out).toContain('token=sk-ant-oat01-own');
    expect(out).toContain(`dir=${join(dir, 'tok')}`);
  });

  it('an API profile gets its key', () => {
    expect(seen('api')).toContain('key=sk-ant-api03-own');
  });

  it('a token in the shell reaches neither a profile without one nor over a profile\'s own', () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-shell');
    expect(seen('plain')).toContain('token=unset');
    expect(seen('tok')).toContain('token=sk-ant-oat01-own');
  });
});
