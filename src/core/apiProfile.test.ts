import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeProfileDotEnv, mergeProfileDotEnv, checkDotenvPermissions, isAffirmative, seedClaudeOnboarding, seedApiClaudeJson, validateSetupToken, extractSetupToken, setupTokenAddError, setupTokenUpdateError, inheritedSetupTokenWarning, shellTokenToDrop, SETUP_TOKEN_ENV } from './apiProfile.js';
import { parseDotenv } from './run.js';
import type { ProfileConfig } from '../types/index.js';

describe('isAffirmative', () => {
  it('is true only for an explicit yes (any case), false for everything else', () => {
    for (const yes of ['y', 'Y', 'yes', 'YES', 'Yes', ' y ', 'yes\n']) expect(isAffirmative(yes)).toBe(true);
    // Safety: a destructive confirm must NOT treat empty/garbage/"no" as consent.
    for (const no of ['', 'n', 'N', 'no', 'nope', 'sure', 'ya', 'yep', '1', 'true']) expect(isAffirmative(no)).toBe(false);
  });
});

describe('writeProfileDotEnv', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-write-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('writes a parseable .env round-trip', () => {
    writeProfileDotEnv(dir, { ANTHROPIC_BASE_URL: 'https://api.example.com/v1', ANTHROPIC_AUTH_TOKEN: 'sk-123' });
    const parsed = parseDotenv(readFileSync(join(dir, '.env'), 'utf-8'));
    expect(parsed.ANTHROPIC_BASE_URL).toBe('https://api.example.com/v1');
    expect(parsed.ANTHROPIC_AUTH_TOKEN).toBe('sk-123');
  });

  it('writes the file with 0600 permissions', () => {
    writeProfileDotEnv(dir, { FOO: 'bar' });
    const mode = statSync(join(dir, '.env')).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('quotes and round-trips values containing spaces or hashes', () => {
    writeProfileDotEnv(dir, { MSG: 'hello world # ok' });
    const parsed = parseDotenv(readFileSync(join(dir, '.env'), 'utf-8'));
    expect(parsed.MSG).toBe('hello world # ok');
  });

  it('round-trips values containing CR and LF', () => {
    writeProfileDotEnv(dir, { MULTI: 'line1\r\nline2' });
    const parsed = parseDotenv(readFileSync(join(dir, '.env'), 'utf-8'));
    expect(parsed.MULTI).toBe('line1\r\nline2');
  });
});

describe('mergeProfileDotEnv', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-merge-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('sets new keys while preserving existing ones', () => {
    writeProfileDotEnv(dir, { A: '1' });
    const change = mergeProfileDotEnv(dir, ['B=2'], []);
    const parsed = parseDotenv(readFileSync(join(dir, '.env'), 'utf-8'));
    expect(parsed).toEqual({ A: '1', B: '2' });
    expect(change.set).toEqual(['B']);
  });

  it('unsets keys', () => {
    writeProfileDotEnv(dir, { A: '1', B: '2' });
    mergeProfileDotEnv(dir, [], ['A']);
    const parsed = parseDotenv(readFileSync(join(dir, '.env'), 'utf-8'));
    expect(parsed).toEqual({ B: '2' });
  });

  it('rejects malformed assignments', () => {
    expect(() => mergeProfileDotEnv(dir, ['NOEQUALS'], [])).toThrow('expected KEY=VALUE');
  });

  it('tightens permissions to 0600 when overwriting a looser existing .env', () => {
    // Simulate a hand-written / #3-style 0644 file, then merge into it.
    writeFileSync(join(dir, '.env'), 'A=1\n', { mode: 0o644 });
    chmodSync(join(dir, '.env'), 0o644);
    mergeProfileDotEnv(dir, ['B=2'], []);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
  });
});

describe('checkDotenvPermissions', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-perm-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('returns null when there is no .env', () => {
    expect(checkDotenvPermissions(dir)).toBeNull();
  });

  it('returns null for 0600', () => {
    writeProfileDotEnv(dir, { A: '1' });
    expect(checkDotenvPermissions(dir)).toBeNull();
  });

  it('warns when group/other can read the file', () => {
    writeFileSync(join(dir, '.env'), 'A=1\n');
    chmodSync(join(dir, '.env'), 0o644);
    const warning = checkDotenvPermissions(dir);
    expect(warning).toContain('chmod 600');
  });
});

