import { atom, read, update } from 'claude-code';
import type { AgentSpawnInput, EngineInterface, Register, SessionPromptCache, SessionRateLimit, ToolCallResult } from 'claude-code';

import type { Probe, Usage, View } from '../types';
import { cacheWritePrice } from './prices';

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
 * In a session aimux did not launch (`aimux mod on` loads the mod in every one) it asks
 * the aimux on the PATH, under the profile `aimux use` chose, else the source profile a
 * plain `claude` runs on; a move is then the person's to run, and the mod names it.
 * Where aimux does not answer, or the profile is not known, it stays out of the way.
 *
 * Near a limit, "Searches near a limit" in /config sends a search Claude would give an
 * Explore agent to the subscription with the most room: a `claude -p` there that only
 * reads files, its answer brought back by the mod's `spill` tool.
 */

const REFRESH_MS = 5 * 60_000;
/** Where the warning comes, and where a window counts as spent after a refused turn. */
const WARN_AT = 90;
const SPENT_AT = 95;
/** Where the band paints a window red and says when it resets; from here a cold cache
 *  makes a move worth offering. */
const NEAR = 80;
/** Below this in every window a subscription in the spend order has room (aimux's ORDER_ROOM). */
const ORDER_ROOM = 90;
const WINDOW_NAME: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' };

const pct = (p: number | null) => (p === null ? '–' : String(p));
const windowName = (w: SessionRateLimit) => WINDOW_NAME[w.kind] ?? w.kind;

/** A window's reset as epoch milliseconds, from the ISO time the engine reports. */
const parseTime = (iso: string | undefined) => (iso ? Date.parse(iso) : undefined);

/** The band's colors for a window's use, as `aimux status` paints them. */
const levelColor = (p: number) => (p >= NEAR ? 'red' : p >= 60 ? 'yellow' : 'green');

/** A subscription's fullest window, or undefined with no figures. */
function tightestOf(probe: Probe | undefined): number | undefined {
  const windows = [probe?.status?.fiveHourPct, probe?.status?.weeklyPct].filter((p): p is number => typeof p === 'number');

  return windows.length > 0 && probe?.cli === 'claude' ? Math.max(...windows) : undefined;
}

/** Whether a claude subscription has room enough to be moved to in the spend order. */
const hasRoom = (probe: Probe | undefined) => (tightestOf(probe) ?? 100) < ORDER_ROOM;

/**
 * Where a move goes: the first subscription in the spend order with room, then the
 * freest other claude subscription — its tightest window lowest, and lower than this
 * one's (`own`): moving is only worth it to somewhere with more room left.
 */
function freest(others: Record<string, Probe>, current: string, own: number): [string, Usage] | undefined {
  for (const name of spendOrder) {
    const probe = others[name];
    if (name !== current && probe?.status && hasRoom(probe) && tightestOf(probe)! < Math.min(own, 100)) return [name, probe.status];
  }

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
export type Cell = { name: string; isExpired: boolean; loginEndsAt?: number; setupToken?: boolean; noLogin?: boolean; windows: { label: string; pct: number; resetsAt?: number }[] };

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
    ...(probe?.noLogin && { noLogin: true }),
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
    if (c.isExpired && c.setupToken) return `${name}  setup-token turned away — replace it: aimux auth setup-token ${c.name}`;
    // No login stored at all: nothing for a run to renew.
    if (c.isExpired && c.noLogin) return `${name}  not logged in — sign in: aimux auth login ${c.name}`;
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
/** The order the person spends subscriptions in (`aimux profile order`), from aimux's reading. */
let spendOrder: string[] = [];
/** A move offered before anything ran out, drawn under the band until it no longer holds. */
let early: { to: string; text: string } | undefined;
/** Whether each subscription in the spend order had room at the last reading. */
const hadRoom = new Map<string, boolean>();
let cacheWatch: { cancel(): void } | undefined;
/** The tmux pane this session runs in (`aimux split`), and what its border last said. */
let pane: string | undefined;
/** A plain `claude`: its profile is the source one aimux names when it first answers. */
let onSource = false;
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
  return current ? { current, others, live: live ?? null, now: await $.clock.now(), service, offer: early?.text ?? null } : undefined;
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
    spendOrder = Array.isArray(reading.spendOrder) ? reading.spendOrder : [];
    if (onSource && !current && typeof reading.source === 'string') current = reading.source;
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
  await offerMoveBack($);
  await show($);
}

