import type { AimuxConfig, ProfileConfig } from '../types/index.js';
import { join } from 'node:path';
import { getProfile } from './config.js';
import { expandHome } from './paths.js';
import { codexQuotaHit, findRollout, rolloutId, rolloutTouchedSince } from './codexMarkers.js';
import {
  fetchRateLimits, fmtPct, formatResetAt, pickFreestProfile, rateLimitProfiles,
  type RateLimitProbe, type RateLimitStatus,
} from './limits.js';
import { findTranscript, sessionQuotaHit, sessionTouchedSince, type QuotaHit } from './sessionMarkers.js';

export interface ContinuationPlan {
  sessionId: string;
  hit: QuotaHit;
  /** The freest other subscription of the same CLI, or null when none has room. */
  next: { profile: string; status: RateLimitStatus } | null;
}

/**
 * After an interactive claude or codex session exits: did it stop because its
 * subscription ran out, and if so, where can it carry on?
 *
 * Sessions are shared (claude's `projects/`, codex's `sessions/`), so the same session
 * resumes under any profile of that CLI — only the login changes. Detection is local
 * (each CLI records the spent window in the session's own file), so an ordinary exit
 * costs no network; only a real hit probes the other profiles to rank them.
 */
export async function planContinuation(
  config: AimuxConfig,
  profileName: string,
  /** The session this launch ended on, when aimux knows it (followed from the running
   *  process, or named in the args); otherwise the one written to since `since`. */
  session: { id?: string; since: number },
  probe: (profile: ProfileConfig, profilePath: string) => Promise<RateLimitProbe> = fetchRateLimits,
  now: number = Date.now(),
): Promise<ContinuationPlan | null> {
  const profile = getProfile(config, profileName);
  const cli = profile.cli ?? 'claude';
  const found = cli === 'claude' ? claudeSession(config, profile, session)
    : cli === 'codex' ? codexSession(profile, session)
      : null;
  if (!found) return null;
  const { sessionId, hit } = found;

  // The hit was left by an earlier run — the session was continued here after it and
  // nobody has replied since. This profile did not run out.
  if (hit.at !== undefined && hit.at < session.since) return null;

  // The window reset while the session sat idle: this subscription has room again,
  // so there is nothing to move.
  if (hit.resetsAt !== undefined && hit.resetsAt <= now) return null;

  const others = rateLimitProfiles(config.profiles)
    .filter((name) => name !== profileName && (config.profiles[name].cli ?? 'claude') === cli);
  const probes = new Map(await Promise.all(others.map(async (name) => {
    const p = config.profiles[name];
    return [name, await probe(p, expandHome(p.path))] as const;
  })));

  const freest = pickFreestProfile(probes, config.spend_order);
  const status = freest ? probes.get(freest)?.status : null;

  return { sessionId, hit, next: freest && status ? { profile: freest, status } : null };
}

function claudeSession(config: AimuxConfig, profile: ProfileConfig, session: { id?: string; since: number }) {
  const sessionId = session.id ?? sessionTouchedSince(config, expandHome(profile.path), session.since);
  const transcript = sessionId ? findTranscript(config, sessionId) : null;
  const hit = transcript ? sessionQuotaHit(transcript) : null;
  return sessionId && hit ? { sessionId, hit } : null;
}

function codexSession(profile: ProfileConfig, session: { id?: string; since: number }) {
  const sessions = join(expandHome(profile.path), 'sessions');
  const rollout = session.id ? findRollout(sessions, session.id) : rolloutTouchedSince(sessions, session.since);
  const sessionId = rollout ? rolloutId(rollout) : undefined;
  const hit = rollout ? codexQuotaHit(rollout) : null;
  return sessionId && hit ? { sessionId, hit } : null;
}

// The flags that choose which session claude opens. A continuation replaces them with
// its own `--resume <id>`; everything else the user passed comes along.
const SELECTOR_WITH_VALUE = new Set(['--session-id']);
const SELECTOR_OPTIONAL_VALUE = new Set(['--resume', '-r', '--from-pr', '--teleport']);
const SELECTOR_BARE = new Set(['--continue', '-c', '--fork-session']);
const SELECTOR_INLINE = /^--(resume|session-id|from-pr|teleport)=/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const takesValue = (args: string[], i: number) => args[i + 1] !== undefined && !args[i + 1].startsWith('-');

/**
 * The session id the args name (`--resume <id>`, `--session-id <id>`), if they name one.
 * Only a real session id counts — `--resume auth-bug` is a picker search — and none with
 * `--fork-session`, which moves the conversation to a new id.
 */
export function sessionIdFromArgs(args: string[]): string | undefined {
  if (args.includes('--fork-session')) return undefined;

  for (let i = 0; i < args.length; i++) {
    const inline = args[i].match(/^--(?:resume|session-id)=(.+)$/)?.[1];
    const next = (args[i] === '--resume' || args[i] === '-r' || args[i] === '--session-id') && takesValue(args, i)
      ? args[i + 1]
      : undefined;
    const id = inline ?? next;
    if (id && UUID.test(id)) return id;
  }
  return undefined;
}

