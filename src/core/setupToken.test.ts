import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureCommand, makeSetupToken, tokensIn } from './setupToken.js';

const TOKEN = `sk-ant-oat01-${'A1b2_C3-'.repeat(12)}xyz`;

describe('tokensIn', () => {
  it('finds the token claude prints, among colours and carriage returns', () => {
    const out = `\x1b[32m✓ Long-lived authentication token created\x1b[0m\r\n\r\nYour OAuth token (valid for 1 year):\r\n\r\n\x1b[1m${TOKEN}\x1b[22m\r\n\r\nStore this token securely.\r\n`;

    expect(tokensIn(out)).toEqual([TOKEN]);
  });

  it('joins a token the terminal broke over lines, and keeps the one-line form as a second guess', () => {
    const out = `Your OAuth token (valid for 1 year):\r\n\r\n  ${TOKEN.slice(0, 60)}\r\n  ${TOKEN.slice(60)}\r\n\r\nStore this token securely. You won't be able to see it again.\r\n`;

    expect(tokensIn(out)).toEqual([TOKEN, TOKEN.slice(0, 60)]);
  });

  it('does not run the token into the sentence after it', () => {
    const out = `${TOKEN}\nStore this token securely.\nexport CLAUDE_CODE_OAUTH_TOKEN=<token>\n`;

    expect(tokensIn(out)).toEqual([TOKEN]);
  });

  it('names a token once when the screen was drawn several times', () => {
    expect(tokensIn(`${TOKEN}\n\x1b[2K\x1b[1A${TOKEN}\n`)).toEqual([TOKEN]);
  });

  it('finds nothing in a login that was cancelled, or in a cut-off token', () => {
    expect(tokensIn('Login cancelled.\n')).toEqual([]);
    expect(tokensIn('sk-ant-oat01-abc…\n')).toEqual([]);
  });
});

describe('captureCommand', () => {
  it('runs claude under script, which gives it a terminal and keeps a copy of what it prints', () => {
    expect(captureCommand('linux', '/t/out')).toEqual({ cmd: 'script', args: ['-q', '-c', 'claude setup-token', '/t/out'] });
    expect(captureCommand('darwin', '/t/out')).toEqual({ cmd: 'script', args: ['-q', '/t/out', 'claude', 'setup-token'] });
  });

  it('has nothing for Windows, which has no script', () => {
    expect(captureCommand('win32', 'C:/t/out')).toBeNull();
  });
});

describe.runIf(process.platform === 'linux')('makeSetupToken', () => {
  let dir: string;
  let bin: string;
  let tmp: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aimux-make-token-'));
    bin = join(dir, 'bin');
    tmp = join(dir, 'tmp');
    mkdirSync(bin);
    mkdirSync(tmp);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A stand-in `claude` that prints `text` for `claude setup-token`. */
  const fakeClaude = (text: string) => {
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\n[ "$1" = setup-token ] || exit 3\nprintf '%s' '${text.replace(/'/g, `'\\''`)}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  };
  const env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp });

  it('takes the token claude printed once Anthropic accepts it, and leaves no copy of the output behind', async () => {
    fakeClaude(`Your OAuth token (valid for 1 year):\n\n${TOKEN}\n\nStore this token securely.\n`);
    const asked: string[] = [];

    const token = await makeSetupToken(env(), async (t) => { asked.push(t); return true; }, { tmp });

    expect(token).toBe(TOKEN);
    expect(asked).toEqual([TOKEN]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('tries the next guess when Anthropic turns the first away', async () => {
    fakeClaude(`${TOKEN.slice(0, 60)}\n${TOKEN.slice(60)}\n`);

    const token = await makeSetupToken(env(), async (t) => t === TOKEN.slice(0, 60), { tmp });

    expect(token).toBe(TOKEN.slice(0, 60));
  });

  it('answers nothing when no guess works, so the token is asked for instead', async () => {
    fakeClaude(`${TOKEN}\n`);

    expect(await makeSetupToken(env(), async () => false, { tmp })).toBeNull();
  });

  it('keeps a single token it could not check, as a paste would be kept', async () => {
    fakeClaude(`${TOKEN}\n`);

    expect(await makeSetupToken(env(), async () => null, { tmp })).toBe(TOKEN);
  });

  it('answers nothing when the login was cancelled', async () => {
    fakeClaude('Login cancelled.\n');

    expect(await makeSetupToken(env(), async () => true, { tmp })).toBeNull();
    expect(existsSync(tmp) && readdirSync(tmp)).toEqual([]);
  });
});
