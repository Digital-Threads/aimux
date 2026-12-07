import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from 'node:fs';
import { listRolloutFiles } from './codexSessionScanner.js';
import type { QuotaHit } from './sessionMarkers.js';

// What a codex session leaves behind: its rollout, `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`,
// shared by every codex profile — so it names the session, never the subscription.

const ROLLOUT_ID = /rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The session id a rollout's file name carries: what `codex resume <id>` takes. */
export function rolloutId(path: string): string | undefined {
  return path.match(ROLLOUT_ID)?.[1];
}

/** Part of a file: the first `bytes`, or the last. Null when it cannot be read. */
function slice(path: string, bytes: number, fromEnd: boolean): string | null {
  try {
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, bytes);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, fromEnd ? size - length : 0);
      return buffer.toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * A thread codex started for itself inside a session — its guardian review, a subagent.
 * Its first record names the parent thread; it is never the session a person resumes.
 * Both fields come before the long `base_instructions`, so the file's head holds them.
 */
function isChildThread(path: string): boolean {
  const head = slice(path, 16 * 1024, false) ?? '';
  return /"parent_thread_id"\s*:\s*"/.test(head) || /"source"\s*:\s*\{\s*"subagent"/.test(head);
}

/** The session rollouts under a `sessions/` dir, children of other threads left out. */
function sessionRollouts(sessionsDir: string): string[] {
  return listRolloutFiles(sessionsDir).filter((p) => p.endsWith('.jsonl') && !isChildThread(p));
}

/** The rollout of a session, by its id. */
export function findRollout(sessionsDir: string, sessionId: string): string | null {
  return listRolloutFiles(sessionsDir).find((p) => p.endsWith(`-${sessionId}.jsonl`)) ?? null;
}

/**
 * The session rollout written most recently at or after `sinceMs` — the one a launch
 * that started then was working on, when nothing better names it. Every codex profile
 * shares `sessions/`, so a session another terminal ran meanwhile can be newer.
 */
export function rolloutTouchedSince(sessionsDir: string, sinceMs: number): string | null {
  let best: { path: string; mtime: number } | null = null;
  for (const path of sessionRollouts(sessionsDir)) {
    let mtime: number;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (mtime >= sinceMs && (!best || mtime > best.mtime)) best = { path, mtime };
  }
  return best?.path ?? null;
}

function childPids(pid: number): number[] {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf-8').trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

/**
 * Follow which session a running codex is on. Run in-process (`--no-daemon`, as aimux
 * starts it) codex keeps its session's rollout open for writing, so the files the process
 * — or the binary an npm wrapper started — holds open name it, including after a resume
 * inside the session. Linux only (`/proc`); elsewhere it names nothing, and the caller
 * falls back to the newest rollout.
 */
export function followCodexSession(
  pid: number,
  intervalMs = 1000,
): { current: () => string | undefined; stop: () => void } {
  const isSession = new Map<string, boolean>();
  let last: string | undefined;

  const look = () => {
    for (const p of [pid, ...childPids(pid)]) {
      let fds: string[];
      try {
        fds = readdirSync(`/proc/${p}/fd`);
      } catch {
        continue; // not Linux, or the process is gone — keep what we saw
      }

      for (const fd of fds) {
        let target: string;
        try {
          target = readlinkSync(`/proc/${p}/fd/${fd}`);
        } catch {
          continue;
        }
        const id = rolloutId(target);
        if (!id) continue;

        if (!isSession.has(target)) isSession.set(target, !isChildThread(target));
        if (isSession.get(target)) last = id;
      }
    }
  };

  look();
  const timer = setInterval(look, intervalMs);
  timer.unref();

  return { current: () => last, stop: () => clearInterval(timer) };
}

interface CodexWindow {
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
}

interface CodexRateLimits {
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
  credits?: { has_credits?: boolean; unlimited?: boolean } | null;
  rate_limit_reached_type?: string | null;
}

/** codex's window lengths, in the names claude gives the same windows. */
function windowName(minutes: number | undefined): string | undefined {
  if (minutes === 300) return 'five_hour';
  if (minutes === 10080) return 'seven_day';
  return undefined;
}

/** The window that stopped the session: a spent one, else the fullest. */
function hitOf(limits: CodexRateLimits): Omit<QuotaHit, 'at'> {
  const windows = [limits.primary, limits.secondary].filter((w): w is CodexWindow => Boolean(w));
  const window = windows.find((w) => (w.used_percent ?? 0) >= 100)
    ?? windows.sort((a, b) => (b.used_percent ?? 0) - (a.used_percent ?? 0))[0];
  return {
    rateLimitType: windowName(window?.window_minutes),
    resetsAt: typeof window?.resets_at === 'number' ? window.resets_at * 1000 : undefined,
  };
}

/** Whether codex can no longer answer on this subscription: it says so, or a window is
 *  spent and there are no credits to carry on with. */
function refused(limits: CodexRateLimits): boolean {
  if (limits.rate_limit_reached_type) return true;

  const spent = [limits.primary, limits.secondary].some((w) => (w?.used_percent ?? 0) >= 100);
  return spent && !limits.credits?.has_credits && !limits.credits?.unlimited;
}

const TAIL_BYTES = 256 * 1024;

/**
 * Whether a codex session stopped on a spent subscription.
 *
 * codex records the account's windows after every reply (`token_count.rate_limits`), and
 * when the API turns a turn away it can record the error as well
 * (`codex_error_info: "usage_limit_exceeded"`). Only the newest of those counts: a hit the
 * session later got past is followed by a reply with room. Only the file's tail is read.
 */
export function codexQuotaHit(rolloutPath: string): QuotaHit | null {
  const lines = (slice(rolloutPath, TAIL_BYTES, true) ?? '').split('\n');
  let refusedAt: number | undefined;
  let turnedAway = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    let record: { timestamp?: string; type?: string; payload?: { type?: string; codex_error_info?: unknown; rate_limits?: CodexRateLimits | null } };
    try {
      record = JSON.parse(lines[i]);
    } catch {
      continue; // blank line, or the cut-off first line of the tail
    }
    if (record?.type !== 'event_msg') continue;

    const at = record.timestamp ? Date.parse(record.timestamp) : NaN;
    const payload = record.payload;

    if (payload?.type === 'error' && payload.codex_error_info === 'usage_limit_exceeded' && !turnedAway) {
      turnedAway = true;
      refusedAt = Number.isNaN(at) ? undefined : at;
      continue;
    }
    if (payload?.type !== 'token_count' || !payload.rate_limits) continue;

    if (turnedAway) return { ...hitOf(payload.rate_limits), at: refusedAt };
    if (!refused(payload.rate_limits)) return null;
    return { ...hitOf(payload.rate_limits), at: Number.isNaN(at) ? undefined : at };
  }

  return turnedAway ? { at: refusedAt } : null;
}
