import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * End to end through the real CLI: `profile add/update --token`, `use` and `run` on
 * setup-token profiles, in a throwaway home, with a stand-in `claude` on PATH that
 * records the environment it was started with. Nothing reaches the network.
 */

// Every case starts the CLI several times; on a slow runner that outlasts the 5s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const CLI = resolve(__dirname, 'cli.tsx');
const TOKEN_A = `sk-ant-oat01-${'aaaAAA_-1'.repeat(11)}`;
const TOKEN_B = `sk-ant-oat01-${'bbbBBB_-2'.repeat(11)}`;
const SHELL_TOKEN = `sk-ant-oat01-${'sssSSS_-3'.repeat(11)}`;

let home: string;
let bin: string;
let seen: string;

interface Result { status: number | null; stdout: string; stderr: string }

/** Run aimux with only what the test gives it: no login, profile or token from the real shell. */
function aimux(args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Result {
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    AIMUX_REAL_HOME: home,
    AIMUX_NO_MOD: '1',
    NO_COLOR: '1',
    SEEN_FILE: seen,
    ...opts.env,
  };
  const r = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    env,
    input: opts.input ?? '',
    encoding: 'utf-8',
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const profileDir = (name: string) => join(home, '.aimux', 'profiles', name);
const dotenv = (name: string) => readFileSync(join(profileDir(name), '.env'), 'utf-8');
const configText = () => readFileSync(join(home, '.aimux', 'config.yaml'), 'utf-8');

/** The env the stand-in claude saw on its last start. */
function seenEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(seen, 'utf-8').split('\0')) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** Eval a chain of `aimux use --export` in one bash, each fed the AIMUX_MANAGED the
 *  shell holds by then, as the shell function does; returns what claude would inherit. */
