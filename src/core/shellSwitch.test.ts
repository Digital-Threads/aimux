import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AimuxConfig, ProfileConfig } from '../types/index.js';
import { buildSwitchEnv, detectShell, parseShell, renderShellExports, renderShellInit } from './shellSwitch.js';

describe('detectShell', () => {
  it('detects zsh, fish, and falls back to bash', () => {
    expect(detectShell('/bin/zsh')).toBe('zsh');
    expect(detectShell('/usr/local/bin/fish')).toBe('fish');
    expect(detectShell('/bin/bash')).toBe('bash');
    expect(detectShell(undefined)).toBe('bash');
    expect(detectShell('/usr/bin/sh')).toBe('bash');
  });
});

describe('parseShell', () => {
  it('returns an explicit valid shell', () => {
    expect(parseShell('fish', '/bin/zsh')).toBe('fish');
    expect(parseShell('bash', undefined)).toBe('bash');
  });

  it('falls back to detection from the shell path when no explicit value', () => {
    expect(parseShell(undefined, '/usr/local/bin/fish')).toBe('fish');
    expect(parseShell(undefined, undefined)).toBe('bash');
  });

  it('throws on an unsupported shell', () => {
    expect(() => parseShell('powershell', '/bin/zsh')).toThrow(/Unsupported --shell/);
  });
});

describe('renderShellExports', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/.aimux/profiles/work', ANTHROPIC_BASE_URL: 'https://x.test' };

  it('exports each var plus the profile + managed markers (posix)', () => {
    const out = renderShellExports({ env, profileName: 'work', shell: 'zsh' });
    expect(out).toContain(`export CLAUDE_CONFIG_DIR='/home/u/.aimux/profiles/work'`);
    expect(out).toContain(`export ANTHROPIC_BASE_URL='https://x.test'`);
    expect(out).toContain(`export AIMUX_PROFILE='work'`);
    expect(out).toContain('export AIMUX_MANAGED=');
    expect(out).toContain('CLAUDE_CONFIG_DIR ANTHROPIC_BASE_URL AIMUX_PROFILE');
  });

  it('unsets previously-managed vars that the new profile does not set', () => {
    const out = renderShellExports({
      env,
      profileName: 'work',
      previousManaged: 'ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN CLAUDE_CONFIG_DIR AIMUX_PROFILE',
      shell: 'zsh',
    });
    // ANTHROPIC_AUTH_TOKEN is stale (not in the new env) -> unset; the rest are re-set.
    expect(out).toMatch(/^unset ANTHROPIC_AUTH_TOKEN$/m);
    expect(out).not.toMatch(/unset.*CLAUDE_CONFIG_DIR/);
  });

  it('unsets a dropped key aimux never set, once, in bash and fish', () => {
    const out = renderShellExports({ env, profileName: 'work', previousManaged: 'OLD_VAR AIMUX_PROFILE', drop: ['CLAUDE_CODE_OAUTH_TOKEN', 'OLD_VAR'], shell: 'bash' });
    expect(out).toMatch(/^unset OLD_VAR CLAUDE_CODE_OAUTH_TOKEN$/m);
    // Not recorded as managed: aimux did not set it, and has nothing to restore.
    expect(out).not.toMatch(/AIMUX_MANAGED=.*CLAUDE_CODE_OAUTH_TOKEN/);
    const fish = renderShellExports({ env, profileName: 'work', drop: ['CLAUDE_CODE_OAUTH_TOKEN'], shell: 'fish' });
    expect(fish).toContain('set -e CLAUDE_CODE_OAUTH_TOKEN');
  });

  it('never unsets a dropped key the profile itself exports', () => {
    const out = renderShellExports({ env: { CLAUDE_CODE_OAUTH_TOKEN: 't' }, profileName: 'a', drop: ['CLAUDE_CODE_OAUTH_TOKEN'], shell: 'bash' });
    expect(out).not.toContain('unset');
    expect(out).toContain(`export CLAUDE_CODE_OAUTH_TOKEN='t'`);
  });

  it('escapes single quotes in values (posix)', () => {
    const out = renderShellExports({ env: { K: "a'b" }, profileName: 'p', shell: 'bash' });
    expect(out).toContain(`export K='a'\\''b'`);
  });

  it('uses fish syntax when targeting fish', () => {
    const out = renderShellExports({ env, profileName: 'work', previousManaged: 'OLD_VAR', shell: 'fish' });
    expect(out).toContain(`set -gx CLAUDE_CONFIG_DIR '/home/u/.aimux/profiles/work'`);
    expect(out).toContain(`set -e OLD_VAR`);
    expect(out).toContain(`set -gx AIMUX_PROFILE 'work'`);
  });

  // The output is eval'd, so injection-resistance of the quoting is the contract
  // that matters most. Lock the exact rendered form for hostile values.
  const EVIL = `a'b"c$(whoami)\`id\`\\d;e |f&`;

  it('neutralizes shell metacharacters by single-quoting (posix)', () => {
    const out = renderShellExports({ env: { EVIL }, profileName: 'p', shell: 'bash' });
    // Only the single quote is escaped (as '\''); $(), backticks, \, ;, |, & are
    // literal inside single quotes — never interpolated or executed.
    expect(out).toContain(`export EVIL='a'\\''b"c$(whoami)\`id\`\\d;e |f&'`);
  });

  it('neutralizes backslashes and quotes (fish)', () => {
    const out = renderShellExports({ env: { EVIL }, profileName: 'p', shell: 'fish' });
    // fish single quotes escape only \\ and \' .
    expect(out).toContain(`set -gx EVIL 'a\\'b"c$(whoami)\`id\`\\\\d;e |f&'`);
  });

  it('round-trips a hostile value through a real bash eval (no injection)', () => {
    const value = `${EVIL}\nsecond-line`;
    const script = renderShellExports({ env: { EVIL: value }, profileName: 'p', shell: 'bash' });
    const out = execFileSync('bash', ['-c', `${script}\nprintf %s "$EVIL"`], { encoding: 'utf-8' });
    // eval reproduced the value byte-for-byte and $(whoami)/`id` did not execute.
    expect(out).toBe(value);
  });
});

