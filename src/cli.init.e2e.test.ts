import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * The first run the README documents, end to end through the real CLI: `aimux init`
 * in a throwaway home that already has `~/.claude` and `~/.claude-work`, then the
 * profiles it made, then `aimux run` on one. A stand-in `claude` on PATH records the
 * config dir it was started with. Nothing reaches the network.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const CLI = resolve(__dirname, 'cli.tsx');

let home: string;
let bin: string;
let seen: string;

function aimux(args: string[]) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, AIMUX_REAL_HOME: home, AIMUX_NO_MOD: '1', NO_COLOR: '1', SEEN_FILE: seen },
    input: '',
    encoding: 'utf-8',
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aimux-init-e2e-'));
  bin = join(home, 'bin');
  seen = join(home, 'seen-config-dir');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "2.1.337 (Claude Code)"; exit 0; fi',
    'printf %s "${CLAUDE_CONFIG_DIR-unset}" > "$SEEN_FILE"',
  ].join('\n') + '\n');
  chmodSync(join(bin, 'claude'), 0o755);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('aimux init', () => {
  it('with two dirs of real files only, makes ~/.claude the source and the other a profile that runs', () => {
    for (const dir of ['.claude', '.claude-work']) {
      mkdirSync(join(home, dir));
      writeFileSync(join(home, dir, 'CLAUDE.md'), `# ${dir}\n`);
    }

    const init = aimux(['init']);
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toMatch(/main: .*\(source\)/);
    expect(init.stdout).not.toMatch(/work: .*\(source\)/);
    expect(init.stdout).toContain('✓ Config created: source=');

    const config = readFileSync(join(home, '.aimux', 'config.yaml'), 'utf-8');
    expect(config).toMatch(/^ {2}work:$/m);

    const run = aimux(['run', 'work']);
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(seen, 'utf-8')).toBe(join(home, '.aimux', 'profiles', 'work'));
  });
});
