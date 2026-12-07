import { writeFileSync, readFileSync, existsSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { parseDotenv, SETUP_TOKEN_ENV } from './run.js';
import type { ProfileConfig } from '../types/index.js';

/**
 * Default Claude model IDs offered when configuring a 3rd-party API profile.
 * Used both as the prompt placeholders and as the fallback when the user
 * accepts the default by entering nothing.
 */
export const API_MODEL_DEFAULTS = {
  ANTHROPIC_MODEL: 'claude-sonnet-5-5',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
} as const;

export interface ProviderPreset {
  label: string;
  baseUrl: string;
  /** Model mapped to ANTHROPIC_MODEL / opus / sonnet / haiku. Third-party providers
   *  usually expose one strong model — set only `default` then; `opus`/`sonnet`/`haiku`
   *  override per tier and otherwise fall back to `default`. */
  models: { default: string; opus?: string; sonnet?: string; haiku?: string };
}

/**
 * Ready-made Anthropic-compatible providers that run on the claude CLI by only
 * changing ANTHROPIC_BASE_URL + token. Base URLs are stable; model names drift, so
 * update with `aimux profile update <name> -e ANTHROPIC_MODEL=…` when a provider
 * renames. (Verified 2026-06.)
 */
export const PROVIDER_PRESETS: Record<string, ProviderPreset> = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/anthropic',
    // `deepseek-chat` / `deepseek-reasoner` are gone; `deepseek-v4-flash` is a retired
    // alias DeepSeek now serves with `deepseek-flash`.
    models: { default: 'deepseek-flash', opus: 'deepseek-v4-pro' },
  },
  kimi: {
    label: 'Kimi (Moonshot)',
    baseUrl: 'https://api.moonshot.ai/anthropic',
    models: { default: 'kimi-k2.5' },
  },
  glm: {
    label: 'GLM (Z.ai)',
    baseUrl: 'https://api.z.ai/api/anthropic',
    models: { default: 'glm-5.1', haiku: 'glm-4.5-air' },
  },
  qwen: {
    label: 'Qwen (Alibaba DashScope)',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/apps/anthropic',
    models: { default: 'qwen3.6-plus' },
  },
  minimax: {
    label: 'MiniMax',
    baseUrl: 'https://api.minimax.io/anthropic',
    models: { default: 'minimax-m2.7' },
  },
  mimo: {
    label: 'Xiaomi MiMo',
    baseUrl: 'https://api.xiaomimimo.com',
    models: { default: 'mimo-v2-pro' },
  },
};

/** The dotenv vars for a provider preset (+ token if given). Pure — used by both the
 *  interactive `--provider` flow and tests. */
export function providerEnv(preset: ProviderPreset, token?: string): Record<string, string> {
  const m = preset.models;
  const vars: Record<string, string> = {
    ANTHROPIC_BASE_URL: preset.baseUrl,
    ANTHROPIC_MODEL: m.default,
    ANTHROPIC_DEFAULT_OPUS_MODEL: m.opus ?? m.default,
    ANTHROPIC_DEFAULT_SONNET_MODEL: m.sonnet ?? m.default,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: m.haiku ?? m.default,
  };
  if (token) vars.ANTHROPIC_AUTH_TOKEN = token;
  return vars;
}

/**
 * Sequential line reader over a single stdin consumer. Reading multiple
 * prompts via repeated `readline.createInterface()` drops buffered input on
 * close (breaks piped/non-TTY), and muting readline's output writer stalls
 * its `question()` promise on Node 22+. This reader owns one `data` handler
 * and an explicit buffer, so no line is ever lost and secrets can be masked.
 *
 * - TTY: raw mode, echoes printable input (masked with `*` when `secret`),
 *   handles Enter, Backspace/Delete, and Ctrl+C.
 * - non-TTY (pipes/tests): splits incoming chunks on newlines; masking is a
 *   no-op since nothing is echoed.
 */
