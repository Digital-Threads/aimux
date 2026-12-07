import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSetupToken } from './apiProfile.js';

const TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;

/**
 * How to run `claude setup-token` under `script`, which gives it a terminal of its own
 * and keeps a copy of what it prints in `logFile`. Null where there is no `script`
 * (Windows): there the token is pasted.
 */
export function captureCommand(platform: NodeJS.Platform, logFile: string, cli = 'claude'): { cmd: string; args: string[] } | null {
  // util-linux and BusyBox both take -q and -c; BSD script takes the command after the file.
  if (platform === 'linux') return { cmd: 'script', args: ['-q', '-c', `${cli} setup-token`, logFile] };
  if (platform === 'darwin') return { cmd: 'script', args: ['-q', logFile, cli, 'setup-token'] };

  return null;
}

/** What a terminal shows of `raw`: colours, cursor moves and carriage returns left out. */
function plainText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r/g, '');
}

/**
 * The setup-tokens in what `claude setup-token` printed, the likeliest first. A token
 * wider than the terminal comes out over several lines: the lines right after it that
 * hold nothing but token characters are the rest of it. Joined is the first guess, the
 * first line alone the second.
 */
export function tokensIn(raw: string): string[] {
  const lines = plainText(raw).split('\n');
  const found: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const match = /sk-ant-oat\d+-[A-Za-z0-9_-]+/.exec(lines[i]);
    if (!match) continue;

    const firstLine = match[0];
    let joined = firstLine;
    if (lines[i].slice(match.index + firstLine.length).trim() === '') {
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        // A token again is the screen drawn anew, not the rest of this one.
        if (!next || !TOKEN_CHARS.test(next) || next.startsWith('sk-ant-oat')) break;
        joined += next;
      }
    }

    for (const token of [joined, firstLine]) {
      if (!found.includes(token)) found.push(token);
    }
  }

  return found.filter((token) => {
    try {
      validateSetupToken(token);
      return true;
    } catch {
      return false;
    }
  });
}

/** Whether Anthropic takes a token: yes, no, or null when it could not be asked. */
export type TokenCheck = (token: string) => Promise<boolean | null>;

/**
 * Run `claude setup-token` in this terminal and take the token it prints, once Anthropic
 * accepts it. Null when it could not be taken (no `script` here, the sign-in was
 * cancelled, no guess was accepted): the caller asks for a paste. The copy of the output
 * holds the token, so it lives in a folder only this user can open, and goes at once.
 */
export async function makeSetupToken(
  env: NodeJS.ProcessEnv,
  check: TokenCheck,
  options: { platform?: NodeJS.Platform; tmp?: string } = {},
): Promise<string | null> {
  const dir = mkdtempSync(join(options.tmp ?? tmpdir(), 'aimux-token-'));

  try {
    const logFile = join(dir, 'out');
    const capture = captureCommand(options.platform ?? process.platform, logFile);
    const run = capture && spawnSync(capture.cmd, capture.args, { stdio: 'inherit', env });

    if (!run || run.error) {
      spawnSync('claude', ['setup-token'], { stdio: 'inherit', env });
      return null;
    }

    let out: string;
    try {
      out = readFileSync(logFile, 'utf-8');
    } catch {
      return null;
    }

    const guesses = tokensIn(out);
    for (const token of guesses) {
      const accepted = await check(token);
      if (accepted) return token;
      // Not asked (offline): one token and nothing else is what a paste would have given.
      if (accepted === null && guesses.length === 1) return token;
    }

    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
