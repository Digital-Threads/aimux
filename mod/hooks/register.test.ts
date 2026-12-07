import { describe, expect, mock, test } from 'claude-code/testing';
import type { Engine } from 'claude-code/testing';
import type { On, SessionRateLimit } from 'claude-code';
import { cells, table } from './register';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const LIMITS = {
  fetchedAt: 0,
  profiles: {
    dt: { cli: 'claude', status: { fiveHourPct: 48, weeklyPct: 12 } },
    main: { cli: 'claude', status: { fiveHourPct: 13, weeklyPct: 17 } },
    busy: { cli: 'claude', status: { fiveHourPct: 5, weeklyPct: 100, weeklyResetsAt: 2 * DAY + 3 * HOUR } },
    cx: { cli: 'codex', status: { fiveHourPct: null, weeklyPct: 25 } },
    old: { cli: 'claude', status: null, error: 'auth' },
  },
};

const ran = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false });

/** The engine's own answers beneath the plugins, for the events a test raises. */
function engineBeneath(on: On) {
  on('session.start', (_$, e) => ({ cwd: e.cwd }));
  on('session.measure', (_$, e) => ({ changed: e.changed }));
  on('command.run', () => ({ text: '' }));
  on('command.register', (_$, e) => ({ value: { command: e.name } }));
  on('classic.StopFailure', () => ({}));
  on('session.state', (_$, e) => ({ status: e.status }));
}

/**
 * A session aimux launched as `dt`, with aimux answering `status --json` (or failing)
 * and the prompt box holding `draft`.
 */
function launchedByAimux(on: On, answer = ran(JSON.stringify(LIMITS)), draft = '', windows: SessionRateLimit[] = [], env: Record<string, string> = {}) {
  engineBeneath(on);
  const seen = {
    toasts: [] as string[],
    toastKeys: [] as (string | undefined)[],
    runs: [] as (readonly string[])[],
    /** What each run was started with beside its argv: its stdin and environment. */
    inits: [] as ({ stdin?: string; env?: Record<string, string> } | undefined)[],
    filled: [] as string[],
    written: [] as [string, string][],
    notified: [] as string[],
    /** What aimux answers next; a test changes it to change the reading. */
    answer,
    /** What `$.session.usage()` answers beyond the context: a test changes it as the session goes. */
    usage: { rateLimits: windows } as { rateLimits: SessionRateLimit[]; promptCache?: unknown },
    model: 'claude-opus-5-5',
  };

  mock.env(on, { AIMUX_RUN_PROFILE: 'dt', AIMUX_SELF: '["node","/aimux/dist/cli.js"]', AIMUX_HANDOFF: '/aimux/handoff/1', ...env });
  on('process.run', (_$, e) => {
    seen.runs.push(e.argv);
    seen.inits.push(e.init);
    return { value: seen.answer };
  });
  on('ui.notify', (_$, e) => {
    seen.notified.push(e.text);
    return { value: { isSent: true, channel: 'terminal' } } as never;
  });
  on('session.model', () => ({ value: seen.model }));
  on('ui.toast', (_$, e) => {
    seen.toasts.push(e.text);
    seen.toastKeys.push(e.place === 'bar' ? e.key : undefined);
    return { value: undefined };
  });
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }));
  on('prompt.fill', (_$, e) => {
    seen.filled.push(e.text);
    return { isFilled: true, text: e.text, cursor: e.text.length };
  });
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, ...seen.usage } as never }));
  on('fs.write', (_$, e) => {
    seen.written.push([e.path, e.text]);
    return { value: undefined };
  });

  return seen;
}

/** The band above the prompt as the terminal draws it, and its text read straight through. */
async function band($: Engine) {
  const props = { hasSurvey: false, isWorking: false } as never;
  const ui = await $.ui.mount({ plugin: 'aimux', surface: 'terminal', component: 'AbovePrompt', props });
  const textOf = (node: unknown): string => {
    if (typeof node === 'string') return node;
    const children = (node as { children?: unknown[] } | null)?.children ?? [];
    return children.map(textOf).join('');
  };

  return { ui, text: textOf(await ui.drawn()) };
}

const START = { cwd: '/work', surface: 'terminal', isInteractive: true } as const;
const EXIT = { command: 'exit', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 200 } } as const;
const measure = (rateLimits: SessionRateLimit[], promptCache?: unknown) => ({
  context: { window: 1_000_000 },
  rateLimits,
  ...(promptCache ? { promptCache } : {}),
  changed: ['rateLimits' as const],
}) as never;

