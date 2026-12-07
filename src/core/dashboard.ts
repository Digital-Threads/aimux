import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { limitsInsight, type LimitsInsight } from './insights.js';
import { limitsSnapshot } from './limits.js';
import { limitsHistory, type LimitsReading } from './limitsHistory.js';
import { getAimuxDir } from './paths.js';
import { parseSinceDuration, type UsageReport } from './usage.js';

/** A usage report for one window, as the scan printed it. */
export type UsageWindow = UsageReport & { since: string; hourly: boolean; computedAt: number };

/** What the dashboard page and the MCP server both answer from: one source, the same figures. */
export interface AimuxData {
  /** Every subscription's windows judged by pace, and the profiles in the order the config lists them. */
  limits(fresh?: boolean): Promise<LimitsInsight & { order: string[] }>;
  usage(since: string, options?: { profile?: string; chartDetails?: boolean }): Promise<UsageWindow>;
  history(hours: number): LimitsReading[];
}

function validatePeriod(since: string): void {
  if (!/^(all|\d{1,4}(?:\.\d+)?[hdw])$/.test(since)) throw new Error(`since takes 'all' or a duration like 24h, 7d, 4w, not '${since}'`);
}
const USAGE_TTL_MS = 60_000;
const HISTORY_POINTS = 300;

// aimux's own entry point, beside this module — not whatever script the process was
// started with, which is another program's when aimux is used as a library. Running from
// source there is no built one, and the process is aimux itself.
const BUILT_CLI = fileURLToPath(new URL('../cli.js', import.meta.url));
const MAX_SCANS = 2;

/**
 * The usage scan reads gigabytes the first time it meets them: run in a process of its
 * own, so whoever is serving keeps answering meanwhile.
 */
function scanInChild(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [...process.execArgv, existsSync(BUILT_CLI) ? BUILT_CLI : process.argv[1], ...args],
      { maxBuffer: 64 << 20, timeout: 600_000 },
      (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout)),
    );
  });
}

export function liveData(scan: (args: string[]) => Promise<string> = scanInChild): AimuxData {
  // `at` is when the scan finished; one still running has none and is always shared.
  const scans = new Map<string, { at?: number; value: Promise<UsageWindow> }>();

  return {
    async limits(fresh = false) {
      const config = loadConfig();
      if (!config) throw new Error('aimux is not set up yet: run `aimux init`');

      // Each reading is a request per subscription: a few minutes old is fresh enough
      // unless the reader asked for it now.
      const insight = limitsInsight(await limitsSnapshot(config, fresh ? 20_000 : 240_000));
      return { ...insight, order: Object.keys(config.profiles) };
    },

    async usage(since, { profile, chartDetails = false } = {}) {
      validatePeriod(since);
      const key = JSON.stringify([since, profile, chartDetails]);

      // What has gone stale is forgotten first, so the windows something keeps asking
      // for cannot pile up: the map holds the scans running and the last minute's answers.
      for (const [window, each] of scans) {
        if (each.at !== undefined && Date.now() - each.at >= USAGE_TTL_MS) scans.delete(window);
      }

      const hit = scans.get(key);
      if (hit) return hit.value;

      // Each window asked for is a process reading the transcripts: a few at once at most,
      // however many different windows something keeps asking for.
      const running = [...scans.values()].filter((each) => each.at === undefined).length;
      if (running >= MAX_SCANS) throw new Error('usage is being read for other windows; try again in a moment');

      // Up to two days is drawn by the hour; a day at a time would be two columns.
      const hourly = since !== 'all' && Date.now() - parseSinceDuration(since) <= 48 * 3_600_000;
      const args = ['usage', '--json', ...(since === 'all' ? ['--all'] : ['--since', since]), ...(hourly ? ['--hourly'] : [])];
      if (profile) args.push(`--profile=${profile}`);
      if (chartDetails) args.push('--chart-details');
      const value = scan(args).then((out): UsageWindow => ({ ...JSON.parse(out), hourly, computedAt: Date.now() }));

      // Kept while it runs: a second reader of the window waits for the same scan.
      const entry: { at?: number; value: Promise<UsageWindow> } = { value };
      scans.set(key, entry);
      value.then(
        () => { entry.at = Date.now(); },
        () => { if (scans.get(key) === entry) scans.delete(key); },
      );
      return value;
    },

    history(hours) {
      const readings = limitsHistory(Date.now() - Math.min(Math.max(hours, 1), 24 * 60) * 3_600_000);
      const step = Math.ceil(readings.length / HISTORY_POINTS);

      // Thinned to what a small chart can show, the newest reading always kept.
      return step <= 1 ? readings : readings.filter((_, i) => i % step === 0 || i === readings.length - 1);
    },
  };
}