describe('renderShellInit', () => {
  it('emits a posix function that evals `use` and passes everything else through', () => {
    const out = renderShellInit('zsh');
    expect(out).toContain('aimux() {');
    expect(out).toContain('if [ "$1" = "use" ]; then');
    expect(out).toContain('command aimux use "$@" --export');
    expect(out).toContain('command aimux "$@"');
  });

  it('emits a fish function', () => {
    const out = renderShellInit('fish');
    expect(out).toContain('function aimux');
    expect(out).toContain('--export --shell fish');
    expect(out).toContain('command aimux $argv');
  });
});

describe('buildSwitchEnv carries the profile model', () => {
  // `aimux run` hands the model over as --model. `aimux use` has no command line to
  // put it on, so a plain `claude` afterwards ran on claude's own default — `run pl`
  // and `use pl` + `claude` could start two different models.
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-use-model-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const config = (profile: Partial<ProfileConfig>): AimuxConfig => ({
    version: 1,
    shared_source: join(dir, 'src'),
    profiles: { p: { cli: 'claude', path: join(dir, 'p'), ...profile } },
    private: [],
  });

  it('exports ANTHROPIC_MODEL for a claude profile that sets a model', () => {
    expect(buildSwitchEnv(config({ model: 'opus[1m]' }), 'p').ANTHROPIC_MODEL).toBe('opus[1m]');
  });

  it('leaves ANTHROPIC_MODEL unset when the profile sets none, so claude uses its default', () => {
    expect(buildSwitchEnv(config({}), 'p')).not.toHaveProperty('ANTHROPIC_MODEL');
  });

  it('lets the profile model win over one in the profile .env, as --model does for run', () => {
    mkdirSync(join(dir, 'p'), { recursive: true });
    writeFileSync(join(dir, 'p', '.env'), 'ANTHROPIC_MODEL=from-dotenv\n');
    expect(buildSwitchEnv(config({ model: 'opus[1m]' }), 'p').ANTHROPIC_MODEL).toBe('opus[1m]');
  });

  it('does not export ANTHROPIC_MODEL for a codex profile, which claude settings do not steer', () => {
    expect(buildSwitchEnv(config({ cli: 'codex', model: 'gpt-6.1-sol' }), 'p')).not.toHaveProperty('ANTHROPIC_MODEL');
  });

  it("refuses an agy profile: switching would replace the shell's own HOME, and the next switch unset it", () => {
    const agy = config({ cli: 'agy', path: join(dir, 'p', '.gemini', 'antigravity-cli') });
    expect(() => buildSwitchEnv(agy, 'p')).toThrow(/aimux run p/);
  });
});

describe('switching between setup-token profiles', () => {
  // Each profile carries its own CLAUDE_CODE_OAUTH_TOKEN in its .env. A switch must
  // swap it, and a switch to a profile without one must drop it, or a plain `claude`
  // keeps running on the previous account.
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-use-token-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const config = (): AimuxConfig => {
    const profiles: Record<string, ProfileConfig> = {};
    for (const [name, token] of [['a', 'sk-ant-oat01-aaa'], ['b', 'sk-ant-oat01-bbb'], ['plain', '']]) {
      mkdirSync(join(dir, name), { recursive: true });
      if (token) writeFileSync(join(dir, name, '.env'), `CLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
      profiles[name] = { cli: 'claude', path: join(dir, name) };
    }
    return { version: 1, shared_source: join(dir, 'src'), profiles, private: [] };
  };

  /** Eval a chain of switches in one bash, each fed the AIMUX_MANAGED the shell holds
   *  by then (what `aimux use` reads), and return the token the shell ends up with. */
  const tokenAfter = (names: string[]): string => {
    const cfg = config();
    const bash = (script: string) => execFileSync('bash', ['-c', script], { encoding: 'utf-8' });
    let script = '';
    for (const name of names) {
      const previousManaged = bash(`${script}printf %s "\${AIMUX_MANAGED-}"`);
      script += renderShellExports({ env: buildSwitchEnv(cfg, name), profileName: name, previousManaged, shell: 'bash' }) + '\n';
    }
    return bash(`${script}printf %s "\${CLAUDE_CODE_OAUTH_TOKEN-unset}"`);
  };

  it('exports the profile token', () => {
    expect(tokenAfter(['a'])).toBe('sk-ant-oat01-aaa');
  });

  it('replaces the token when switching to another token profile', () => {
    expect(tokenAfter(['a', 'b'])).toBe('sk-ant-oat01-bbb');
    expect(tokenAfter(['b', 'a'])).toBe('sk-ant-oat01-aaa');
  });

  it('drops the token when switching to a profile without one', () => {
    expect(tokenAfter(['a', 'plain'])).toBe('unset');
    expect(tokenAfter(['a', 'plain', 'b'])).toBe('sk-ant-oat01-bbb');
  });
});