describe('aimux mod', () => {
  test('says in the band which subscription has no login, whose login ended and whose lapsed', async ($, on) => {
    const clock = mock.clock(on, { now: HOUR });
    launchedByAimux(on, ran(JSON.stringify({ fetchedAt: 0, profiles: {
      dt: LIMITS.profiles.dt,
      fresh: { cli: 'claude', status: null, error: 'auth', noLogin: true },
      gone: { cli: 'claude', status: null, error: 'auth', loginEndsAt: 0 },
      old: { cli: 'claude', status: null, error: 'auth' },
    } })));
    await $.session.start(START);
    await clock.settle();

    const { text } = await band($);
    expect(text).toContain('fresh not logged in · gone login ended · old login expired');
  });

  test('shows every subscription, this one marked, without holding up the first prompt', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);

    await $.session.start(START);
    expect(seen.runs).toEqual([]);

    await clock.settle();
    expect(seen.runs).toEqual([['node', '/aimux/dist/cli.js', 'status', '--json', '--max-age', '240']]);
    const { ui, text } = await band($);
    expect(text).toBe(
      'aimux  ▸ dt (this session) 5h:48% 7d:12%  │  main 5h:13% 7d:17% · busy 5h:5% 7d:100% (resets in 2d 3h) · cx 7d:25% · old login expired',
    );

    // Its own colors, not a warning's: a spent window red, a roomy one green.
    expect((await ui.find({ type: 'Text', text: /^100%$/ }))?.props).toMatchObject({ color: 'red' });
    expect((await ui.find({ type: 'Text', text: /^48%$/ }))?.props).toMatchObject({ color: 'green' });
  });

  test('takes this session\'s own figures from its responses', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 61.4 }, { kind: 'seven_day', percentUsed: 14 }]));
    expect((await band($)).text).toContain('▸ dt (this session) 5h:61% 7d:14%  │  main 5h:13% 7d:17%');
  });

  test('asks aimux again only once the figures are five minutes old', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([]));
    await clock.settle();
    expect(seen.runs).toHaveLength(1);

    await clock.advance(5 * 60_000);
    await $.session.measure(measure([]));
    await clock.settle();
    expect(seen.runs).toHaveLength(2);
  });

  test('warns once per window before it runs out, with its reset and the freest other subscription', async ($, on) => {
    const clock = mock.clock(on, { now: Date.parse('2026-10-04T15:50:00Z') });
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    const nearlySpent = { kind: 'five_hour', percentUsed: 92, resetsAt: '2026-10-04T18:00:00Z' };
    await $.session.measure(measure([nearlySpent]));
    await $.session.measure(measure([{ ...nearlySpent, percentUsed: 95 }]));

    // `busy` has the emptiest 5-hour window but a spent week; codex cannot take a claude session.
    expect(seen.toasts).toEqual([
      'dt has used 92% of its 5-hour window (resets in 2h 10m). Freest now: main (5h 13%, 7d 17%). '
        + 'When this one runs out, aimux will offer to move this conversation there.',
    ]);
    // One line on the bar by the prompt, under one key: the next notice replaces it.
    expect(seen.toastKeys).toEqual(['limits']);
  });

  test('names no subscription that has less room than this one', async ($, on) => {
    // main's 5-hour window is empty but its week is nearly gone: dt would outlast it.
    const clock = mock.clock(on);
    const tight = { fetchedAt: 0, profiles: { main: { cli: 'claude', status: { fiveHourPct: 5, weeklyPct: 99 } } } };
    const seen = launchedByAimux(on, ran(JSON.stringify(tight)));
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 91, resetsAt: 'r1' }, { kind: 'seven_day', percentUsed: 10 }]));
    expect(seen.toasts).toEqual(['dt has used 91% of its 5-hour window. No other claude subscription has more room right now.']);
  });

  test('waits for aimux before warning, and says so when aimux could not answer', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, ran('', 1));
    await $.session.start(START);

    // The first reply can land before the first reading: no notice yet, none lost.
    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 92, resetsAt: 'r1' }]));
    expect(seen.toasts).toEqual([]);

    await clock.settle();
    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 93, resetsAt: 'r1' }]));
    expect(seen.toasts).toEqual(['dt has used 93% of its 5-hour window. aimux could not read the other subscriptions.']);
  });

  test('does not start a failing aimux after every response', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, ran('', 1));
    await $.session.start(START);
    await clock.settle();

    for (let i = 0; i < 3; i++) {
      await $.session.measure(measure([]));
      await clock.settle();
    }
    expect(seen.runs).toHaveLength(1);
  });

  test('warns again about a window with no reset time once it eased back', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    for (const percentUsed of [92, 80, 93]) await $.session.measure(measure([{ kind: 'seven_day', percentUsed }]));
    expect(seen.toasts).toHaveLength(2);
  });

  test('once spent, puts /exit in the prompt, and running it tells aimux to move without asking', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 92, resetsAt: 'r1' }]));
    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 100, resetsAt: 'r1' }]));
    expect(seen.filled).toEqual(['/exit']);
    expect(seen.toasts.at(-1)).toBe('dt is out of its 5-hour window. Press Enter to carry this conversation over to main (5h 13%, 7d 17%).');
    expect(seen.written).toEqual([]);

    await $.command.run(EXIT);
    expect(seen.written).toEqual([['/aimux/handoff/1', 'main']]);
  });

  test('the offer says what moving re-reads there, and about what that costs', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    seen.usage.promptCache = { isWarm: true, ttl: '1h', recacheTokens: 410_000 };
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 100, resetsAt: 'r1' }]));
    expect(seen.toasts.at(-1)).toBe('dt is out of its 5-hour window. Press Enter to carry this conversation over to main (5h 13%, 7d 17%).'
      + ' Moving re-reads 410K tokens there (about $3.28 at list price).');
  });

  test('the offer follows the spend order: the first subscription in it with room', async ($, on) => {
    const clock = mock.clock(on);
    const ordered = { ...LIMITS, spendOrder: ['dt', 'spare', 'main'], profiles: { ...LIMITS.profiles, spare: { cli: 'claude', status: { fiveHourPct: 40, weeklyPct: 50 } } } };
    const seen = launchedByAimux(on, ran(JSON.stringify(ordered)));
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 100, resetsAt: 'r1' }]));
    expect(seen.toasts.at(-1)).toContain('carry this conversation over to spare (5h 40%, 7d 50%)');
  });

  test('near the limit with the cache gone cold, offers a move that costs nothing more, and /exit moves with no limit hit', async ($, on) => {
    const now = Date.parse('2026-12-07T10:00:00Z');
    const clock = mock.clock(on, { now });
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    const window = { kind: 'five_hour', percentUsed: 86, resetsAt: 'r1' };
    seen.usage = { rateLimits: [window], promptCache: { isWarm: true, ttl: '5m', expiresAt: now + 60_000 } };
    await $.session.measure(measure([window], seen.usage.promptCache));
    expect((await band($)).text).not.toContain('/exit');

    seen.usage = { rateLimits: [window], promptCache: { isWarm: false, ttl: '5m' } };
    await clock.advance(61_000);
    expect((await band($)).text).toContain('dt is at 86% of its 5-hour window; main has more room (5h 13%, 7d 17%).'
      + ' The prompt cache is cold, so moving costs no more than staying. Run /exit to carry this conversation to main.');
    // Only a suggestion: the prompt stays the person's.
    expect(seen.filled).toEqual([]);

    await $.command.run(EXIT);
    expect(seen.written).toEqual([['/aimux/handoff/1', 'main\nanytime']]);
  });

  test('a cold cache offers no move off the subscription the spend order uses first', async ($, on) => {
    const now = Date.parse('2026-12-07T10:00:00Z');
    const clock = mock.clock(on, { now });
    const seen = launchedByAimux(on, ran(JSON.stringify({ ...LIMITS, spendOrder: ['dt', 'main'] })));
    await $.session.start(START);
    await clock.settle();

    const window = { kind: 'five_hour', percentUsed: 86, resetsAt: 'r1' };
    await $.session.measure(measure([window], { isWarm: true, ttl: '5m', expiresAt: now + 60_000 }));
    seen.usage = { rateLimits: [window], promptCache: { isWarm: false, ttl: '5m' } };
    await clock.advance(61_000);

    expect((await band($)).text).not.toContain('/exit');
  });

  test('offers to move back, with a notification, once a subscription earlier in the spend order has room again', async ($, on) => {
    const clock = mock.clock(on);
    const reading = (mainFive: number, mainWeek: number) => ran(JSON.stringify({
      ...LIMITS,
      spendOrder: ['main', 'dt'],
      profiles: { ...LIMITS.profiles, main: { cli: 'claude', status: { fiveHourPct: mainFive, weeklyPct: mainWeek } } },
    }));
    const seen = launchedByAimux(on, reading(100, 40));
    seen.usage.promptCache = { isWarm: true, ttl: '1h', recacheTokens: 1_200_000 };
    await $.session.start(START);
    await clock.settle();
    expect(seen.notified).toEqual([]);

    seen.answer = reading(3, 41);
    await clock.advance(5 * 60_000);
    await $.session.measure(measure([]));
    await clock.settle();

    const offer = 'main has room again (5h 3%, 7d 41%) and comes before dt in your spend order.'
      + ' Moving re-reads 1.2M tokens there (about $9.60 at list price). Run /exit to carry this conversation to main.';
    expect((await band($)).text).toContain(offer);
    expect(seen.notified).toEqual([offer]);

    await $.command.run(EXIT);
    expect(seen.written).toEqual([['/aimux/handoff/1', 'main\nanytime']]);
  });

  test('in an aimux split pane, labels what the session is doing: working, your turn, needs your OK', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, undefined, '', [], { TMUX_PANE: '%3', AIMUX_SPLIT_PANE: '%3' });
    await $.session.start(START);
    await clock.settle();

    await $.session.state({ status: 'busy' });
    await $.session.state({ status: 'busy' });
    await $.session.state({ status: 'waiting' });
    await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' });
    await $.session.state({ status: 'idle' });

    expect(seen.runs.filter((argv) => argv[0] === 'tmux')).toEqual([
      ['tmux', 'set-option', '-p', '-t', '%3', '@aimux_state', 'working'],
      ['tmux', 'set-option', '-p', '-t', '%3', '@aimux_state', 'your turn'],
      ['tmux', 'set-option', '-p', '-t', '%3', '@aimux_state', 'needs your OK'],
      ['tmux', 'set-option', '-p', '-t', '%3', '@aimux_state', 'your turn'],
    ]);
  });

  test('leaves ordinary tmux panes alone', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, undefined, '', [], { TMUX_PANE: '%9' });
    await $.session.start(START);
    await clock.settle();
    await $.session.state({ status: 'busy' });

    expect(seen.runs.filter((argv) => argv[0] === 'tmux')).toEqual([]);
  });

  test('leaves a draft alone when the window runs out', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, undefined, 'half-written thought');
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 100, resetsAt: 'r1' }]));
    expect(seen.filled).toEqual([]);
    expect(seen.toasts.at(-1)).toContain('Run /exit to carry this conversation over to main');
  });

  test('an ordinary /exit moves nothing', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    await $.command.run(EXIT);
    expect(seen.written).toEqual([]);
  });

  test('never says the session it runs in needs a login', () => {
    // `old` read as expired before this session logged in; the session is the proof.
    const others = LIMITS.profiles;
    expect(cells({ current: 'old', others, live: null, now: 0 })[0]).toEqual({ name: 'old', isExpired: false, windows: [] });
    expect(cells({ current: 'old', others, live: { fiveHourPct: 3, weeklyPct: 1 }, now: 0 })[0]?.windows).toMatchObject([
      { label: '5h', pct: 3 },
      { label: '7d', pct: 1 },
    ]);
    expect(cells({ current: 'dt', others, live: null, now: 0 }).find((c) => c.name === 'old')?.isExpired).toBe(true);
  });

  test('says when a window near its limit resets, this session\'s included', async ($, on) => {
    const clock = mock.clock(on, { now: Date.parse('2026-10-04T15:50:00Z') });
    launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 84, resetsAt: '2026-10-04T16:30:00Z' }, { kind: 'seven_day', percentUsed: 14 }]));
    expect((await band($)).text).toContain('▸ dt (this session) 5h:84% (resets in 40m) 7d:14%  │');
  });

  test('a turn refused over the limit offers the move too, without waiting for 100%', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, undefined, '', [{ kind: 'five_hour', percentUsed: 97, resetsAt: 'r1' }, { kind: 'seven_day', percentUsed: 30 }]);
    await $.session.start(START);
    await clock.settle();

    await $.classic.StopFailure({ error: 'rate_limit' });
    expect(seen.filled).toEqual(['/exit']);
    expect(seen.toasts.at(-1)).toContain('dt is out of its 5-hour window. Press Enter to carry this conversation over to main');

    await $.command.run(EXIT);
    expect(seen.written).toEqual([['/aimux/handoff/1', 'main']]);
  });

  test('a busy API is not a spent subscription', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on, undefined, '', [{ kind: 'five_hour', percentUsed: 40 }]);
    await $.session.start(START);
    await clock.settle();

    await $.classic.StopFailure({ error: 'rate_limit' });
    await $.classic.StopFailure({ error: 'overloaded' });
    expect(seen.filled).toEqual([]);
    expect(seen.toasts).toEqual([]);
  });

  test('/aimux prints every subscription with its reset times, read fresh', async ($, on) => {
    const clock = mock.clock(on);
    const seen = launchedByAimux(on);
    await $.session.start(START);
    await clock.settle();

    const answer = await $.command.run({ ...EXIT, command: 'aimux' });
    expect(seen.runs.at(-1)).toEqual(['node', '/aimux/dist/cli.js', 'status', '--json', '--max-age', '30']);
    expect(answer.text).toBe([
      'How much of each subscription is used',
      '▸ dt    5h 48% · 7d 12%  ← this session',
      '  main  5h 13% · 7d 17%',
      '  busy  5h 5% · 7d 100% (resets in 2d 3h)',
      '  cx    7d 25%',
      '  old   login expired — run: aimux run old',
    ].join('\n'));
  });

  test('/aimux says so when it could not read fresh figures', async ($, on) => {
    const clock = mock.clock(on);
    launchedByAimux(on, ran('', 1));
    await $.session.start(START);
    await clock.settle();

    const answer = await $.command.run({ ...EXIT, command: 'aimux' });
    expect(answer.text).toContain('▸ dt');
    expect(answer.text).toContain('aimux could not be reached just now');
  });

  test('the table is the same whoever reads it', () => {
    const view = { current: 'main', others: { main: LIMITS.profiles.main, down: { cli: 'claude', status: null } }, live: null, now: 0 };
    expect(table(view)).toBe([
      'How much of each subscription is used',
      '▸ main  5h 13% · 7d 17%  ← this session',
      '  down  no figures right now',
    ].join('\n'));
  });

  test("names a model's own weekly limit once it is used, the session's own taken from aimux", () => {
    const others = {
      main: { cli: 'claude', status: { fiveHourPct: 13, weeklyPct: 17, scoped: [{ name: 'Fable', pct: 50 }] } },
      fab: { cli: 'claude', status: { fiveHourPct: 5, weeklyPct: 20, scoped: [{ name: 'Fable', pct: 91, resetsAt: 2 * DAY }] } },
      idle: { cli: 'claude', status: { fiveHourPct: 1, weeklyPct: 2, scoped: [{ name: 'Fable', pct: 0 }] } },
    };

    expect(table({ current: 'main', others, live: { fiveHourPct: 14, weeklyPct: 17 }, now: 0 })).toBe([
      'How much of each subscription is used',
      '▸ main  5h 14% · 7d 17% · Fable 50%  ← this session',
      '  fab   5h 5% · 7d 20% · Fable 91% (resets in 2d 0h)',
      '  idle  5h 1% · 7d 2%',
    ].join('\n'));
  });

  test('tells a login past its end from a lapsed one, and says when one ends within a week', () => {
    const others = {
      main: { cli: 'claude', status: { fiveHourPct: 13, weeklyPct: 17 }, loginEndsAt: 3 * DAY },
      gone: { cli: 'claude', status: null, error: 'auth', loginEndsAt: 0 },
      far: { cli: 'claude', status: { fiveHourPct: 1, weeklyPct: 2 }, loginEndsAt: 30 * DAY },
    };

    expect(table({ current: 'main', others, live: null, now: HOUR })).toBe([
      'How much of each subscription is used',
      '▸ main  5h 13% · 7d 17% · login ends in 2d 23h  ← this session',
      '  gone  login ended — sign in again: aimux auth login gone',
      '  far   5h 1% · 7d 2%',
    ].join('\n'));
  });

  test('says a subscription with no login at all is signed in, not run', () => {
    const others = {
      main: { cli: 'claude', status: { fiveHourPct: 13, weeklyPct: 17 } },
      new: { cli: 'claude', status: null, error: 'auth', noLogin: true },
    };

    expect(table({ current: 'main', others, live: null, now: HOUR })).toBe([
      'How much of each subscription is used',
      '▸ main  5h 13% · 7d 17%  ← this session',
      '  new   not logged in — sign in: aimux auth login new',
    ].join('\n'));
  });

  test('says a setup-token turned away is replaced, not renewed by a run', () => {
    const others = {
      main: { cli: 'claude', status: { fiveHourPct: 13, weeklyPct: 17 } },
      tok: { cli: 'claude', status: { fiveHourPct: 6, weeklyPct: 40 }, setupToken: true },
      dead: { cli: 'claude', status: null, error: 'auth', setupToken: true },
    };

    expect(table({ current: 'main', others, live: null, now: HOUR })).toBe([
      'How much of each subscription is used',
      '▸ main  5h 13% · 7d 17%  ← this session',
      '  tok   5h 6% · 7d 40%',
      '  dead  setup-token turned away — replace it: aimux auth setup-token dead',
    ].join('\n'));
    // The session itself running on a token is proof the token works.
    expect(cells({ current: 'dead', others, live: null, now: 0 })[0]?.isExpired).toBe(false);
  });

  test("warns once when this subscription's weekly Fable limit nears its end", async ($, on) => {
    const clock = mock.clock(on);
    const limits = { ...LIMITS, profiles: { ...LIMITS.profiles, dt: { cli: 'claude', status: { fiveHourPct: 48, weeklyPct: 12, scoped: [{ name: 'Fable', pct: 92 }] } } } };
    const seen = launchedByAimux(on, ran(JSON.stringify(limits)));
    await $.session.start(START);
    await clock.settle();
    await $.command.run({ ...EXIT, command: 'aimux' });

    expect(seen.toasts.filter((t) => t.includes('Fable'))).toEqual(['dt has used 92% of its weekly Fable limit. Other models are not counted against it.']);
    // A key of its own: it doesn't push the session's own limit notice off the bar.
    expect(seen.toastKeys.at(-1)).toBe('limits-Fable');
  });

  test("puts Anthropic's own trouble at the top of the table, and nothing while all is well", () => {
    const others = { main: LIMITS.profiles.main };
    const header = (service: { indicator: string; description: string }) =>
      table({ current: 'main', others, live: null, now: 0, service }).split('\n')[1];

    expect(header({ indicator: 'major', description: 'Partial System Outage' })).toBe('⚠ Anthropic: Partial System Outage — status.claude.com');
    expect(header({ indicator: 'none', description: 'All Systems Operational' })).toBe('▸ main  5h 13% · 7d 17%  ← this session');
  });

  describe('agents started near a limit', () => {
    /** The engine starting agents: what each one would run on, in order. */
    function agentsBeneath(on: On) {
      const ran: string[] = [];
      on('agent.spawn', (_$, e) => {
        ran.push(e.model ?? '');
        return { model: e.model ?? '', agentId: `a${ran.length}` };
      });

      return async ($: Engine, model: string) => {
        await $.agent.spawn({
          tool_use_id: 'toolu_1', prompt: 'look into it', description: 'look', subagentType: 'general-purpose',
          provider: { plugin: 'engine', tier: 'core' }, model, parentModel: 'claude-opus-5-5', background: false, fork: false,
        });
        return ran[ran.length - 1];
      };
    }
    const nearlySpent = [{ kind: 'five_hour', percentUsed: 92, resetsAt: 'r1' }] as SessionRateLimit[];

    test('run on the smaller model chosen in /config, said once per window', { options: { budgetModel: 'sonnet' } }, async ($, on) => {
      mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', nearlySpent);
      const spawn = agentsBeneath(on);
      await $.session.start(START);

      expect(await spawn($, 'opus')).toBe('sonnet');
      expect(await spawn($, 'opus')).toBe('sonnet');
      expect(seen.toasts.filter((t) => t.includes('new subagents run on sonnet'))).toEqual(['dt is at 92% of its 5-hour window: new subagents run on sonnet until it resets.']);
    });

    test('go by aimux\'s reading of this subscription before a response has reported its own', { options: { budgetModel: 'sonnet' } }, async ($, on) => {
      mock.clock(on, { now: 0 });
      const dtNearlySpent = { ...LIMITS, profiles: { ...LIMITS.profiles, dt: { cli: 'claude', status: { fiveHourPct: 92, weeklyPct: 12, fiveHourResetsAt: 3 * HOUR + 28 } } } };
      const seen = launchedByAimux(on, ran(JSON.stringify(dtNearlySpent)));
      const spawn = agentsBeneath(on);
      await $.session.start(START);

      // An agent the session's first response starts: no response has reported the windows yet.
      expect(await spawn($, 'opus')).toBe('sonnet');
      seen.usage = { rateLimits: [{ kind: 'five_hour', percentUsed: 92.4, resetsAt: new Date(3 * HOUR).toISOString() }] as SessionRateLimit[] };
      expect(await spawn($, 'opus')).toBe('sonnet');
      expect(seen.toasts.filter((t) => t.includes('new subagents run on sonnet'))).toEqual(['dt is at 92% of its 5-hour window: new subagents run on sonnet until it resets.']);
    });

    test('keep a model already smaller than the one chosen', { options: { budgetModel: 'sonnet' } }, async ($, on) => {
      mock.clock(on, { now: 0 });
      launchedByAimux(on, undefined, '', nearlySpent);
      const spawn = agentsBeneath(on);
      await $.session.start(START);

      expect(await spawn($, 'claude-haiku-4-5')).toBe('claude-haiku-4-5');
    });

    test('keep their model when none is chosen, and the person is told how to choose one', async ($, on) => {
      mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', nearlySpent);
      const spawn = agentsBeneath(on);
      await $.session.start(START);

      expect(await spawn($, 'opus')).toBe('opus');
      expect(seen.toasts.some((t) => t.includes('subagents and workflows will use up the rest of it fast') && t.includes('Subagents near a limit'))).toBe(true);
    });

    test('are left alone while the subscription has room', { options: { budgetModel: 'haiku' } }, async ($, on) => {
      mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', [{ kind: 'five_hour', percentUsed: 60 }] as SessionRateLimit[]);
      const spawn = agentsBeneath(on);
      await $.session.start(START);

      expect(await spawn($, 'opus')).toBe('opus');
      expect(seen.toasts.some((t) => t.includes('subagents'))).toBe(false);
    });
  });

  describe('searches near a limit', () => {
    /** The engine beneath: tools the mod registers, and agents it lets start. */
    function engineTools(on: On) {
      const tools: string[] = [];
      const started: string[] = [];
      on('tool.register', (_$, e) => {
        tools.push(e.name);
        return { value: { tool: `mcp__aimux__${e.name}` } };
      });
      on('agent.spawn', (_$, e) => {
        started.push(e.subagentType);
        return { model: e.model ?? '', agentId: `a${started.length}` };
      });

      const spawn = ($: Engine, subagentType: string, more: { background?: boolean } = {}) => $.agent.spawn({
        tool_use_id: 'toolu_1', prompt: 'where is the config read?', description: 'find config', subagentType,
        provider: { plugin: 'engine', tier: 'core' }, parentModel: 'claude-opus-5-5', background: more.background ?? false, fork: false,
      });

      return { tools, started, spawn };
    }
    const nearlySpent = [{ kind: 'five_hour', percentUsed: 92, resetsAt: 'r1' }] as SessionRateLimit[];

    test('send an Explore search to the subscription with room, and run it there read-only', { options: { spillSearches: true } }, async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', nearlySpent);
      const engine = engineTools(on);
      await $.session.start(START);
      await clock.settle();
      expect(engine.tools).toEqual(['spill']);

      const refused = await engine.spawn($, 'Explore');
      expect(engine.started).toEqual([]);
      expect(refused.deny).toBe('dt is at 92% of its 5-hour window, so this search runs under the main subscription instead: call mcp__aimux__spill with the same prompt. It reads files only and does not see this conversation, as this agent would not have.');
      await engine.spawn($, 'Explore');
      expect(seen.toasts.filter((t) => t.includes('searches run under main'))).toEqual(['dt is at 92% of its 5-hour window: searches run under main until it resets.']);

      seen.answer = ran('The config is read in src/config.ts:12.');
      const answer = await $.tool.call({ tool: 'mcp__aimux__spill', prompt: 'where is the config read?' });
      expect(seen.runs.at(-1)).toEqual(['node', '/aimux/dist/cli.js', 'run', 'main', '-p', '--model', 'claude-opus-5-5', '--tools', 'Read,Grep,Glob', '--permission-mode', 'default', '--strict-mcp-config', '--no-session-persistence']);
      expect(seen.inits.at(-1)).toMatchObject({ stdin: 'where is the config read?', env: { AIMUX_NO_MOD: '1' } });
      expect(answer).toMatchObject({ result: 'The config is read in src/config.ts:12.' });
    });

    test('wait for the first reading of the other subscriptions when a search comes before it', { options: { spillSearches: true } }, async ($, on) => {
      mock.clock(on, { now: 0 });
      launchedByAimux(on, undefined, '', nearlySpent);
      const engine = engineTools(on);
      await $.session.start(START);

      // The clock has not run: the reading session.start put on a timer has not started.
      const refused = await engine.spawn($, 'Explore');
      expect(engine.started).toEqual([]);
      expect(refused.deny).toContain('so this search runs under the main subscription instead');
    });

    test('go by aimux\'s reading of this subscription for a search in the session\'s first response', { options: { spillSearches: true } }, async ($, on) => {
      mock.clock(on, { now: 0 });
      const dtNearlySpent = { ...LIMITS, profiles: { ...LIMITS.profiles, dt: { cli: 'claude', status: { fiveHourPct: 92, weeklyPct: 12, fiveHourResetsAt: 3 * HOUR } } } };
      launchedByAimux(on, ran(JSON.stringify(dtNearlySpent)));
      const engine = engineTools(on);
      await $.session.start(START);

      const refused = await engine.spawn($, 'Explore');
      expect(engine.started).toEqual([]);
      expect(refused.deny).toContain('dt is at 92% of its 5-hour window, so this search runs under the main subscription instead');
    });

    test('a failed run is the tool\'s error, pointing back to the Agent tool', { options: { spillSearches: true } }, async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', nearlySpent);
      engineTools(on);
      await $.session.start(START);
      await clock.settle();

      seen.answer = { ...ran('', 1), stderr: 'Error: profile main is logged out\n' };
      const answer = await $.tool.call({ tool: 'mcp__aimux__spill', prompt: 'where is the config read?' });
      expect(answer).toMatchObject({ isError: true });
      expect((answer as { text?: string }).text).toContain('The search under main failed (Error: profile main is logged out): use the Agent tool for it.');
    });

    test('stay here while this subscription has room, and for a background agent or one of another type', { options: { spillSearches: true } }, async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', [{ kind: 'five_hour', percentUsed: 60 }] as SessionRateLimit[]);
      const engine = engineTools(on);
      await $.session.start(START);
      await clock.settle();

      await engine.spawn($, 'Explore');
      seen.usage = { rateLimits: nearlySpent };
      await engine.spawn($, 'Explore', { background: true });
      await engine.spawn($, 'general-purpose');
      expect(engine.started).toEqual(['Explore', 'Explore', 'general-purpose']);
    });

    test('are left alone by default, and no tool is added', async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      launchedByAimux(on, undefined, '', nearlySpent);
      const engine = engineTools(on);
      await $.session.start(START);
      await clock.settle();

      await engine.spawn($, 'Explore');
      expect(engine.tools).toEqual([]);
      expect(engine.started).toEqual(['Explore']);
    });

    test('the run aimux starts for one has no mod in it', async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, undefined, '', nearlySpent, { AIMUX_NO_MOD: '1' });
      await $.session.start(START);
      await clock.settle();

      expect(seen.runs).toEqual([]);
      expect((await band($)).text).toBe('');
    });
  });

  describe('in a session aimux did not start (aimux mod on)', () => {
    const plain = { AIMUX_RUN_PROFILE: '', AIMUX_SELF: '', AIMUX_HANDOFF: '' };

    test('a plain claude runs on the source profile aimux names, and a move is a command to run', async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      const seen = launchedByAimux(on, ran(JSON.stringify({ ...LIMITS, source: 'dt' })), '', [], plain);
      on('session.id', () => ({ value: 'sess-1' }));

      await $.session.start(START);
      await clock.settle();
      expect(seen.runs[0]).toEqual(['aimux', 'status', '--json', '--max-age', '240']);

      await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 100, resetsAt: 'r1' }]));
      expect(seen.filled).toEqual([]);
      expect(seen.toasts.at(-1)).toContain('dt is out of its 5-hour window');
      expect(seen.toasts.at(-1)).toContain('To carry this conversation to main: /exit, then aimux run main --resume sess-1');
    });

    test('a shell switched with aimux use runs on the profile it chose', async ($, on) => {
      const clock = mock.clock(on, { now: 0 });
      launchedByAimux(on, undefined, '', [], { ...plain, AIMUX_PROFILE: 'main', CLAUDE_CONFIG_DIR: '/home/me/.aimux/profiles/main' });

      await $.session.start(START);
      await clock.settle();
      expect((await band($)).text).toContain('main');
      expect(await $.command.run({ ...EXIT, command: 'aimux' }).then((r) => r.text)).toContain('▸ main');
    });
  });

  test('stays silent where aimux cannot tell which subscription the session runs on', async ($, on) => {
    const clock = mock.clock(on);
    engineBeneath(on);
    mock.env(on, { CLAUDE_CONFIG_DIR: '/home/me/.some-other-claude' });
    let runs = 0;
    on('process.run', () => {
      runs++;
      return { value: ran('{}') };
    });

    await $.session.start(START);
    await clock.settle();
    await $.session.measure(measure([{ kind: 'five_hour', percentUsed: 99 }]));

    expect(runs).toBe(0);

    // The mod passes the band on, and in a test nothing beneath it draws one: older
    // Claude Code harnesses refuse the mount, newer ones draw nothing.
    const drawn = await band($).then((b) => b.text, () => '');
    expect(drawn).toBe('');
  });
});