describe('seedClaudeOnboarding', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-seed-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('marks onboarding complete so `run` does not re-open the first-run wizard', () => {
    // Without this flag claude treats a fresh profile dir as a first run and shows its
    // wizard — account step included — which reads as "the login was lost".
    expect(seedClaudeOnboarding(dir)).toBe(true);
    const seeded = JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf-8'));
    expect(seeded.hasCompletedOnboarding).toBe(true);
    expect(statSync(join(dir, '.claude.json')).mode & 0o777).toBe(0o600);
  });

  it('never clobbers an existing .claude.json (real account state lives there)', () => {
    const existing = { hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'me@example.com' } };
    writeFileSync(join(dir, '.claude.json'), JSON.stringify(existing));
    expect(seedClaudeOnboarding(dir)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf-8'))).toEqual(existing);
  });

  it('keeps the old exported name working for ./core consumers', () => {
    expect(seedApiClaudeJson).toBe(seedClaudeOnboarding);
  });
});

// Shaped like a real one: prefix, then ~95 URL-safe characters.
const TOKEN = `sk-ant-oat01-${'aB3_-x'.repeat(16)}`;

describe('validateSetupToken', () => {
  it('accepts a setup-token and trims the paste around it', () => {
    expect(validateSetupToken(`  ${TOKEN}\n`)).toBe(TOKEN);
    expect(validateSetupToken(`\t${TOKEN}\r\n`)).toBe(TOKEN);
  });

  it('rejects an empty paste', () => {
    expect(() => validateSetupToken('')).toThrow('No token entered');
    expect(() => validateSetupToken(' \n\t ')).toThrow('No token entered');
  });

  it('rejects an API key, pointing to where one goes', () => {
    expect(() => validateSetupToken('sk-ant-api03-abcdefghijklmnopqrstuvwxyz')).toThrow('ANTHROPIC_API_KEY');
  });

  it('rejects anything that is not a setup-token', () => {
    expect(() => validateSetupToken('hello')).toThrow('should start with sk-ant-oat');
    expect(() => validateSetupToken(`Bearer ${TOKEN}`)).toThrow('should start with sk-ant-oat');
    expect(() => validateSetupToken(TOKEN.toUpperCase())).toThrow('should start with sk-ant-oat');
  });

  it('rejects a token broken by a line break, space or tab', () => {
    expect(() => validateSetupToken(`${TOKEN.slice(0, 40)}\n${TOKEN.slice(40)}`)).toThrow('one line');
    expect(() => validateSetupToken(`${TOKEN.slice(0, 40)} ${TOKEN.slice(40)}`)).toThrow('one line');
    expect(() => validateSetupToken(`${TOKEN.slice(0, 40)}\t${TOKEN.slice(40)}`)).toThrow('one line');
  });

  it('rejects characters a token never has (quotes, =, a stray escape)', () => {
    expect(() => validateSetupToken(`${TOKEN}"`)).toThrow('characters');
    expect(() => validateSetupToken(`${TOKEN}=`)).toThrow('characters');
    expect(() => validateSetupToken(`${TOKEN}\x1b`)).toThrow('characters');
  });

  it('rejects a token cut short', () => {
    expect(() => validateSetupToken('sk-ant-oat01-abc')).toThrow('cut short');
    expect(() => validateSetupToken('sk-ant-oat')).toThrow('cut short');
  });

  it('never repeats the token in its error', () => {
    const bad = ['sk-ant-oat01-secret value', 'sk-ant-api03-secret', 'secret', 'sk-ant-oat01-secret"', 'sk-ant-oatsecret'];
    for (const input of bad) {
      let message = '';
      try {
        validateSetupToken(input);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, input).not.toBe('');
      expect(message, input).not.toContain('secret');
    }
  });
});