class StdinLineReader {
  private readonly stdin = process.stdin;
  private readonly isTTY = Boolean(process.stdin.isTTY);
  private buffer = '';
  private readonly completed: string[] = [];
  private waiter: { secret: boolean; resolve: (line: string) => void } | null = null;
  private attached = false;

  private ended = false;
  private lastWasCR = false;

  private readonly onData = (chunk: string): void => {
    if (this.isTTY) {
      this.consumeTty(chunk);
    } else {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        this.completed.push(this.buffer.slice(0, nl).replace(/\r$/, ''));
        this.buffer = this.buffer.slice(nl + 1);
      }
    }
    this.flush();
  };

  // On EOF (piped input with no trailing newline), surface the last partial
  // line and let any still-pending prompts resolve empty so defaults apply.
  private readonly onEnd = (): void => {
    this.ended = true;
    if (this.buffer.length > 0) {
      this.completed.push(this.buffer);
      this.buffer = '';
    }
    this.flush();
  };

  private consumeTty(chunk: string): void {
    for (const ch of chunk) {
      const wasCR = this.lastWasCR;
      this.lastWasCR = false;
      if (ch === '\r' || ch === '\n') {
        // Coalesce CRLF: a '\n' right after a '\r' is the same Enter press,
        // not a second (empty) line. Without this the next prompt resolves
        // empty and every later answer shifts up by one field.
        if (ch === '\n' && wasCR) continue;
        this.lastWasCR = ch === '\r';
        process.stdout.write('\n');
        this.completed.push(this.buffer);
        this.buffer = '';
      } else if (ch === '\u0003') { // Ctrl+C
        this.detach();
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        if (this.buffer.length > 0) {
          this.buffer = this.buffer.slice(0, -1);
          if (!this.waiter?.secret) process.stdout.write('\b \b');
        }
      } else if (ch >= ' ') {
        this.buffer += ch;
        process.stdout.write(this.waiter?.secret ? '*' : ch);
      }
    }
  }

  private flush(): void {
    while (this.waiter && this.completed.length > 0) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve(this.completed.shift()!);
    }
    if (this.ended && this.waiter) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve('');
    }
  }

  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    if (this.isTTY) this.stdin.setRawMode(true);
    this.stdin.resume();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', this.onData);
    this.stdin.on('end', this.onEnd);
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.stdin.removeListener('data', this.onData);
    this.stdin.removeListener('end', this.onEnd);
    if (this.isTTY) this.stdin.setRawMode(false);
    this.stdin.pause();
  }

  question(query: string, secret = false): Promise<string> {
    this.attach();
    process.stdout.write(query);
    return new Promise((resolve) => {
      this.waiter = { secret, resolve: (line) => resolve(line.trim()) };
      this.flush();
    });
  }

  close(): void {
    this.detach();
  }
}

/** Yes/no parse for confirmations: only an explicit `y`/`yes` (any case) consents. */
export function isAffirmative(answer: string): boolean {
  return /^y(es)?$/i.test(answer.trim());
}

/** Ask a `[y/N]` question on the shared stdin reader; false unless the answer is affirmative. */
export async function confirm(question: string): Promise<boolean> {
  const reader = new StdinLineReader();
  try {
    return isAffirmative(await reader.question(question));
  } finally {
    reader.close();
  }
}

/**
 * Interactively collect 3rd-party API endpoint credentials. Returns the env
 * var map to persist to the profile's `.env`. The auth token is read with no
 * echo; model fields fall back to {@link API_MODEL_DEFAULTS} when left blank.
 */
