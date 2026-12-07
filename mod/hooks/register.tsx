import { atom, read, update } from 'claude-code';
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code';

import type { Probe, Usage, View } from '../types';

/**
 * aimux inside Claude Code: every subscription's 5-hour and weekly usage in a band
 * above the prompt, a warning before the one this session runs on is spent, and —
 * once it is — `/exit` in the prompt, so one Enter moves the conversation to the
 * freest one. `/aimux` prints the whole table with reset times.
 *
 * This session's own windows arrive with every response (`session.measure`). The
 * other subscriptions are asked of aimux (`aimux status --json`), at the start and
 * after a turn once the figures are five minutes old — an idle session asks nothing,
 * and aimux's on-disk cache lets every open session share one probe.
 *
 * Moving is aimux's job, after claude exits: it carries the conversation over when it
 * finds the hit in the transcript. The mod only tells it the person already agreed —
 * by running the `/exit` it offered — so aimux does not ask a second time.
 *
 * A band of its own rather than `$.ui.status`: the engine draws that line as one of
 * its pinned warnings, yellow with a ⚠, which reads as something being wrong.
 *
 * Inert in a session aimux did not launch: nothing names the profile or aimux.
 */

const REFRESH_MS = 5 * 60_000;
/** Where the warning comes, and where a window counts as spent after a refused turn. */
const WARN_AT = 90;
const SPENT_AT = 95;
/** Where the band paints a window red and says when it resets. */
const NEAR = 80;
const WINDOW_NAME: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' };

const pct = (p: number | null) => (p === null ? '–' : String(p));
const windowName = (w: SessionRateLimit) => WINDOW_NAME[w.kind] ?? w.kind;

/** A window's reset as epoch milliseconds, from the ISO time the engine reports. */
const parseTime = (iso: string | undefined) => (iso ? Date.parse(iso) : undefined);

/** The band's colors for a window's use, as `aimux status` paints them. */
const levelColor = (p: number) => (p >= NEAR ? 'red' : p >= 60 ? 'yellow' : 'green');

/**
 * The freest other claude subscription: its tightest window lowest, and lower than
 * this one's (`own`) — moving is only worth it to somewhere with more room left.
 */
function freest(others: Record<string, Probe>, current: string, own: number): [string, Usage] | undefined {
  let best: [string, Usage, number] | undefined;

  for (const [name, probe] of Object.entries(others)) {
    if (name === current || probe.cli !== 'claude' || !probe.status) continue;

    const windows = [probe.status.fiveHourPct, probe.status.weeklyPct].filter((p): p is number => p !== null);
    if (windows.length === 0) continue;

    const tightest = Math.max(...windows);
    if (tightest < Math.min(own, 100) && (!best || tightest < best[2])) best = [name, probe.status, tightest];
  }

  return best && [best[0], best[1]];
}

/** ` (resets in 2h 10m)`, or nothing when the reset time is unknown or past. Counted
 *  from `now` rather than printed as a clock time: the mod's sandbox has no time zone. */
export function resetsIn(resetsAt: number | undefined, now: number): string {
  const left = timeLeft(resetsAt, now);
  return left ? ` (resets in ${left})` : '';
}