describe('extractSetupToken', () => {
  it('takes a bare token', () => {
    expect(extractSetupToken(TOKEN)).toBe(TOKEN);
    expect(extractSetupToken(`${TOKEN}\n`)).toBe(TOKEN);
  });

  it('takes a token in single or double quotes', () => {
    expect(extractSetupToken(`"${TOKEN}"`)).toBe(TOKEN);
    expect(extractSetupToken(`'${TOKEN}'\n`)).toBe(TOKEN);
  });

  it('does not strip mismatched quotes', () => {
    expect(() => extractSetupToken(`"${TOKEN}'`)).toThrow();
  });

  it('reads the token out of a dotenv file, in every form the .env loader takes', () => {
    expect(extractSetupToken(`${SETUP_TOKEN_ENV}=${TOKEN}\n`)).toBe(TOKEN);
    expect(extractSetupToken(`export ${SETUP_TOKEN_ENV}="${TOKEN}"\n`)).toBe(TOKEN);
    expect(extractSetupToken(`${SETUP_TOKEN_ENV} = '${TOKEN}'`)).toBe(TOKEN);
    expect(extractSetupToken(`# claude login\n\nOTHER=1\n${SETUP_TOKEN_ENV}=${TOKEN}\nMORE=2\n`)).toBe(TOKEN);
    expect(extractSetupToken(`${SETUP_TOKEN_ENV}=${TOKEN}\r\n`)).toBe(TOKEN);
  });

  it('takes the last assignment when a file sets the token twice, as the .env loader does', () => {
    const older = `sk-ant-oat01-${'z'.repeat(60)}`;
    expect(extractSetupToken(`${SETUP_TOKEN_ENV}=${older}\n${SETUP_TOKEN_ENV}=${TOKEN}\n`)).toBe(TOKEN);
  });

  it('rejects a dotenv file whose token is empty, rather than reading the file as a token', () => {
    expect(() => extractSetupToken(`${SETUP_TOKEN_ENV}=\n`)).toThrow('No token entered');
  });

  it('rejects a dotenv file holding some other key only', () => {
    expect(() => extractSetupToken('ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz\n')).toThrow();
  });

  it('drops bracketed-paste markers around a pasted token', () => {
    expect(extractSetupToken(`\x1b[200~${TOKEN}\x1b[201~`)).toBe(TOKEN);
    // A raw-mode reader drops the ESC itself and keeps the rest of the marker.
    expect(extractSetupToken(`[200~${TOKEN}[201~`)).toBe(TOKEN);
  });

  it('rejects two tokens pasted at once', () => {
    expect(() => extractSetupToken(`${TOKEN}\n${TOKEN}\n`)).toThrow('one line');
  });
});

describe('setupTokenAddError', () => {
  it('allows --token on its own, for claude', () => {
    expect(setupTokenAddError({})).toBeNull();
    expect(setupTokenAddError({ cli: 'claude' })).toBeNull();
  });

  it('refuses --token with --api or --provider', () => {
    expect(setupTokenAddError({ api: true })).toMatch(/--api or --provider/);
    expect(setupTokenAddError({ provider: 'glm' })).toMatch(/--api or --provider/);
  });

  it('refuses --token for another CLI', () => {
    expect(setupTokenAddError({ cli: 'codex' })).toMatch(/only with the claude CLI, not --cli codex/);
    expect(setupTokenAddError({ cli: 'agy' })).toMatch(/not --cli agy/);
  });
});

describe('setupTokenUpdateError', () => {
  it('allows a claude profile, the cli unset meaning claude', () => {
    expect(setupTokenUpdateError('w', { cli: 'claude' }, {})).toBeNull();
    expect(setupTokenUpdateError('w', {}, { unsetEnv: [] })).toBeNull();
  });

  it('takes the source profile too: its token goes in ~/.claude/.env, used by aimux run and use', () => {
    expect(setupTokenUpdateError('main', { cli: 'claude', is_source: true }, {})).toBeNull();
  });

  it('refuses a profile of another CLI, and a switch to one in the same call', () => {
    expect(setupTokenUpdateError('c', { cli: 'codex' }, {})).toMatch(/not codex/);
    expect(setupTokenUpdateError('w', { cli: 'claude' }, { cli: 'codex' })).toMatch(/not codex/);
  });

  it('allows a switch to claude in the same call', () => {
    expect(setupTokenUpdateError('c', { cli: 'codex' }, { cli: 'claude' })).toBeNull();
  });

  it('refuses setting and unsetting the token at once', () => {
    expect(setupTokenUpdateError('w', { cli: 'claude' }, { unsetEnv: ['FOO', SETUP_TOKEN_ENV] })).toMatch(/contradict/);
  });
});