export async function collectApiCredentials(): Promise<Record<string, string>> {
  // label is padded so the `[default]` hints line up in the terminal.
  const MODEL_PROMPTS: ReadonlyArray<[key: keyof typeof API_MODEL_DEFAULTS, label: string]> = [
    ['ANTHROPIC_MODEL', 'Default model'],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'Opus model   '],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'Sonnet model '],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'Haiku model  '],
  ];

  const reader = new StdinLineReader();
  try {
    const vars: Record<string, string> = {};

    const baseUrl = await reader.question('  Base URL:                          ');
    if (baseUrl) vars.ANTHROPIC_BASE_URL = baseUrl;

    const authToken = await reader.question('  Auth token:                        ', true);
    if (authToken) vars.ANTHROPIC_AUTH_TOKEN = authToken;

    for (const [key, label] of MODEL_PROMPTS) {
      const fallback = API_MODEL_DEFAULTS[key];
      const answer = await reader.question(`  ${label} [${fallback}]: `);
      vars[key] = answer || fallback;
    }

    return vars;
  } finally {
    reader.close();
  }
}

/**
 * Provider-preset flow: fills base URL + model mapping from {@link PROVIDER_PRESETS}
 * and prompts ONLY for the API token. Returns the env var map to persist.
 */
export async function collectProviderCredentials(preset: ProviderPreset): Promise<Record<string, string>> {
  const reader = new StdinLineReader();
  try {
    const token = await reader.question(`  ${preset.label} API token:  `, true);
    if (!token) {
      // A base-URL preset without a token yields an unusable profile that `aimux status`
      // would still report as healthy — fail loudly instead.
      throw new Error('No API token entered — provider profile not created');
    }
    return providerEnv(preset, token);
  } finally {
    reader.close();
  }
}

export { SETUP_TOKEN_ENV };

const SETUP_TOKEN_PREFIX = 'sk-ant-oat';
// Real tokens run past 100 characters; anything this short after the prefix was cut.
const SETUP_TOKEN_MIN_BODY = 20;

/**
 * Check a `claude setup-token` value and return it trimmed. Catches the usual
 * slips before they land in a `.env`: an empty paste, an API key in its place, a
 * token cut short or broken by a line break. No message repeats the token.
 */
export function validateSetupToken(raw: string): string {
  const token = raw.trim();
  if (!token) throw new Error('No token entered. Run `claude setup-token` and paste what it prints.');
  if (token.startsWith('sk-ant-api')) {
    throw new Error('That is an API key, not a setup-token. For an API key use: aimux profile update <name> -e ANTHROPIC_API_KEY=…');
  }
  if (!token.startsWith(SETUP_TOKEN_PREFIX)) {
    throw new Error(`Not a setup-token: it should start with ${SETUP_TOKEN_PREFIX}. Run \`claude setup-token\` and paste what it prints.`);
  }
  if (/\s/.test(token)) throw new Error('The token has a space or line break in it. Paste it again as one line.');
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('The token has characters a setup-token never has. Paste it again, just the token.');
  if (token.length < SETUP_TOKEN_PREFIX.length + SETUP_TOKEN_MIN_BODY) throw new Error('The token looks cut short. Paste it again in full.');
  return token;
}

/**
 * The token in what was pasted or piped: the bare token, the token in quotes, or a
 * dotenv file holding `CLAUDE_CODE_OAUTH_TOKEN=…` (so `--token < token.env` works).
 * Bracketed-paste markers a terminal may wrap a paste in are dropped.
 */
export function extractSetupToken(input: string): string {
  const text = input.replace(/\x1b?\[20[01]~/g, '');
  const fromDotenv = parseDotenv(text)[SETUP_TOKEN_ENV];
  if (fromDotenv !== undefined) return validateSetupToken(fromDotenv);

  const bare = text.trim();
  const unquoted = /^(["'])(.*)\1$/s.exec(bare)?.[2] ?? bare;
  return validateSetupToken(unquoted);
}

/** All of a piped stdin, to its end. */
function readAllStdin(stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => { data += chunk; });
    stdin.once('end', () => resolve(data));
    stdin.once('error', reject);
    stdin.resume();
  });
}