const DEFAULT_PORT = 4747;
const PAGE_DIR = fileURLToPath(new URL('../../dashboard/', import.meta.url));
const PAGE_PATH = join(PAGE_DIR, 'index.html');
// The page's typefaces, shipped with it so it looks the same on every machine and never
// asks the network for one. Only these names are served, whatever the address says.
const FONTS = new Set(['geist-latin-wght-normal.woff2', 'geist-cyrillic-wght-normal.woff2', 'geist-mono-latin-wght-normal.woff2', 'geist-mono-cyrillic-wght-normal.woff2']);
// The page is one file with its style and script inside, and talks only to this server.
const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// Where the served page receives its key: an empty tag in the file, filled in for a
// request that shows a ticket.
const KEY_SLOT = '<meta name="aimux-key" content="">';
const ONCE_MS = 120_000;

const secret = () => randomBytes(24).toString('base64url');

function same(shown: unknown, held: string): boolean {
  if (typeof shown !== 'string') return false;

  const [a, b] = [Buffer.from(shown), Buffer.from(held)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Who may read the figures.
 *
 * Listening on 127.0.0.1 keeps other machines out, not other programs on this one: any
 * local user or process, and any web page open in the browser, can send a request here.
 * So the figures want a key — made for this run, held in memory, and never put where
 * another can read it: not on disk, not in an address, not on a command line.
 *
 * What does travel in an address is a ticket, which the page trades for the key once it
 * has loaded. The printed address carries one good while this server runs; it sits in
 * the owner's own terminal. The browser's launcher gets no address at all — a command
 * line is in the process list for every user of the machine to read, and whoever read a
 * ticket there could use it first. It gets a file only its owner can read, and the file
 * sends the browser on with a ticket that works once, for two minutes.
 */
interface Door {
  key: string;
  printed: string;
  /** One-time tickets: when each lapses, and the launch file that carries it. */
  once: Map<string, { until: number; file: string }>;
}

/** Whether a request for the page shows a ticket; a one-time ticket is spent by this, and its file removed. */
function admits(door: Door, ticket: string | null, now: number): boolean {
  if (ticket === null) return false;
  if (same(ticket, door.printed)) return true;

  const issued = door.once.get(ticket);
  if (!issued) return false;

  door.once.delete(ticket);
  rmSync(issued.file, { force: true });
  return now < issued.until;
}

async function answer(req: IncomingMessage, res: ServerResponse, data: AimuxData, port: number, door: Door): Promise<void> {
  const send = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra });
    res.end(body);
  };
  const json = (status: number, body: unknown) => send(status, 'application/json; charset=utf-8', JSON.stringify(body));

  // Only a browser that asked by the address aimux printed. A page elsewhere on the web
  // can point a host name of its own at 127.0.0.1, but it cannot fake this header.
  const hosts = ['localhost', '127.0.0.1'].flatMap((host) => (port === 80 ? [host, `${host}:80`] : [`${host}:${port}`]));
  if (!hosts.includes(req.headers.host ?? '')) return json(403, { error: 'forbidden host' });
  if (req.method !== 'GET') return json(405, { error: 'the dashboard is read-only' });

  try {
    const url = new URL(req.url ?? '/', 'http://localhost');

    // The page itself holds no figures and goes to anyone; with a ticket it comes with
    // the key inside. It keeps the key for its tab and drops the ticket from its address.
    if (url.pathname === '/') {
      const page = readFileSync(PAGE_PATH, 'utf-8');
      const filled = admits(door, url.searchParams.get('t'), Date.now()) ? page.replace(KEY_SLOT, KEY_SLOT.replace('""', `"${door.key}"`)) : page;
      return send(200, 'text/html; charset=utf-8', filled, { 'content-security-policy': PAGE_POLICY });
    }

    // The typefaces are no secret either, and the same for everyone: the browser may keep them.
    if (url.pathname.startsWith('/fonts/')) {
      const name = url.pathname.slice('/fonts/'.length);
      if (!FONTS.has(name)) return json(404, { error: 'not found' });

      return send(200, 'font/woff2', readFileSync(join(PAGE_DIR, 'fonts', name)), { 'cache-control': 'public, max-age=86400' });
    }

    // Nothing is read, scanned or probed for a request without the key. It comes in a
    // header, which a page elsewhere cannot attach without the browser asking this
    // server first — and it does not say yes.
    if (!same(req.headers['x-aimux-key'], door.key)) return json(403, { error: 'forbidden' });

    switch (url.pathname) {
      case '/api/limits':
        return json(200, await data.limits(url.searchParams.has('fresh')));
      case '/api/usage':
        return json(200, await data.usage(url.searchParams.get('since') ?? '7d', { profile: url.searchParams.get('profile') || undefined, chartDetails: true }));
      case '/api/history':
        return json(200, data.history(Number(url.searchParams.get('hours')) || 168));
      default:
        return json(404, { error: 'not found' });
    }
  } catch (err) {
    return json(500, { error: (err as Error).message });
  }
}