describe('inheritedSetupTokenWarning', () => {
  const shellToken = { [SETUP_TOKEN_ENV]: TOKEN };

  it('warns when the shell carries a token of its own and the profile has none', () => {
    const warning = inheritedSetupTokenWarning('work', {}, 'claude', shellToken);
    expect(warning).toMatch(/instead of 'work's own login/);
    expect(warning).not.toContain(TOKEN);
  });

  it('treats an unset cli as claude', () => {
    expect(inheritedSetupTokenWarning('work', {}, undefined, shellToken)).not.toBeNull();
  });

  it('stays quiet when the profile has its own token, which wins', () => {
    expect(inheritedSetupTokenWarning('a', { [SETUP_TOKEN_ENV]: 'x' }, 'claude', shellToken)).toBeNull();
  });

  it('stays quiet when the token came from `aimux use`, which aimux drops itself', () => {
    expect(inheritedSetupTokenWarning('work', {}, 'claude', { ...shellToken, AIMUX_MANAGED: `CLAUDE_CONFIG_DIR ${SETUP_TOKEN_ENV} AIMUX_PROFILE` })).toBeNull();
  });

  it('still warns when AIMUX_MANAGED lists other keys only', () => {
    expect(inheritedSetupTokenWarning('work', {}, 'claude', { ...shellToken, AIMUX_MANAGED: 'CLAUDE_CONFIG_DIR AIMUX_PROFILE' })).not.toBeNull();
  });

  it('stays quiet with no token in the shell, or an empty one', () => {
    expect(inheritedSetupTokenWarning('work', {}, 'claude', {})).toBeNull();
    expect(inheritedSetupTokenWarning('work', {}, 'claude', { [SETUP_TOKEN_ENV]: '' })).toBeNull();
  });

  it('stays quiet for another CLI, which never reads the token', () => {
    expect(inheritedSetupTokenWarning('c', {}, 'codex', shellToken)).toBeNull();
  });
});

describe('shellTokenToDrop', () => {
  const shellToken = { [SETUP_TOKEN_ENV]: TOKEN };
  const work: ProfileConfig = { cli: 'claude', path: '/p/work' };

  it('drops a token from outside aimux for a profile without one', () => {
    expect(shellTokenToDrop(work, {}, shellToken)).toBe(true);
    expect(shellTokenToDrop({ path: '/p/work' } as ProfileConfig, {}, shellToken)).toBe(true); // cli defaults to claude
  });

  it('keeps it for the source profile, the user\'s own environment', () => {
    expect(shellTokenToDrop({ cli: 'claude', path: '/h/.claude', is_source: true }, {}, shellToken)).toBe(false);
  });

  it('has nothing to drop when the profile exports its own, or aimux set the one there', () => {
    expect(shellTokenToDrop(work, { [SETUP_TOKEN_ENV]: 'own' }, shellToken)).toBe(false);
    expect(shellTokenToDrop(work, {}, { ...shellToken, AIMUX_MANAGED: `${SETUP_TOKEN_ENV} AIMUX_PROFILE` })).toBe(false);
  });

  it('has nothing to drop with no token in the shell, or for another CLI', () => {
    expect(shellTokenToDrop(work, {}, {})).toBe(false);
    expect(shellTokenToDrop(work, {}, { [SETUP_TOKEN_ENV]: '' })).toBe(false);
    expect(shellTokenToDrop({ cli: 'codex', path: '/p/cx' }, {}, shellToken)).toBe(false);
  });
});

describe('a setup-token in the profile .env', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aimux-token-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('round-trips next to other vars, chmod 600', () => {
    writeProfileDotEnv(dir, { FOO: 'bar' });
    mergeProfileDotEnv(dir, [`${SETUP_TOKEN_ENV}=${TOKEN}`], []);
    const parsed = parseDotenv(readFileSync(join(dir, '.env'), 'utf-8'));
    expect(parsed).toEqual({ FOO: 'bar', CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
  });

  it('is replaced in place, not duplicated', () => {
    const older = `sk-ant-oat01-${'z'.repeat(60)}`;
    writeProfileDotEnv(dir, { [SETUP_TOKEN_ENV]: older, FOO: 'bar' });
    mergeProfileDotEnv(dir, [`${SETUP_TOKEN_ENV}=${TOKEN}`], []);
    const text = readFileSync(join(dir, '.env'), 'utf-8');
    expect(text.match(/CLAUDE_CODE_OAUTH_TOKEN=/g)).toHaveLength(1);
    expect(parseDotenv(text)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, FOO: 'bar' });
  });

  it('is written bare, the way claude and a shell read it back', () => {
    writeProfileDotEnv(dir, { [SETUP_TOKEN_ENV]: TOKEN });
    expect(readFileSync(join(dir, '.env'), 'utf-8')).toContain(`\n${SETUP_TOKEN_ENV}=${TOKEN}\n`);
  });
});