/** `410K`, `1.2M`. */
function tokenCount(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M` : `${Math.round(n / 1000)}K`;
}

/**
 * What a move costs the subscription it goes to: the whole conversation written into a
 * cache there. Nothing more than staying once this one's cache has gone cold, since
 * staying writes it again too.
 */
async function moveCost($: EngineInterface): Promise<string> {
  const cache: SessionPromptCache | undefined = (await $.session.usage()).promptCache;
  if (!cache) return '';
  if (!cache.isWarm) return 'The prompt cache is cold, so moving costs no more than staying.';
  if (!cache.recacheTokens) return '';

  const price = cacheWritePrice(await $.session.model(), cache.ttl);
  const dollars = price === undefined ? '' : ` (about $${((cache.recacheTokens * price) / 1e6).toFixed(2)} at list price)`;

  return `Moving re-reads ${tokenCount(cache.recacheTokens)} tokens there${dollars}.`;
}

/** How the person moves the conversation to `to`: where aimux run started the session,
 *  /exit is enough — aimux carries it over; anywhere else they run aimux after it. */
async function moveStep($: EngineInterface, to: string): Promise<string> {
  if (handoff) return `Run /exit to carry this conversation to ${to}.`;

  return `To carry this conversation to ${to}: /exit, then aimux run ${to} --resume ${await $.session.id()}`;
}

/** Offer a move before anything ran out: under the band, and run by the person's `/exit`,
 *  after which aimux asks once more — the /exit may just have been them leaving. */
async function offerEarly($: EngineInterface, to: string, why: string): Promise<string> {
  const cost = await moveCost($);
  const text = [why, cost, await moveStep($, to)].filter(Boolean).join(' ');
  early = { to, text };
  await show($);

  return text;
}

const usageOf = (name: string) => {
  const status = others[name]?.status;
  return `5h ${pct(status?.fiveHourPct ?? null)}%, 7d ${pct(status?.weeklyPct ?? null)}%`;
};

/**
 * A subscription that comes before this one in the spend order has room again (its
 * window reset): offer to move back to it, and say so outside the terminal too.
 */
async function offerMoveBack($: EngineInterface) {
  if (!current) return;

  const earlier = spendOrder.slice(0, Math.max(0, spendOrder.indexOf(current)));
  let back: string | undefined;
  for (const name of spendOrder) {
    const room = hasRoom(others[name]);
    if (earlier.includes(name) && room && hadRoom.get(name) === false) back ??= name;
    hadRoom.set(name, room);
  }
  if (!back || offered) return;

  const text = await offerEarly($, back, `${back} has room again (${usageOf(back)}) and comes before ${current} in your spend order.`);
  try {
    await $.ui.notify(text, { title: 'aimux' });
  } catch {
    // no channel for notifications here: the band still says it
  }
}

/** Where an early move goes: a subscription earlier in the spend order, or with none
 *  set, the freest. The one the order uses first is never moved off early. */
function earlyTarget(own: number): string | undefined {
  if (!current) return undefined;

  const at = spendOrder.indexOf(current);
  if (at !== -1) return spendOrder.slice(0, at).find((name) => hasRoom(others[name]));

  return freest(others, current, own)?.[0];
}

/** Wake when the prompt cache would expire, to see whether it did. */
async function watchCache($: EngineInterface, cache: SessionPromptCache) {
  cacheWatch?.cancel();
  cacheWatch = undefined;
  if (!cache.isWarm || cache.expiresAt === undefined) return;

  const left = cache.expiresAt - (await $.clock.now());
  cacheWatch = $.clock.after(Math.max(0, left) + 1000, () => void cacheWentCold($));
}

/** Near the limit with the cache gone cold: a move costs nothing more now, so offer one. */
async function cacheWentCold($: EngineInterface) {
  const { promptCache, rateLimits } = await $.session.usage();
  if (!current || promptCache?.isWarm || offered || early) return;

  const window = rateLimits.filter((w) => w.kind in WINDOW_NAME).sort((a, b) => b.percentUsed - a.percentUsed)[0];
  if (!window || window.percentUsed < NEAR || window.percentUsed >= 100) return;

  const to = earlyTarget(window.percentUsed);
  if (!to) return;

  await offerEarly($, to, `${current} is at ${Math.round(window.percentUsed)}% of its ${windowName(window)} window; ${to} has more room (${usageOf(to)}).`);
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
  if (!now) {
    return isFresh
      ? 'aimux does not know which subscription this session runs on. Start it with aimux run <profile>, or pick one in this shell with aimux use <profile>.'
      : 'aimux could not be reached, so there is nothing to show here.';
  }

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
  const cost = await moveCost($);
  const room = `(5h ${pct(usage.fiveHourPct)}%, 7d ${pct(usage.weeklyPct)}%)`;

  // Not started by aimux run: nothing carries the conversation over after /exit, so the
  // person is given the command that does.
  if (!handoff) {
    notice($, `${head} ${name} has room ${room}. ${await moveStep($, name)}${cost ? ` ${cost}` : ''}`, 30_000);
    return;
  }

  // Never over a draft: the person's own words stay, and they type /exit themselves.
  const box = await $.prompt.read();
  const filled = box.text.trim() === '' && (await $.prompt.fill({ text: '/exit' })).isFilled;
  const how = filled ? 'Press Enter' : 'Run /exit';

  notice($, `${head} ${how} to carry this conversation over to ${name} ${room}.${cost ? ` ${cost}` : ''}`, 30_000);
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

/** A model's size, smallest first, from an alias or an id; unknown for any other name. */
function sizeOf(model: string | undefined): number | undefined {
  const m = model?.toLowerCase() ?? '';
  const at = ['haiku', 'sonnet', 'opus', 'fable'].findIndex((family) => m.includes(family));
  return at === -1 ? undefined : at;
}

/** This session's 5-hour or weekly window that is used the most. */
async function fullestWindow($: EngineInterface): Promise<SessionRateLimit | undefined> {
  const { rateLimits } = await $.session.usage();
  const windows = rateLimits.filter((w) => w.kind in WINDOW_NAME);

  // No response has reported them yet: an agent the session's first response starts
  // comes before that. aimux's reading of this subscription says the same.
  if (windows.length === 0 && current) {
    if (fetchedAt === undefined) await fetchOthers($, 240);

    const status = others[current]?.status;
    const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
    if (typeof status?.fiveHourPct === 'number') windows.push({ kind: 'five_hour', percentUsed: status.fiveHourPct, resetsAt: iso(status.fiveHourResetsAt) });
    if (typeof status?.weeklyPct === 'number') windows.push({ kind: 'seven_day', percentUsed: status.weeklyPct, resetsAt: iso(status.weeklyResetsAt) });
  }

  return windows.sort((a, b) => b.percentUsed - a.percentUsed)[0];
}

/** A window as the notices already given name it: its kind and its reset to the minute,
 *  so aimux's reading and a response's own name the same window alike. */
function windowKey(w: SessionRateLimit): string {
  const at = parseTime(w.resetsAt);

  return `${w.kind}:${at !== undefined && !Number.isNaN(at) ? Math.round(at / 60_000) : w.resetsAt ?? ''}`;
}

/** The tool a search runs under another subscription through, as the model calls it. */
const SPILL_TOOL = 'mcp__aimux__spill';
/** What a spilled search may use: it reads files, nothing else. */
const SPILL_TOOLS = 'Read,Grep,Glob';

/**
 * Where a read-only search goes while this subscription is nearly spent: the one a move
 * would go to, if it has room enough. Undefined while this one has room, or none does.
 */
async function spillTarget($: EngineInterface): Promise<{ to: string; window: SessionRateLimit } | undefined> {
  if (!current || !aimux) return undefined;

  const window = await fullestWindow($);
  if (!window || window.percentUsed < WARN_AT) return undefined;

  // A search in a session's first seconds comes before the reading session.start put on
  // a timer: wait for it, or the search stays here only because nothing was read yet.
  if (fetchedAt === undefined) await fetchOthers($, 240);

  const next = freest(others, current, window.percentUsed);
  return next && hasRoom(others[next[0]]) ? { to: next[0], window } : undefined;
}

/**
 * An Explore agent about to start on a nearly spent subscription is refused, with word to
 * the model to hand the same task to the spill tool, which runs it under `to`. Only a
 * plain one from the main conversation: a workflow's, a teammate's or a background one
 * waits for an answer the tool cannot give it.
 */
async function spillSearch($: EngineInterface, e: AgentSpawnInput): Promise<string | undefined> {
  if (e.subagentType !== 'Explore' || e.workflow || e.isTeammate || e.background || e.parentAgentId) return undefined;

  const spill = await spillTarget($);
  if (!spill) return undefined;

  const head = `${current} is at ${Math.round(spill.window.percentUsed)}% of its ${windowName(spill.window)} window`;
  const key = `spill:${windowKey(spill.window)}`;
  if (!warned.has(key)) {
    warned.add(key);
    notice($, `${head}: searches run under ${spill.to} until it resets.`, 20_000, 'guard');
  }

  return `${head}, so this search runs under the ${spill.to} subscription instead: call ${SPILL_TOOL} with the same prompt. It reads files only and does not see this conversation, as this agent would not have.`;
}

/**
 * The spill tool's body: the search, run by aimux under the subscription with room as a
 * one-off `claude -p` that can only read files, on the model this session runs on (an
 * Explore agent's own). Its answer is the tool's result. The mod stays out of that run.
 * It asks for permissions as a plain session does, whatever mode the other profile's
 * settings choose: with nobody to ask, a read outside this project is refused. It keeps
 * no session, so none turns up in /resume.
 */
async function runSpill($: EngineInterface, prompt: unknown): Promise<ToolCallResult> {
  if (typeof prompt !== 'string' || !prompt.trim()) return { deny: 'Give the whole search task as prompt.' };

  const spill = await spillTarget($);
  if (!spill) return { deny: 'No other subscription is needed or has room now: use the Agent tool for this search.' };

  const argv = [...aimux!, 'run', spill.to, '-p', '--model', await $.session.model(), '--tools', SPILL_TOOLS, '--permission-mode', 'default', '--strict-mcp-config', '--no-session-persistence'];
  try {
    const { exitCode, stdout, stderr } = await $.process.run(argv, { stdin: prompt, timeoutMs: 600_000, env: { AIMUX_NO_MOD: '1' } });
    if (exitCode !== 0) return { deny: `The search under ${spill.to} failed (${stderr.trim().split('\n').pop() || `exit ${exitCode}`}): use the Agent tool for it.` };

    return { result: stdout, content: [{ type: 'text', text: stdout }] };
  } catch {
    return { deny: `The search under ${spill.to} did not finish in ten minutes: use the Agent tool for it.` };
  }
}

/**
 * A subagent or workflow agent about to start while this subscription is nearly spent:
 * a big workflow would take the rest of the window. Said once per window; with a smaller
 * model chosen in /config (`budgetModel`), agents that would run on a bigger one run on it.
 */
async function guardSpawn($: EngineInterface, model: string | undefined, budgetModel: string): Promise<string | undefined> {
  if (!current) return undefined;

  const window = await fullestWindow($);
  if (!window || window.percentUsed < WARN_AT) return undefined;

  const asked = sizeOf(model);
  const smaller = budgetModel !== 'off' && asked !== undefined && sizeOf(budgetModel)! < asked ? budgetModel : undefined;

  const key = `guard:${windowKey(window)}`;
  if (!warned.has(key)) {
    warned.add(key);
    const head = `${current} is at ${Math.round(window.percentUsed)}% of its ${windowName(window)} window`;
    notice($, smaller
      ? `${head}: new subagents run on ${smaller} until it resets.`
      : `${head}: subagents and workflows will use up the rest of it fast.${budgetModel === 'off' ? ' In /config, "Subagents near a limit" can run them on a smaller model.' : ''}`, 20_000, 'guard');
  }

  return smaller;
}

/** The person ran /exit after an offer: tell aimux, so it moves without asking again —
 *  for an early one, to where it named, with no limit hit to wait for. */
async function agreeToMove($: EngineInterface) {
  if (!handoff) return;

  if (offered) await $.fs.write(handoff, offered);
  else if (early) await $.fs.write(handoff, `${early.to}\nanytime`);
}

export const register: Register = (on, options) => {
  const budgetModel = typeof options.budgetModel === 'string' ? options.budgetModel : 'off';
  const spillSearches = options.spillSearches === true;

  on('session.start', async ($, e, next) => {
    // A run aimux starts for the mod itself (a spilled search), or one the person ran
    // with AIMUX_NO_MOD: no mod there, even where the settings load it.
    if (await $.env.get('AIMUX_NO_MOD')) return next(e);

    const launched = await $.env.get('AIMUX_RUN_PROFILE');
    const self = await $.env.get('AIMUX_SELF');
    handoff = await $.env.get('AIMUX_HANDOFF');

    if (launched && self) {
      current = launched;
      aimux = JSON.parse(self);
    } else {
      // Loaded by the settings (`aimux mod on`) into a session aimux did not start. A
      // config dir no profile names here is a subscription aimux cannot tell: stay out.
      current = await $.env.get('AIMUX_PROFILE');
      onSource = !current && !(await $.env.get('CLAUDE_CONFIG_DIR'));
      aimux = current || onSource ? ['aimux'] : undefined;
    }

    if (aimux) {
      await $.command.register({ name: 'aimux', description: 'How much of every subscription is used, and when each resets' });
      if (spillSearches) {
        await $.tool.register({
          name: 'spill',
          title: 'Search under another subscription',
          description: 'Runs a read-only search task, the one an Explore agent was refused because this subscription is nearly spent, under another subscription that has room, and returns its answer. It can read, grep and glob files; it cannot change anything, run commands or see this conversation, so the prompt must hold everything the task needs. Use it only when an Explore agent was refused with word to call it.',
          inputSchema: { type: 'object', properties: { prompt: { type: 'string', description: 'The whole search task, as the Explore agent would have been given it.' } }, required: ['prompt'] },
          isDeferred: false,
          isReadOnly: true,
          isConcurrencySafe: true,
        });
      }

      // In a pane of `aimux split`, and only there: aimux run names the subscription on its
      // border, and what the session is doing goes beside it.
      const managed = await $.env.get('AIMUX_SPLIT_PANE');
      pane = managed && managed === await $.env.get('TMUX_PANE') ? managed : undefined;
      paneState = undefined;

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

    // A response read the cache again: an early offer made while it was cold is past.
    if (e.promptCache?.isWarm) early = undefined;
    if (e.promptCache) await watchCache($, e.promptCache);

    await show($);
    $.clock.after(0, () => void refresh($));
    return next(e);
  });

  // A fork keeps its parent's model, and a resumed agent its own: only a new agent is
  // guarded. A search near a limit runs under another subscription, where that is on.
  on('agent.spawn', async ($, e, next) => {
    if (e.fork || e.resume) return next(e);

    const spilled = spillSearches ? await spillSearch($, e) : undefined;
    if (spilled) return { deny: spilled };

    const smaller = await guardSpawn($, e.model ?? e.parentModel, budgetModel);
    return next(smaller ? { ...e, model: smaller } : e);
  });

  on('tool.run', { tool: SPILL_TOOL }, async ($, e) => runSpill($, (e as { prompt?: unknown }).prompt));

  on('session.state', async ($, e, next) => {
    const state = e.status === 'waiting' && e.waitingFor === 'permission prompt' ? 'needs your OK' : STATE_WORDS[e.status] ?? '';
    if (pane && state !== paneState) {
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
      if (cell.isExpired) {
        const hasEnded = cell.loginEndsAt !== undefined && cell.loginEndsAt <= drawn.now;
        return [<Text color="yellow">{cell.noLogin ? 'not logged in' : hasEnded ? 'login ended' : 'login expired'}</Text>];
      }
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
      <Box flexDirection="column">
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
        {drawn.offer ? <Text color="yellow">{drawn.offer}</Text> : null}
      </Box>
    );
  });
};