export interface Dashboard {
  /** The address to print: its ticket is good while the server runs. */
  url: string;
  /**
   * A file to hand to the browser's launcher, which sends the browser to the dashboard.
   * Only its owner can read it, and what it carries works once, within two minutes.
   */
  launchFile(): string;
  port: number;
  close(): Promise<void>;
}

/**
 * Serve the dashboard page, and its figures to a page opened by one of the addresses
 * this gives out, on this machine only. Without a `port` it takes the usual one, or any
 * free one when that is taken (a dashboard already open).
 */
export async function startDashboard(options: { port?: number; data?: AimuxData; report?: { since: string; profile?: string } } = {}): Promise<Dashboard> {
  const query = new URLSearchParams();
  if (options.report) {
    validatePeriod(options.report.since);
    query.set('since', options.report.since);
    if (options.report.profile) query.set('profile', options.report.profile);
  }
  const reportHash = options.report ? '#usage?' + query.toString() : '';
  const data = options.data ?? liveData();
  const door: Door = { key: secret(), printed: secret(), once: new Map() };
  let port = 0;
  const server = createServer((req, res) => void answer(req, res, data, port, door).catch(() => res.destroy()));

  const listen = (on: number) =>
    new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(on, '127.0.0.1', () => {
        server.off('error', reject);
        resolve((server.address() as AddressInfo).port);
      });
    });

  try {
    port = await listen(options.port ?? DEFAULT_PORT);
  } catch (err) {
    if (options.port !== undefined || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    port = await listen(0);
  }

  return {
    url: `http://localhost:${port}/?t=${door.printed}${reportHash}`,
    launchFile() {
      const dir = join(getAimuxDir(), 'run');
      mkdirSync(dir, { recursive: true, mode: 0o700 });

      const file = join(dir, `dashboard-${port}.html`);
      const ticket = secret();
      const to = `http://localhost:${port}/?t=${ticket}${reportHash}`.replaceAll('&', '&amp;');
      // Made anew, never written into a file that is already there with other rights.
      rmSync(file, { force: true });
      writeFileSync(
        file,
        `<!doctype html>\n<meta charset="utf-8">\n<title>aimux dashboard</title>\n<meta http-equiv="refresh" content="0;url=${to}">\n<p><a href="${to}">Open the aimux dashboard</a></p>\n`,
        { mode: 0o600, flag: 'wx' },
      );

      door.once.set(ticket, { until: Date.now() + ONCE_MS, file });
      return file;
    },
    port,
    close: () =>
      new Promise((resolve) => {
        for (const { file } of door.once.values()) rmSync(file, { force: true });
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** The command that has the user's browser open a page — a file or an address — on this platform. */
export function browserCommand(target: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (platform === 'darwin') return ['open', [target]];
  if (platform === 'win32') return ['cmd', ['/c', 'start', '', target]];
  // WSL has no browser of its own: Windows opens it.
  if (env.WSL_DISTRO_NAME) return ['explorer.exe', [target]];

  return ['xdg-open', [target]];
}

/**
 * Have the browser open a launch file (see `Dashboard.launchFile`), if the machine has a
 * way to. Nothing is lost when it has none: the address is printed either way.
 */
export function openBrowser(file: string): void {
  try {
    // Windows knows a file inside WSL by another name.
    const target = process.platform === 'linux' && process.env.WSL_DISTRO_NAME
      ? execFileSync('wslpath', ['-w', file], { encoding: 'utf-8' }).trim()
      : file;
    const [command, args] = browserCommand(target);

    spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch {
    // no opener here: the printed address is enough
  }
}
