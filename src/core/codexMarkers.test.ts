import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexQuotaHit, findRollout, followCodexSession, rolloutId, rolloutTouchedSince } from './codexMarkers.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aimux-codex-markers-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const ID = '01a24ecc-b555-77d1-9788-8df5a18ae4f9';
const FAR_FUTURE = 4102444800; // 2100-01-01, epoch seconds

const meta = (extra: Record<string, unknown> = {}) => ({
  timestamp: '2026-12-07T05:00:00.000Z',
  type: 'session_meta',
  payload: { id: ID, timestamp: '2026-12-07T05:00:00.000Z', cwd: '/home/me/app', source: 'cli', ...extra, base_instructions: { text: 'x' } },
});

const tokenCount = (rateLimits: unknown, timestamp = '2026-12-07T05:09:22.560Z') => ({
  timestamp,
  type: 'event_msg',
  payload: { type: 'token_count', info: null, rate_limits: rateLimits },
});

const weekly = (used: number, extra: Record<string, unknown> = {}) => ({
  limit_id: 'codex',
  primary: { used_percent: used, window_minutes: 10080, resets_at: FAR_FUTURE },
  secondary: null,
  credits: { has_credits: false, unlimited: false, balance: '0' },
  plan_type: 'plus',
  rate_limit_reached_type: null,
  ...extra,
});

function rollout(records: unknown[], id = ID, day = '2026/12/07'): string {
  const dir = join(root, 'sessions', ...day.split('/'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-12-07T08-39-28-${id}.jsonl`);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

describe('rolloutId', () => {
  it('reads the session id from a rollout file name', () => {
    expect(rolloutId(`/x/sessions/2026/12/07/rollout-2026-12-07T08-39-28-${ID}.jsonl`)).toBe(ID);
    expect(rolloutId('/x/sessions/notes.jsonl')).toBeUndefined();
  });
});

describe('codexQuotaHit', () => {
  it('finds a session codex refused because a window ran out', () => {
    const path = rollout([meta(), tokenCount(weekly(100, { rate_limit_reached_type: 'rate_limit_reached' }))]);
    expect(codexQuotaHit(path)).toEqual({
      rateLimitType: 'seven_day',
      resetsAt: FAR_FUTURE * 1000,
      at: Date.parse('2026-12-07T05:09:22.560Z'),
    });
  });

  it('counts a spent window with no credits left to carry on', () => {
    const path = rollout([meta(), tokenCount(weekly(100))]);
    expect(codexQuotaHit(path)?.rateLimitType).toBe('seven_day');
  });

  it('does not count a spent window while credits pay for the next reply', () => {
    const path = rollout([meta(), tokenCount(weekly(100, { credits: { has_credits: true, unlimited: false, balance: '2174' } }))]);
    expect(codexQuotaHit(path)).toBeNull();
  });

  it('names the 5-hour window when that one is spent', () => {
    const path = rollout([meta(), tokenCount({
      ...weekly(40),
      primary: { used_percent: 100, window_minutes: 300, resets_at: FAR_FUTURE },
      secondary: { used_percent: 40, window_minutes: 10080, resets_at: FAR_FUTURE + 1 },
    })]);
    expect(codexQuotaHit(path)?.rateLimitType).toBe('five_hour');
  });

  it('counts the usage-limit error codex records when it turns a turn away', () => {
    const path = rollout([
      meta(),
      tokenCount(weekly(97)),
      { timestamp: '2026-12-07T06:00:00.000Z', type: 'event_msg', payload: { type: 'error', message: 'You\'ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' } },
    ]);
    expect(codexQuotaHit(path)).toEqual({ rateLimitType: 'seven_day', resetsAt: FAR_FUTURE * 1000, at: Date.parse('2026-12-07T06:00:00.000Z') });
  });

  it('ignores a hit the session later got past', () => {
    const path = rollout([meta(), tokenCount(weekly(100)), tokenCount(weekly(3), '2026-12-08T05:00:00.000Z')]);
    expect(codexQuotaHit(path)).toBeNull();
  });

  it('finds nothing in a session with room', () => {
    expect(codexQuotaHit(rollout([meta(), tokenCount(weekly(4))]))).toBeNull();
    expect(codexQuotaHit(rollout([meta()]))).toBeNull();
  });
});

describe('which rollout', () => {
  const OTHER = '01a24ecc-0000-77d1-9788-8df5a18ae4f9';
  const CHILD = '01a24ecc-1111-77d1-9788-8df5a18ae4f9';

  it('finds a session by its id', () => {
    const path = rollout([meta()]);
    expect(findRollout(join(root, 'sessions'), ID)).toBe(path);
    expect(findRollout(join(root, 'sessions'), OTHER)).toBeNull();
  });

  it('takes the session written to most recently since launch, never a thread codex started inside one', () => {
    const old = rollout([meta()], OTHER, '2026/12/01');
    utimesSync(old, new Date(1_000_000), new Date(1_000_000));
    const mine = rollout([meta()]);
    utimesSync(mine, new Date(5_000_000), new Date(5_000_000));
    const child = rollout([meta({ parent_thread_id: ID, source: { subagent: { other: 'guardian' } } })], CHILD);
    utimesSync(child, new Date(6_000_000), new Date(6_000_000));

    expect(rolloutTouchedSince(join(root, 'sessions'), 2_000_000)).toBe(mine);
    expect(rolloutTouchedSince(join(root, 'sessions'), 7_000_000)).toBeNull();
  });
});

describe('followCodexSession', () => {
  it.runIf(process.platform === 'linux')('names the session whose rollout the running process holds open', async () => {
    const path = rollout([meta()]);
    // A stand-in for codex: a process holding the rollout open, as codex does while it runs.
    const child = spawn('sh', ['-c', 'exec 3>>"$1"; exec sleep 5', 'sh', path], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const follower = followCodexSession(child.pid!, 50);
      expect(follower.current()).toBe(ID);
      follower.stop();
    } finally {
      child.kill();
    }
  });

  it('names nothing for a process that holds no rollout', () => {
    const follower = followCodexSession(process.pid, 50);
    expect(follower.current()).toBeUndefined();
    follower.stop();
  });
});