/** `2d 3h`, `3h 10m` or `40m` until `at`; empty when it is unknown or past. */
function timeLeft(at: number | undefined, now: number): string {
  if (at === undefined || !Number.isFinite(at) || at <= now) return '';

  const minutes = Math.ceil((at - now) / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** How long before a login's end the table starts saying so. */
const LOGIN_NOTICE_MS = 7 * 24 * 60 * 60_000;

/** One subscription: its windows, each named as claude's own status line names them;
 *  one it does not have (codex's 5-hour one) is left out. */
export type Cell = { name: string; isExpired: boolean; loginEndsAt?: number; setupToken?: boolean; windows: { label: string; pct: number; resetsAt?: number }[] };

/**
 * The session's own subscription first, wherever it sits in the profile list, then
 * the rest. Its own login is never in doubt: the session running is proof enough, and
 * an older reading that said otherwise predates it.
 */
export function cells(view: View): Cell[] {
  // A model's own week (Fable's) only once it is used: an untouched one is noise. Never
  // in claude's own figures for the session, so the session's comes from aimux too.
  const cell = (name: string, usage: Usage | null | undefined, probe: Probe | undefined, isExpired: boolean): Cell => ({
    name,
    isExpired,
    loginEndsAt: probe?.loginEndsAt,
    ...(probe?.setupToken && { setupToken: true }),
    windows: [
      ...(usage?.fiveHourPct != null ? [{ label: '5h', pct: usage.fiveHourPct, resetsAt: usage.fiveHourResetsAt }] : []),
      ...(usage?.weeklyPct != null ? [{ label: '7d', pct: usage.weeklyPct, resetsAt: usage.weeklyResetsAt }] : []),
      ...(probe?.status?.scoped ?? []).filter((w) => w.pct > 0).map((w) => ({ label: w.name, pct: w.pct, resetsAt: w.resetsAt })),
    ],
  });

  const rest = Object.entries(view.others)
    .filter(([name]) => name !== view.current)
    .map(([name, probe]) => cell(name, probe.status, probe, probe.error === 'auth'));

  const own = view.others[view.current];
  return [cell(view.current, view.live ?? own?.status, own, false), ...rest];
}

/** What `/aimux` prints: every subscription on its own line, each window with its reset. */
export function table(view: View): string {
  const all = cells(view);
  const width = Math.max(...all.map((c) => c.name.length));

  const lines = all.map((c, i) => {
    const name = `${i === 0 ? '▸' : ' '} ${c.name.padEnd(width)}`;
    // Past its own end a login can't be renewed by a run, only by signing in again.
    const hasEnded = c.loginEndsAt !== undefined && c.loginEndsAt <= view.now;
    // A setup-token turned away is revoked or past its year: no run renews it.
    if (c.isExpired && c.setupToken) return `${name}  setup-token turned away — replace it: aimux profile update ${c.name} --token`;
    if (c.isExpired) return hasEnded ? `${name}  login ended — sign in again: aimux auth login ${c.name}` : `${name}  login expired — run: aimux run ${c.name}`;
    if (c.windows.length === 0) return `${name}  no figures right now`;

    const windows = c.windows.map((w) => `${w.label} ${w.pct}%${resetsIn(w.resetsAt, view.now)}`);
    if (c.loginEndsAt !== undefined && !hasEnded && c.loginEndsAt - view.now <= LOGIN_NOTICE_MS) {
      windows.push(`login ends in ${timeLeft(c.loginEndsAt, view.now)}`);
    }
    return `${name}  ${windows.join(' · ')}${i === 0 ? '  ← this session' : ''}`;
  });

  const trouble = view.service && view.service.indicator !== 'none' ? [`⚠ Anthropic: ${view.service.description} — status.claude.com`] : [];
  return ['How much of each subscription is used', ...trouble, ...lines].join('\n');
}

export function warning(current: string, window: SessionRateLimit, others: Record<string, Probe>, own: number, now: number): string {
  const head = `${current} has used ${Math.round(window.percentUsed)}% of its ${windowName(window)} window${resetsIn(parseTime(window.resetsAt), now)}.`;
  if (Object.keys(others).length === 0) return `${head} aimux could not read the other subscriptions.`;

  const next = freest(others, current, own);
  if (!next) return `${head} No other claude subscription has more room right now.`;

  const [name, usage] = next;
  return `${head} Freest now: ${name} (5h ${pct(usage.fiveHourPct)}%, 7d ${pct(usage.weeklyPct)}%). `
    + 'When this one runs out, aimux will offer to move this conversation there.';
}

// What the band draws: host state, so a write redraws it.
const view = atom({ plugin: 'aimux', key: 'view' } as const, null);

// The session's own figures. Module state: a hot reload starts it over, which only
// means one more probe.
// ponytail: an `aimux split` of N panes starts N sessions at once, each probing every
// subscription before the shared reading exists — N×M one-token requests, once. A lock
// around the probe would make it one round; not worth it yet.
let current: string | undefined;
let aimux: string[] | undefined;
let handoff: string | undefined;
let others: Record<string, Probe> = {};
let service: View['service'];
let live: Usage | undefined;
let fetchedAt: number | undefined;
let reading: Promise<boolean> | undefined;
let offered: string | undefined;
const warned = new Set<string>();
/** The tmux pane this session runs in (`aimux split`), and what its border last said. */
let pane: string | undefined;
let paneState: string | undefined;

/** What a session's state reads as on its pane's border. */
const STATE_WORDS: Record<string, string> = { busy: 'working', waiting: 'your turn', idle: 'your turn' };

/** Set one of this pane's labels; a tmux that is gone changes nothing. */
async function label($: EngineInterface, option: string, value: string) {
  if (!pane) return;

  try {
    await $.process.run(['tmux', 'set-option', '-p', '-t', pane, option, value], { timeoutMs: 5_000 });
  } catch {
    // tmux gone: nothing to label
  }
}

async function snapshot($: EngineInterface): Promise<View | undefined> {
  return current ? { current, others, live: live ?? null, now: await $.clock.now(), service } : undefined;
}

async function show($: EngineInterface) {
  const next = await snapshot($);
  if (next) await update($, view, () => next);
}

/** One question to aimux; whether it answered. */
async function readOthers($: EngineInterface, command: string[]): Promise<boolean> {
  try {
    const { exitCode, stdout } = await $.process.run(command, { timeoutMs: 60_000 });
    if (exitCode !== 0) return false;

    const reading = JSON.parse(stdout);
    others = reading.profiles;
    service = reading.service ?? null;
    return true;
  } catch {
    // aimux unreachable this time: keep the figures we have
    return false;
  } finally {
    // A failed attempt waits its turn too: this runs after every response, and a
    // broken aimux must not be started again each time.
    fetchedAt = await $.clock.now();
  }
}

/**
 * Ask aimux for every subscription's figures, no older than `maxAgeSeconds`; whether
 * it answered. One question at a time: a second caller waits for the one under way.
 */
function fetchOthers($: EngineInterface, maxAgeSeconds: number): Promise<boolean> {
  if (!aimux) return Promise.resolve(false);

  reading ??= readOthers($, [...aimux, 'status', '--json', '--max-age', String(maxAgeSeconds)])
    .finally(() => { reading = undefined; });

  return reading;
}

async function refresh($: EngineInterface) {
  const now = await $.clock.now();
  if (fetchedAt !== undefined && now - fetchedAt < REFRESH_MS) return;

  await fetchOthers($, 240);
  await warnScoped($);
  await show($);
}

/** Once per window: this subscription's own week of one model (Fable's) near its end.
 *  claude's responses don't carry that limit, so it comes from aimux's reading. */
async function warnScoped($: EngineInterface) {
  if (!current) return;

  const now = await $.clock.now();
  for (const w of others[current]?.status?.scoped ?? []) {
    const at = `scoped:${w.name}:${w.resetsAt ?? ''}`;
    if (w.pct < WARN_AT || warned.has(at)) continue;

    warned.add(at);
    notice($, `${current} has used ${w.pct}% of its weekly ${w.name} limit${resetsIn(w.resetsAt, now)}. Other models are not counted against it.`, 15_000, `limits-${w.name}`);
  }
}

/** `/aimux`: the whole table, read fresh — or saying so when it could not be. */
async function report($: EngineInterface): Promise<string> {
  // A background reading under way may be an older one than asked for here: let it
  // land, then ask again.
  await reading;
  const isFresh = await fetchOthers($, 30);
  await warnScoped($);
  await show($);

  const now = await snapshot($);
  if (!now) return 'aimux did not start this session, so it has nothing to show here.';

  return isFresh ? table(now) : `${table(now)}\n(aimux could not be reached just now — these are the last figures it gave)`;
}

/** A line on the bar by the prompt under `key`: the next notice with that key replaces it
 *  where it stands instead of stacking up (Claude Code 2.1.333). */
function notice($: EngineInterface, text: string, timeoutMs: number, key = 'limits') {
  $.ui.toast(text, { timeoutMs, place: 'bar', key });
}

/** The window is spent: name where to go, and put `/exit` where one Enter runs it. */
async function offerMove($: EngineInterface, window: SessionRateLimit, now: number) {
  if (!current) return;

  const head = `${current} is out of its ${windowName(window)} window${resetsIn(parseTime(window.resetsAt), now)}.`;
  const next = freest(others, current, 100);
  if (!next) {
    notice($, `${head} No other claude subscription has room right now.`, 30_000);
    return;
  }

  const [name, usage] = next;
  offered = name;

  // Never over a draft: the person's own words stay, and they type /exit themselves.
  const box = await $.prompt.read();
  const filled = box.text.trim() === '' && (await $.prompt.fill({ text: '/exit' })).isFilled;
  const how = filled ? 'Press Enter' : 'Run /exit';

  notice($, `${head} ${how} to carry this conversation over to ${name} (5h ${pct(usage.fiveHourPct)}%, 7d ${pct(usage.weeklyPct)}%).`, 30_000);
}

/**
 * A spent window, by whichever sign came first — its use reaching 100%, or a turn the
 * API refused over the limit. One offer per window, and not before aimux has answered
 * once: the offer is about where to go next.
 */
async function spent($: EngineInterface, window: SessionRateLimit, now: number) {
  const key = `${window.kind}:${window.resetsAt ?? ''}:out`;
  if (fetchedAt === undefined || warned.has(key)) return;

  warned.add(key);
  await offerMove($, window, now);
}

/** A turn the API refused over a rate limit: spent, if a window is in fact nearly full. */
async function refusedOverLimit($: EngineInterface) {
  const { rateLimits } = await $.session.usage();
  const tightest = rateLimits
    .filter((w) => w.kind in WINDOW_NAME)
    .sort((a, b) => b.percentUsed - a.percentUsed)[0];

  // A refusal with room left in every window is the API being busy, not a spent
  // subscription: nothing to move for.
  if (tightest && tightest.percentUsed >= SPENT_AT) await spent($, tightest, await $.clock.now());
}

/** The person ran /exit after the offer: tell aimux, so it moves without asking again. */
async function agreeToMove($: EngineInterface) {
  if (offered && handoff) await $.fs.write(handoff, offered);
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    current = await $.env.get('AIMUX_RUN_PROFILE');
    const self = await $.env.get('AIMUX_SELF');
    aimux = current && self ? JSON.parse(self) : undefined;
    handoff = await $.env.get('AIMUX_HANDOFF');

    if (aimux) {
      await $.command.register({ name: 'aimux', description: 'How much of every subscription is used, and when each resets' });

      // In a pane of `aimux split`: the border names the subscription, a moved session's new one too.
      pane = await $.env.get('TMUX_PANE');
      if (current) await label($, '@aimux_profile', current);

      // On a timer, not awaited: the first prompt must not wait on a network probe.
      $.clock.after(0, () => void refresh($));
    }

    return next(e);
  });

  on('session.measure', async ($, e, next) => {
    if (!current) return next(e);

    const now = await $.clock.now();
    const five = e.rateLimits.find((w) => w.kind === 'five_hour');
    const week = e.rateLimits.find((w) => w.kind === 'seven_day');
    if (five || week) {
      live = {
        fiveHourPct: five ? Math.round(five.percentUsed) : null,
        weeklyPct: week ? Math.round(week.percentUsed) : null,
        fiveHourResetsAt: parseTime(five?.resetsAt),
        weeklyResetsAt: parseTime(week?.resetsAt),
      };
    }

    const own = Math.max(...[five, week].map((w) => w?.percentUsed ?? 0));
    for (const window of [five, week]) {
      if (!window) continue;

      // One notice per window and stage: a new reset time is a new window, and one
      // that eased back under the line may warn again.
      const at = `${window.kind}:${window.resetsAt ?? ''}`;
      if (window.percentUsed < WARN_AT) {
        warned.delete(`${at}:near`);
        warned.delete(`${at}:out`);
        continue;
      }

      if (window.percentUsed >= 100) {
        await spent($, window, now);
        continue;
      }

      // Not before aimux has answered once: the notice names where to go next.
      if (fetchedAt === undefined || warned.has(`${at}:near`)) continue;

      warned.add(`${at}:near`);
      notice($, warning(current, window, others, own, now), 15_000);
    }

    await show($);
    $.clock.after(0, () => void refresh($));
    return next(e);
  });

  on('session.state', async ($, e, next) => {
    const state = e.status === 'waiting' && e.waitingFor === 'permission prompt' ? 'needs your OK' : STATE_WORDS[e.status];
    if (pane && state && state !== paneState) {
      paneState = state;
      await label($, '@aimux_state', state);
    }

    return next(e);
  });

  on('classic.StopFailure', async ($, e, next) => {
    if (current && e.error === 'rate_limit') await refusedOverLimit($);
    return next(e);
  });

  on('command.run', { command: 'exit' }, async ($, e, next) => {
    await agreeToMove($);
    return next(e);
  });

  on('command.run', { command: 'aimux' }, async ($) => ({ text: await report($) }));

  // `aimux  ▸ dt (this session) 5h:27% 7d:43%  │  main 5h:13% 7d:12% · cx 7d:36%`
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const drawn = await read($, view);
    if (drawn === null || e.props.hasSurvey) return next(e);

    const { Box, Text } = $.ui.resolve(e);
    const [own, ...rest] = cells(drawn);
    if (!own) return next(e);

    const usage = (cell: Cell) => {
      if (cell.isExpired) return [<Text color="yellow">login expired</Text>];
      if (cell.windows.length === 0) return [<Text dimColor>–</Text>];

      // A window close to its limit also says when it frees up.
      return cell.windows.flatMap((w, i) => [
        <Text dimColor>{`${i > 0 ? ' ' : ''}${w.label}:`}</Text>,
        <Text color={levelColor(w.pct)}>{`${w.pct}%`}</Text>,
        <Text dimColor>{w.pct >= NEAR ? resetsIn(w.resetsAt, drawn.now) : ''}</Text>,
      ]);
    };

    // One Text of colored spans, not a row of boxes: a row squeezes each box on a
    // narrow terminal and wraps them one by one; a single text wraps as a line does.
    return (
      <Box>
        <Text>
          <Text dimColor>aimux  </Text>
          <Text bold>{`▸ ${own.name} `}</Text>
          <Text dimColor>(this session) </Text>
          {usage(own)}
          {rest.length > 0 ? <Text dimColor>{'  │  '}</Text> : null}
          {rest.flatMap((cell, i) => [
            <Text dimColor>{`${i > 0 ? ' · ' : ''}`}</Text>,
            <Text>{`${cell.name} `}</Text>,
            ...usage(cell),
          ])}
          {drawn.service && drawn.service.indicator !== 'none' ? <Text color="yellow">{`  │  Anthropic: ${drawn.service.description}`}</Text> : null}
        </Text>
      </Box>
    );
  });
};