/**
 * The args to carry a session over to another subscription: the user's own flags
 * (permissions, extra dirs, MCP config, …) plus `--resume <id>`. Whatever picked the old
 * session is dropped, and so is a leading prompt, which would otherwise be sent again.
 */
export function continuationArgs(original: string[], sessionId: string): string[] {
  // ponytail: a prompt placed after other flags looks like a flag's value and is kept;
  // telling them apart needs claude's own flag table.
  const kept: string[] = [];
  for (let i = 0; i < original.length; i++) {
    const arg = original[i];
    if (i === 0 && !arg.startsWith('-')) continue;
    if (SELECTOR_BARE.has(arg) || SELECTOR_INLINE.test(arg)) continue;
    if (SELECTOR_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (SELECTOR_OPTIONAL_VALUE.has(arg)) {
      if (takesValue(original, i)) i++;
      continue;
    }
    kept.push(arg);
  }
  return [...kept, '--resume', sessionId];
}

/** The session a codex launch names: `resume <id>`. */
export function codexSessionIdFromArgs(args: string[]): string | undefined {
  return args[0] === 'resume' && args[1] && UUID.test(args[1]) ? args[1] : undefined;
}

/** codex's options that take a value (codex 0.174): the arg after one is its value. */
const CODEX_VALUE_FLAGS = new Set([
  '-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '--env',
  '-i', '--image', '-m', '--model', '--local-provider', '-p', '--profile', '-s', '--sandbox',
  '-C', '--cd', '--add-dir', '-a', '--ask-for-approval',
]);

/**
 * The args to carry a codex session over: `resume <id>`, then the user's own flags —
 * codex takes its session flags after `resume` as well. Whatever picked the old session
 * (`resume <id>`, `--last`, `--all`) is dropped, and so is the opening prompt, wherever
 * it stood among the flags: the session already holds it.
 */
export function codexContinuationArgs(original: string[], sessionId: string): string[] {
  const kept: string[] = [];

  for (let i = original[0] === 'resume' ? 1 : 0; i < original.length; i++) {
    const arg = original[i];
    if (arg === '--') break;
    if (arg === '--last' || arg === '--all') continue;

    if (CODEX_VALUE_FLAGS.has(arg)) {
      kept.push(...original.slice(i, i + 2));
      i++;
    } else if (arg.startsWith('-')) {
      kept.push(arg);
    }
    // Anything else is the session `resume` named or the prompt: both are replaced.
  }

  return ['resume', sessionId, ...kept];
}

/** Whether the args already choose which session claude opens. */
function namesSession(args: string[]): boolean {
  return args.some((a) => SELECTOR_BARE.has(a) || SELECTOR_WITH_VALUE.has(a) || SELECTOR_OPTIONAL_VALUE.has(a) || SELECTOR_INLINE.test(a));
}

/**
 * An unattended `-p` run under an id aimux chose, so that it knows the session to carry
 * on when the run stops on a spent window. Args that already pick a session keep theirs.
 */
export function withSessionId(args: string[], id: string): string[] {
  return namesSession(args) ? args : ['--session-id', id, ...args];
}

/** What a `-p` run carried over says in place of its prompt, which the session already holds. */
export const CARRY_ON_PROMPT = 'Your last turn was cut off because a usage limit ran out. You now run on another subscription: carry on with the task from where it stopped.';

/**
 * Where the prompt the transcript recorded stands in the args: the last arg that is it,
 * else the last one that ends it on a line of its own (claude puts piped input ahead of
 * the prompt). -1 when the prompt came on stdin alone.
 */
function promptIndex(args: string[], prompt: string): number {
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === prompt) return i;
  }
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] && !args[i].startsWith('-') && prompt.endsWith(`\n${args[i]}`)) return i;
  }

  return -1;
}

/**
 * The args to carry an unattended `-p` run over: the user's flags and `--resume <id>`,
 * with the prompt the run already sent (`prompt`, as the transcript recorded it) replaced
 * by a word to carry on — put right after `-p`, where no flag can take it for its value.
 */
export function printContinuationArgs(original: string[], sessionId: string, prompt?: string): string[] {
  const args = original.filter((a) => a !== CARRY_ON_PROMPT);
  const at = prompt === undefined ? -1 : promptIndex(args, prompt);
  const kept = continuationArgs(at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 1)], sessionId);
  const print = kept.findIndex((a) => a === '-p' || a === '--print');

  return [...kept.slice(0, print + 1), CARRY_ON_PROMPT, ...kept.slice(print + 1)];
}

/** One launch of the CLI: how it exited and which session it ended on. */
export interface LaunchResult {
  code: number;
  /** When the launch began, for telling this run's hit from an earlier one's. */
  since: number;
  sessionId?: string;
  /** The subscription the person already agreed to move to, inside claude (the mod's
   *  `/exit`); absent when they did not. */
  moveAgreed?: string;
  /** They ran /exit after a move offered before anything ran out (a cold cache, a
   *  subscription earlier in the spend order with room again): the move goes where the
   *  offer named, with no limit hit, once they say yes to it here. */
  moveAnytime?: boolean;
  /** What the CLI printed, held back (an unattended `-p` run): it goes out only if this
   *  launch is the last, since a run that moves on would leave two answers on stdout. */
  output?: string;
}

