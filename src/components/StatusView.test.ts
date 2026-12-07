import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElement } from 'react';
import { renderToString } from 'ink';
import type { RateLimitProbe } from '../core/limits.js';

// `claude auth status` for a profile with no credentials file: never the real claude.
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawnSync: vi.fn(() => ({ stdout: Buffer.from('{"loggedIn": false}'), stderr: Buffer.from(''), status: 0 })),
}));

const { StatusView } = await import('./StatusView.js');

const HOUR = 3_600_000;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aimux-status-view-'));
  for (const name of ['.claude', 'omni', 'avan']) mkdirSync(join(home, name));
  for (const name of ['omni', 'avan']) {
    writeFileSync(join(home, name, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't' } }));
  }
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function screen(limits: Map<string, RateLimitProbe>): string {
  const config = {
    version: 1,
    private: [],
    shared_source: join(home, '.claude'),
    profiles: {
      main: { cli: 'claude', path: join(home, '.claude'), is_source: true },
      omni: { cli: 'claude', path: join(home, 'omni') },
      avan: { cli: 'claude', path: join(home, 'avan') },
    },
  };

  // Wide enough that no line wraps: a note is checked as one line.
  return renderToString(createElement(StatusView, { config: config as never, limits }), { columns: 300 });
}

describe('StatusView logins', () => {
  it('tells a source that never signed in, a login that ended and a token that lapsed apart', () => {
    const now = Date.now();
    const out = screen(new Map<string, RateLimitProbe>([
      ['main', { status: null, error: 'auth', noLogin: true }],
      ['omni', { status: null, error: 'auth', loginEndsAt: now - HOUR }],
      ['avan', { status: null, error: 'auth', loginEndsAt: now + 30 * 24 * HOUR }],
    ]));

    expect(out).toContain('Profiles: 3 (1 authenticated)');
    expect(out).toMatch(/main\s+✗ no auth\b.*\bno login\b/);
    expect(out).toMatch(/omni\s+✗ login ended\b/);
    expect(out).toMatch(/avan\s+✓ oauth\b.*\blogin\?/);

    expect(out).toContain('not logged in: main — sign in: `aimux auth login main`.');
    expect(out).toContain('login? — stored token expired for avan.');
    expect(out).toContain('login ended for omni — sign in again: `aimux auth login omni`.');
  });
});