/**
 * Ask for a `claude setup-token` value with no echo, or take it from a pipe
 * (`pbpaste | aimux profile add x --token`, `--token < token.env`), and return the
 * `.env` entry for it. With `make`, an Enter on its own (or, with `makeFirst`, nothing
 * at all) makes a new token instead; when that gives none, the token is asked for.
 */
export async function collectSetupToken(
  options: { make?: () => Promise<string | null>; makeFirst?: boolean } = {},
): Promise<Record<string, string>> {
  if (!process.stdin.isTTY) {
    return { [SETUP_TOKEN_ENV]: extractSetupToken(await readAllStdin()) };
  }

  let reader = new StdinLineReader();
  try {
    if (options.make) {
      let answer = '';
      if (!options.makeFirst) {
        console.log('Paste the token `claude setup-token` printed, or press Enter to make one now (input is hidden):');
        answer = await reader.question('  Token: ', true);
      }
      if (answer) return { [SETUP_TOKEN_ENV]: extractSetupToken(answer) };

      // claude takes the terminal over: aimux lets go of it first.
      reader.close();
      const made = await options.make();
      if (made) return { [SETUP_TOKEN_ENV]: made };

      reader = new StdinLineReader();
      console.log('aimux could not take the token from what claude printed. Paste it here (input is hidden):');
    } else {
      console.log('Paste the token `claude setup-token` printed (input is hidden):');
    }

    return { [SETUP_TOKEN_ENV]: extractSetupToken(await reader.question('  Token: ', true)) };
  } finally {
    reader.close();
  }
}

/** Why `profile add --token` can't go with the other options given, or null. */
export function setupTokenAddError(options: { api?: boolean; provider?: string; cli?: string }): string | null {
  if (options.api || options.provider) return '--token is a Claude subscription login; it does not go with --api or --provider';
  if ((options.cli ?? 'claude') !== 'claude') return `--token works only with the claude CLI, not --cli ${options.cli}`;
  return null;
}

/** Why `profile update --token` can't be applied to this profile with these options, or null. */
export function setupTokenUpdateError(
  name: string,
  profile: { cli?: string; is_source?: boolean },
  options: { cli?: string; unsetEnv?: string[] },
): string | null {
  const cli = options.cli ?? profile.cli ?? 'claude';
  if (cli !== 'claude') return `--token works only with the claude CLI, not ${cli}`;
  if (options.unsetEnv?.includes(SETUP_TOKEN_ENV)) return `--token and --unset-env ${SETUP_TOKEN_ENV} contradict each other`;
  return null;
}

/**
 * A warning when the shell carries a setup-token aimux did not put there (one from
 * the user's rc file) and the profile has none of its own: claude takes that token
 * ahead of the profile's login, so the session runs on whatever account it belongs to.
 */
export function inheritedSetupTokenWarning(
  profileName: string,
  profileEnv: Record<string, string>,
  cli: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!strayShellToken(profileEnv, cli, env)) return null;
  return `${SETUP_TOKEN_ENV} is set in this shell, so claude logs in with it instead of '${profileName}'s own login. Unset it (and drop it from your shell rc file), or give the profile its own token: aimux profile update ${profileName} --token`;
}

/** The shell holds a setup-token aimux did not set, for a claude profile with none of its own. */
function strayShellToken(profileEnv: Record<string, string>, cli: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if ((cli ?? 'claude') !== 'claude') return false;
  if (!env[SETUP_TOKEN_ENV] || profileEnv[SETUP_TOKEN_ENV] !== undefined) return false;
  return !(env.AIMUX_MANAGED ?? '').split(/\s+/).includes(SETUP_TOKEN_ENV);
}

/**
 * Whether `aimux use` should unset a setup-token the shell got from outside aimux:
 * left there, a plain `claude` after the switch runs on that token's account, not the
 * profile's. The source profile keeps it, as `aimux run` does (see baseEnvFor).
 */