/** What the loop needs from the outside world — the CLI wires the real ones. */
export interface RunDeps {
  /** Everything a profile needs right before the CLI starts under it. */
  prepare(profile: string): void;
  launch(profile: string, args: string[]): Promise<LaunchResult>;
  plan(profile: string, session: { id?: string; since: number }): Promise<ContinuationPlan | null>;
  ask(question: string): boolean;
  say(line: string): void;
  /** Print a launch's held-back output: to stdout as the answer, or to stderr when a
   *  later launch carried the run on. */
  emit?(text: string, isAnswer: boolean): void;
}

/** Claude's window names, in the words its own status line uses. */
function describeWindow(rateLimitType: string | undefined): string {
  if (rateLimitType === 'five_hour') return '5-hour';
  if (rateLimitType?.startsWith('seven_day')) return 'weekly';
  return 'usage';
}

/**
 * Run the CLI under a profile and, each time its session stops on a spent window,
 * carry that same session over to the subscription with the most room — asking first,
 * unless the person already agreed inside claude, or nobody is there to ask (an
 * unattended `-p` run). Returns the last launch's exit code.
 *
 * `continuable`: an interactive claude or codex session, or an unattended claude `-p`
 * run that keeps its session. A subcommand has no conversation to carry on.
 */
export async function runWithContinuation(
  profile: string,
  cliArgs: string[],
  continuable: boolean,
  deps: RunDeps,
  options: {
    cli?: string;
    /** A `-p` run nobody watches: it moves without asking. */
    unattended?: boolean;
    /** The args that resume a session elsewhere, from the args the last launch ran with. */
    carry?: (args: string[], sessionId: string) => string[];
  } = {},
): Promise<number> {
  const cli = options.cli ?? 'claude';
  const carry = options.carry ?? (cli === 'codex' ? codexContinuationArgs : continuationArgs);
  let current = profile;
  let args = cliArgs;
  deps.prepare(current);
  let run = await deps.launch(current, args);

  while (continuable) {
    if (run.moveAgreed && run.moveAnytime) {
      if (!run.sessionId) {
        deps.say(`\naimux could not tell which session this was. To carry it on: aimux run ${run.moveAgreed} --continue`);
        break;
      }

      // Nothing ran out: /exit may just have been the person leaving, so it is asked.
      if (!deps.ask(`\nCarry this session on to ${run.moveAgreed}, as the band offered? [Y/n] `)) break;

      current = run.moveAgreed;
      args = carry(args, run.sessionId);
      deps.prepare(current);
      if (run.output) deps.emit?.(run.output, false);
      run = await deps.launch(current, args);
      continue;
    }

    const plan = await deps.plan(current, { id: run.sessionId, since: run.since });
    if (!plan) {
      // They pressed Enter on an offer to move, but the transcript records no spent
      // window (a busy API, or a window that reset meanwhile): aimux moves nothing on
      // its own account — and says how to, rather than exit without a word.
      if (run.moveAgreed) {
        const resume = run.sessionId ? `--resume ${run.sessionId}` : '--continue';
        deps.say(`\naimux found no spent limit recorded for this session, so it stays on ${current}.`
          + ` To carry it on elsewhere: aimux run ${run.moveAgreed} ${resume}`);
      }
      break;
    }

    const resets = plan.hit.resetsAt ? ` (resets ${formatResetAt(plan.hit.resetsAt)})` : '';
    const hitLine = `\n⚠ ${current} hit its ${describeWindow(plan.hit.rateLimitType)} limit${resets}`;
    if (!plan.next) {
      deps.say(`${hitLine}, and no other ${cli} subscription has room right now.`);
      break;
    }

    // A run that moves on leaves its answer to the next one: what it printed is the limit's error.
    if (run.output) {
      deps.emit?.(run.output, false);
      run = { ...run, output: undefined };
    }

    const { fiveHourPct, weeklyPct } = plan.next.status;
    const where = `${plan.next.profile} (5h ${fmtPct(fiveHourPct)}, 7d ${fmtPct(weeklyPct)})`;
    if (run.moveAgreed) {
      deps.say(`${hitLine}. Continuing this session on ${where}.`);
    } else if (options.unattended) {
      deps.say(`${hitLine}. Nobody is here to ask, so this run moves to ${where}.`);
    } else if (!deps.ask(`${hitLine}.\nContinue this session on ${where}? [Y/n] `)) {
      break;
    }

    current = plan.next.profile;
    args = carry(args, plan.sessionId);
    deps.prepare(current);
    run = await deps.launch(current, args);
  }

  if (run.output) deps.emit?.(run.output, true);

  return run.code;
}