function shellAfter(names: string[], startEnv: Record<string, string> = {}): { token: string; stderr: string } {
  let script = Object.entries(startEnv).map(([k, v]) => `export ${k}='${v}'\n`).join('');
  let stderr = '';
  for (const name of names) {
    const managed = spawnSync('bash', ['-c', `${script}printf %s "\${AIMUX_MANAGED-}"`], { encoding: 'utf-8' }).stdout;
    const r = aimux(['use', name, '--export', '--shell', 'bash'], { env: { ...startEnv, ...(managed ? { AIMUX_MANAGED: managed } : {}) } });
    expect(r.status, r.stderr).toBe(0);
    stderr += r.stderr;
    script += `${r.stdout}\n`;
  }
  const token = spawnSync('bash', ['-c', `${script}printf %s "\${CLAUDE_CODE_OAUTH_TOKEN-unset}"`], { encoding: 'utf-8' }).stdout;
  return { token, stderr };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aimux-token-e2e-'));
  bin = join(home, 'bin');
  seen = join(home, 'seen-env');
  mkdirSync(bin);
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), '{}\n');
  // Stand-in claude: answers --version, otherwise records its environment.
  writeFileSync(join(bin, 'claude'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "2.1.332 (Claude Code)"; exit 0; fi',
    'env -0 > "$SEEN_FILE"',
    'echo "fake claude ran: $*"',
  ].join('\n') + '\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const init = aimux(['init', '--source', join(home, '.claude')]);
  expect(init.status, init.stderr).toBe(0);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('aimux profile add --token', () => {
  it('saves a piped token to the profile .env, chmod 600, and never prints it', () => {
    const r = aimux(['profile', 'add', 'a', '--token'], { input: `${TOKEN_A}\n` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Profile 'a' created");
    expect(r.stdout).toContain('as CLAUDE_CODE_OAUTH_TOKEN (chmod 600)');
    expect(r.stdout + r.stderr).not.toContain(TOKEN_A);
    expect(r.stdout).not.toContain('Token:'); // no prompt label when piped
    expect(dotenv('a')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\n`);
    expect(statSync(join(profileDir('a'), '.env')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(profileDir('a'), '.claude.json'))).toBe(true);
    expect(configText()).not.toContain(TOKEN_A); // the secret stays out of config.yaml
  });

  it('makes the same claude profile as a browser login does: own dir, shared files linked, .env private', () => {
    mkdirSync(join(home, '.claude', 'skills'));
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# shared\n');
    expect(aimux(['profile', 'add', 'tok', '--token'], { input: TOKEN_A }).status).toBe(0);
    expect(aimux(['profile', 'add', 'web', '--no-auth']).status).toBe(0);

    expect(configText()).toMatch(/^ {2}tok:\n {4}cli: claude\n {4}path: ~\/\.aimux\/profiles\/tok$/m);
    for (const shared of ['skills', 'CLAUDE.md', 'settings.json']) {
      expect(readlinkSync(join(profileDir('tok'), shared)), shared).toBe(join(home, '.claude', shared));
    }
    expect(lstatSync(join(profileDir('tok'), '.env')).isSymbolicLink()).toBe(false);
    // The same entries as a browser-login profile, plus the token's .env.
    const entries = (n: string) => readdirSync(profileDir(n)).filter((e) => e !== '.env').sort();
    expect(entries('tok')).toEqual(entries('web'));
  });

  it('takes the token with no trailing newline, with CRLF, or in quotes', () => {
    expect(aimux(['profile', 'add', 'n1', '--token'], { input: TOKEN_A }).status).toBe(0);
    expect(aimux(['profile', 'add', 'n2', '--token'], { input: `${TOKEN_A}\r\n` }).status).toBe(0);
    expect(aimux(['profile', 'add', 'n3', '--token'], { input: `"${TOKEN_A}"\n` }).status).toBe(0);
    for (const n of ['n1', 'n2', 'n3']) expect(dotenv(n)).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\n`);
  });

  it('reads the token out of a dotenv file given on stdin', () => {
    const file = `# from claude setup-token\nexport CLAUDE_CODE_OAUTH_TOKEN="${TOKEN_B}"\n`;
    const r = aimux(['profile', 'add', 'b', '--token'], { input: file });
    expect(r.status, r.stderr).toBe(0);
    expect(dotenv('b')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`);
  });

  const leavesNothing = (name: string) => {
    expect(configText()).not.toMatch(new RegExp(`^  ${name}:`, 'm'));
    expect(existsSync(profileDir(name))).toBe(false);
  };

  it('refuses an empty stdin and creates nothing', () => {
    const r = aimux(['profile', 'add', 'e', '--token'], { input: '' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('No token entered');
    leavesNothing('e');
  });

  it('refuses an API key and creates nothing, without echoing the key', () => {
    const key = 'sk-ant-api03-secretsecretsecretsecret';
    const r = aimux(['profile', 'add', 'k', '--token'], { input: `${key}\n` });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('That is an API key');
    expect(r.stdout + r.stderr).not.toContain(key);
    leavesNothing('k');
  });

  it('refuses a token cut short or broken by a line break', () => {
    expect(aimux(['profile', 'add', 'c', '--token'], { input: 'sk-ant-oat01-abc\n' }).stderr).toContain('cut short');
    const split = `${TOKEN_A.slice(0, 50)}\n${TOKEN_A.slice(50)}\n`;
    expect(aimux(['profile', 'add', 'c', '--token'], { input: split }).stderr).toContain('one line');
    leavesNothing('c');
  });

  it('refuses --token with --api, --provider or another CLI before reading any token', () => {
    for (const extra of [['--api'], ['--provider', 'glm'], ['--cli', 'codex']]) {
      const r = aimux(['profile', 'add', 'x', '--token', ...extra], { input: `${TOKEN_A}\n` });
      expect(r.status, extra.join(' ')).toBe(1);
      expect(r.stderr).toMatch(/--token/);
    }
    leavesNothing('x');
  });

  it('refuses an existing name and leaves its token alone', () => {
    expect(aimux(['profile', 'add', 'a', '--token'], { input: TOKEN_A }).status).toBe(0);
    const r = aimux(['profile', 'add', 'a', '--token'], { input: TOKEN_B });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('already exists');
    expect(dotenv('a')).toContain(TOKEN_A);
  });

  it('keeps --model with --token', () => {
    expect(aimux(['profile', 'add', 'm', '--token', '-m', 'opus[1m]'], { input: TOKEN_A }).status).toBe(0);
    expect(configText()).toContain('opus[1m]');
  });
});

describe('aimux profile update --token', () => {
  beforeEach(() => {
    expect(aimux(['profile', 'add', 'alpha', '--token'], { input: TOKEN_A }).status).toBe(0);
    expect(aimux(['profile', 'update', 'alpha', '-e', 'FOO=bar']).status).toBe(0);
  });

  it('replaces the token and keeps the other vars, naming only the key', () => {
    const r = aimux(['profile', 'update', 'alpha', '--token'], { input: `${TOKEN_B}\n` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('.env set: CLAUDE_CODE_OAUTH_TOKEN');
    expect(r.stdout + r.stderr).not.toContain(TOKEN_B);
    const text = dotenv('alpha');
    expect(text).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`);
    expect(text).not.toContain(TOKEN_A);
    expect(text).toContain('FOO=bar');
    expect(text.match(/CLAUDE_CODE_OAUTH_TOKEN=/g)).toHaveLength(1);
  });

  it('resolves a profile prefix, like every other update', () => {
    expect(aimux(['profile', 'update', 'alp', '--token'], { input: TOKEN_B }).status).toBe(0);
    expect(dotenv('alpha')).toContain(TOKEN_B);
  });

  it('gives a token to a profile that logged in another way', () => {
    expect(aimux(['profile', 'add', 'plain', '--no-auth']).status).toBe(0);
    expect(aimux(['profile', 'update', 'plain', '--token'], { input: TOKEN_B }).status).toBe(0);
    expect(dotenv('plain')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`);
  });

  it('changes nothing when the new token is bad, the other options included', () => {
    const before = configText();
    const r = aimux(['profile', 'update', 'alpha', '--token', '-m', 'sonnet', '-e', 'NEW=1'], { input: 'nope\n' });
    expect(r.status).toBe(1);
    expect(configText()).toBe(before);
    expect(dotenv('alpha')).toContain(TOKEN_A);
    expect(dotenv('alpha')).not.toContain('NEW=1');
  });

  it('gives the source profile a token of its own in ~/.claude/.env, which aimux run main uses', () => {
    const r = aimux(['profile', 'update', 'main', '--token'], { input: TOKEN_B });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(home, '.claude', '.env'), 'utf-8')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}`);

    expect(aimux(['run', 'main']).status).toBe(0);
    expect(seenEnv().CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN_B);
  });

  it('refuses a token typed on the command line, and never repeats it', () => {
    const r = aimux(['profile', 'update', 'main', '--token', TOKEN_A]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('command line');
    expect(r.stderr + r.stdout).not.toContain(TOKEN_A);
    expect(existsSync(join(home, '.claude', '.env'))).toBe(false);
  });

  it('refuses setting and unsetting the token in one call', () => {
    const r = aimux(['profile', 'update', 'alpha', '--token', '--unset-env', 'CLAUDE_CODE_OAUTH_TOKEN'], { input: TOKEN_B });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('contradict');
    expect(dotenv('alpha')).toContain(TOKEN_A);
  });

  it('drops the token with --unset-env, back to a profile with no login', () => {
    expect(aimux(['profile', 'update', 'alpha', '--unset-env', 'CLAUDE_CODE_OAUTH_TOKEN']).status).toBe(0);
    expect(dotenv('alpha')).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(dotenv('alpha')).toContain('FOO=bar');
  });
});

describe('switching and running setup-token profiles', () => {
  beforeEach(() => {
    expect(aimux(['profile', 'add', 'a', '--token'], { input: TOKEN_A }).status).toBe(0);
    expect(aimux(['profile', 'add', 'b', '--token'], { input: TOKEN_B }).status).toBe(0);
    expect(aimux(['profile', 'add', 'plain', '--no-auth']).status).toBe(0);
  });

  it('`aimux use` swaps the token between profiles and drops it for one without', () => {
    expect(shellAfter(['a']).token).toBe(TOKEN_A);
    expect(shellAfter(['a', 'b']).token).toBe(TOKEN_B);
    expect(shellAfter(['b', 'a']).token).toBe(TOKEN_A);
    expect(shellAfter(['a', 'plain']).token).toBe('unset');
    expect(shellAfter(['a', 'plain', 'b']).token).toBe(TOKEN_B);
    expect(shellAfter(['a', 'main']).token).toBe('unset');
  });

  it('`aimux use` unsets a token from the shell rc for a profile without one, and says so', () => {
    const rc = { CLAUDE_CODE_OAUTH_TOKEN: SHELL_TOKEN };
    const plain = shellAfter(['plain'], rc);
    expect(plain.token).toBe('unset');
    expect(plain.stderr).toContain('Unset CLAUDE_CODE_OAUTH_TOKEN in this shell');
    expect(plain.stderr).not.toContain('⚠'); // handled, so no warning on top
    expect(plain.stderr).not.toContain(SHELL_TOKEN);
    // gone for good in this shell: nothing brings it back on the way to main
    expect(shellAfter(['plain', 'main'], rc).token).toBe('unset');
    expect(shellAfter(['plain', 'a'], rc).token).toBe(TOKEN_A);
  });

  it('`aimux use` of a token profile replaces the rc token without a word about it', () => {
    const own = shellAfter(['a'], { CLAUDE_CODE_OAUTH_TOKEN: SHELL_TOKEN });
    expect(own.token).toBe(TOKEN_A);
    expect(own.stderr).not.toContain('instead of');
    expect(own.stderr).not.toContain('Unset CLAUDE_CODE_OAUTH_TOKEN');
    // aimux's own token from a previous switch is dropped as managed, no notice for it
    expect(shellAfter(['a', 'plain']).stderr).not.toMatch(/instead of|Unset CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it('`aimux use main` keeps the rc token, the user\'s own environment, and warns it wins', () => {
    const r = shellAfter(['main'], { CLAUDE_CODE_OAUTH_TOKEN: SHELL_TOKEN });
    expect(r.token).toBe(SHELL_TOKEN);
    expect(r.stderr).toContain("instead of 'main's own login");
  });

  it('`aimux run` starts claude with the profile token and its own config dir', () => {
    const r = aimux(['run', 'a', '--', 'doctor']);
    expect(r.status, r.stderr).toBe(0);
    const env = seenEnv();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN_A);
    expect(env.CLAUDE_CONFIG_DIR).toBe(profileDir('a'));
  });

  it("`aimux run` uses the profile's token over one in the shell", () => {
    expect(aimux(['run', 'b', '--', 'doctor'], { env: { CLAUDE_CODE_OAUTH_TOKEN: SHELL_TOKEN } }).status).toBe(0);
    expect(seenEnv().CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN_B);
  });

  it('`aimux run` of another profile after `aimux use a` does not carry a\'s token', () => {
    const managed = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A, CLAUDE_CONFIG_DIR: profileDir('a'), AIMUX_PROFILE: 'a', AIMUX_MANAGED: 'CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR AIMUX_PROFILE' };
    for (const target of ['plain', 'main']) {
      const r = aimux(['run', target, '--', 'doctor'], { env: managed });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toContain('instead of');
      const env = seenEnv();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN, target).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR, target).not.toBe(profileDir('a'));
    }
    const r = aimux(['run', 'b', '--', 'doctor'], { env: managed });
    expect(r.status).toBe(0);
    expect(seenEnv().CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN_B);
  });

  it('`aimux run` keeps a token from the shell rc away from a profile without one', () => {
    const r = aimux(['run', 'plain', '--', 'doctor'], { env: { CLAUDE_CODE_OAUTH_TOKEN: SHELL_TOKEN } });
    expect(r.status, r.stderr).toBe(0);
    expect(seenEnv().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(seenEnv().CLAUDE_CONFIG_DIR).toBe(profileDir('plain'));
    expect(r.stderr).not.toContain('instead of'); // nothing left to warn about
  });

  it('`aimux run main` keeps the shell token, the user\'s own environment, and warns it wins', () => {
    const r = aimux(['run', 'main', '--', 'doctor'], { env: { CLAUDE_CODE_OAUTH_TOKEN: SHELL_TOKEN } });
    expect(r.status, r.stderr).toBe(0);
    expect(seenEnv().CLAUDE_CODE_OAUTH_TOKEN).toBe(SHELL_TOKEN);
    expect(r.stderr).toContain("instead of 'main's own login");
    expect(r.stderr).not.toContain(SHELL_TOKEN);
  });

  it('`aimux status` counts a token profile as logged in, and `auth status` names where its login is', () => {
    const r = aimux(['status', '--no-limits'], { env: { COLUMNS: '200' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\ba\s+✓ token\b/);
    expect(r.stdout).toMatch(/\bb\s+✓ token\b/);
    expect(r.stdout).not.toMatch(/\bplain\s+✓/);
    expect(r.stdout + r.stderr).not.toContain(TOKEN_A);

    const auth = aimux(['auth', 'status']);
    expect(auth.status).toBe(0);
    expect(auth.stdout).toMatch(/^a \[claude\]:\n {2}✓ \.env CLAUDE_CODE_OAUTH_TOKEN \(setup-token/m);
    expect(auth.stdout).not.toMatch(/^plain \[claude\]:\n {2}✓ \.env/m);
    expect(auth.stdout).not.toContain(TOKEN_A);
  });

  it('`aimux auth setup-token` saves a piped token to a profile, and tells how to start it', () => {
    rmSync(seen, { force: true });

    const r = aimux(['auth', 'setup-token', 'plain'], { input: `${TOKEN_B}\n` });
    expect(r.status, r.stderr).toBe(0);
    expect(dotenv('plain')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`);
    expect(statSync(join(profileDir('plain'), '.env')).mode & 0o077).toBe(0);
    expect(r.stdout).toContain('aimux run plain');
    expect(r.stdout + r.stderr).not.toContain(TOKEN_B);
    expect(existsSync(seen)).toBe(false); // a piped token needs no claude
  });

  it('`aimux auth setup-token main` gives the source profile its token in ~/.claude/.env', () => {
    expect(aimux(['auth', 'setup-token', 'main'], { input: TOKEN_B }).status).toBe(0);
    expect(readFileSync(join(home, '.claude', '.env'), 'utf-8')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}`);
  });

  it('`aimux auth setup-token` refuses a codex profile and a bad token, saving nothing', () => {
    mkdirSync(join(home, '.codex'));
    const add = aimux(['profile', 'add', 'cx', '--cli', 'codex', '--no-auth']);
    expect(add.status, add.stderr).toBe(0);
    const codex = aimux(['auth', 'setup-token', 'cx'], { input: TOKEN_B });
    expect(codex.status).toBe(1);
    expect(codex.stderr).toContain('only with the claude CLI');

    const bad = aimux(['auth', 'setup-token', 'a'], { input: 'nope\n' });
    expect(bad.status).toBe(1);
    expect(dotenv('a')).toContain(TOKEN_A);
  });

  it('`aimux auth login` refuses a token profile instead of saving a login claude would never use', () => {
    rmSync(seen, { force: true });
    const r = aimux(['auth', 'login', 'a']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('logs in with a setup-token');
    expect(r.stderr).toContain('aimux auth setup-token a');
    expect(existsSync(seen)).toBe(false); // claude was never started
  });
});