export function shellTokenToDrop(
  profile: ProfileConfig,
  profileEnv: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !profile.is_source && strayShellToken(profileEnv, profile.cli, env);
}

/**
 * Seed a minimal `.claude.json` so Claude Code skips its first-run onboarding.
 *
 * Needed by EVERY claude profile, not just API ones. A fresh profile dir has no
 * `.claude.json`, so `hasCompletedOnboarding` is unset and claude opens the
 * first-run wizard — which includes an account step. That reads as "I already
 * logged in, why is it asking again?" even though `aimux auth login` wrote valid
 * credentials: the credentials are fine, the onboarding flag is what's missing.
 *
 * No-op if the file already exists (never clobbers a real one). Written chmod 600
 * alongside the profile's `.env`.
 */
export function seedClaudeOnboarding(profilePath: string): boolean {
  const target = join(profilePath, '.claude.json');
  if (existsSync(target)) return false;
  writeFileSync(target, JSON.stringify({ hasCompletedOnboarding: true }, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  return true;
}

/** @deprecated Renamed to `seedClaudeOnboarding` — it applies to every claude
 *  profile, not only API ones. Kept so `./core` consumers keep compiling. */
export const seedApiClaudeJson = seedClaudeOnboarding;

/** Quote a dotenv value only when it contains characters that need it. */
function serializeDotenvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@-]*$/.test(value)) return value;
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

/**
 * Write a profile's `.env` file with `chmod 600` so secrets are not
 * world-readable. Overwrites any existing file.
 */
export function writeProfileDotEnv(profilePath: string, vars: Record<string, string>): void {
  const lines = ['# Generated by aimux — do not commit', ''];
  for (const [key, value] of Object.entries(vars)) {
    lines.push(`${key}=${serializeDotenvValue(value)}`);
  }
  const target = join(profilePath, '.env');
  writeFileSync(target, lines.join('\n') + '\n', { encoding: 'utf-8', mode: 0o600 });
  // writeFileSync's mode only applies on creation; chmod so an overwrite of an
  // existing looser-permission file (e.g. a hand-written 0644 .env) is tightened too.
  chmodSync(target, 0o600);
}

/**
 * Apply `KEY=VALUE` sets and key unsets to a profile's `.env` file in place,
 * preserving existing entries. Re-writes with `chmod 600`. Returns the keys
 * that were set and unset for reporting.
 */
export function mergeProfileDotEnv(
  profilePath: string,
  set: string[],
  unset: string[],
): { set: string[]; unset: string[] } {
  const dotenvPath = join(profilePath, '.env');
  const vars = existsSync(dotenvPath) ? parseDotenv(readFileSync(dotenvPath, 'utf-8')) : {};

  const setKeys: string[] = [];
  for (const pair of set) {
    const eq = pair.indexOf('=');
    if (eq < 1) throw new Error(`Invalid env assignment '${pair}': expected KEY=VALUE`);
    const key = pair.slice(0, eq).trim();
    vars[key] = pair.slice(eq + 1);
    setKeys.push(key);
  }
  for (const key of unset) delete vars[key];

  writeProfileDotEnv(profilePath, vars);
  return { set: setKeys, unset };
}

/**
 * Return a warning string if the profile's `.env` is readable beyond the
 * owner (mode has group/other bits set), else null. Lets callers nudge users
 * toward `chmod 600` the way docker warns about loose key permissions.
 */
export function checkDotenvPermissions(profilePath: string): string | null {
  const dotenvPath = join(profilePath, '.env');
  try {
    const mode = statSync(dotenvPath).mode & 0o777;
    if (mode & 0o077) {
      return `${dotenvPath} is readable by group/other (mode ${mode.toString(8).padStart(3, '0')}). Run: chmod 600 ${dotenvPath}`;
    }
  } catch {
    // no .env or not stat-able — nothing to warn about
  }
  return null;
}
