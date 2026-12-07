#!/usr/bin/env node
import { Command, Option } from 'commander';
import type { AimuxConfig, ProfileConfig } from './types/index.js';
import type { CostCauses, ProfileUsageSummary, RateLimitProbe, UsageTotals } from './core/index.js';
import { rmSync, existsSync, cpSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { isatty } from 'node:tty';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig, saveConfig, addProfile, removeProfile, profileNotFound, expandHome, getAimuxDir, getProfilesDir, standInHome,
  ensureProfileDir, leftoverProfileDirs, initAutoDetect, initFromSource, detectClaudeDirs, detectCodex, detectGemini,
  syncProfile, syncAllProfiles, checkAllProfiles,
  launchProfile, getLastProfile, resolveProfileForDir, recordHistory, getProfile, loadActiveProfile, profileSetupToken,
  looksLikeSubcommand, adapterFor,
  usageWithCauses, usageReport, parseSinceDuration, totalTokens, warmCompressedRollouts,
  loadProfileEnv, collectApiCredentials, collectProviderCredentials, collectSetupToken, SETUP_TOKEN_ENV, setupTokenAddError, setupTokenUpdateError, inheritedSetupTokenWarning, shellTokenToDrop, PROVIDER_PRESETS, writeProfileDotEnv, mergeProfileDotEnv, checkDotenvPermissions, seedClaudeOnboarding, confirm,
  parseShell, buildSwitchEnv, renderShellExports, renderShellInit,
  fetchRateLimits, rateLimitProfiles, pickFreestProfile, limitsSnapshot, claudeVersion, versionAtLeast, RENEW_MIN_CLAUDE, fetchServiceStatus, setupTokenWorks, makeSetupToken,
  planContinuation, runWithContinuation, fmtPct, openSplit, posixQuote, baseEnvFor,
  sessionIdFromArgs, codexSessionIdFromArgs, followProcessSession, followCodexSession, keepOpenOnFailure,
  findTranscript, promptSince, withSessionId, printContinuationArgs, setModEverywhere, modIsOn, linkMod, modLink,
  startDashboard, openBrowser, liveData, serveMcp,
  readMemory, exportMemory, memoryOverview, projectDirName,
} from './core/index.js';

function collectRepeatable(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function requireConfig(): AimuxConfig {
  const config = loadConfig();
  if (!config) {
    console.error('aimux not initialized. Run: aimux init');
    process.exit(1);
  }
  return config;
}

/**
 * Probe every subscription profile for its live 5h/7d windows, in parallel, so
 * `status` / `profile list` can show them in one column.
 *
 * Returns undefined when the caller passed `--no-limits` and when there is
 * nothing to probe — the view hides the column entirely in that case rather
 * than printing a row of em-dashes for an offline run.
 */
async function probeRateLimits(
  config: AimuxConfig,
  enabled: boolean,
): Promise<Map<string, RateLimitProbe> | undefined> {
  if (!enabled) return undefined;
  const names = rateLimitProfiles(config.profiles);
  if (names.length === 0) return undefined;
  const entries = await Promise.all(
    names.map(async (name) => {
      const p = config.profiles[name];
      return [name, await fetchRateLimits(p, expandHome(p.path))] as const;
    }),
  );
  return new Map(entries);
}

/**
 * A yes/no prompt where Enter means yes — for offers, not for anything destructive.
 *
 * The line is read by a `sh` child, never by aimux itself: once Node opens stdin it
 * keeps reading fd 0 in the background, and the claude that starts next would lose
 * keystrokes to it. Ctrl-D counts as no; Ctrl-C stops the prompt like any command.
 */
function askYes(question: string): boolean {
  process.stdout.write(question);
  const read = spawnSync('sh', ['-c', 'IFS= read -r a && printf %s "$a"'], {
    stdio: ['inherit', 'pipe', 'inherit'],
    encoding: 'utf-8',
  });
  if (read.status !== 0) return false;

  const reply = read.stdout.trim().toLowerCase();
  return reply === '' || reply === 'y' || reply === 'yes';
}

/**
 * What the mod left when the person ran its `/exit`: the subscription to move to, and
 * `anytime` on a second line when it was offered before anything ran out. A name that is
 * no other claude profile here is dropped. Read once: the file goes with it.
 */
function takeHandoff(path: string, config: AimuxConfig, from: string): { to: string; anytime: boolean } | undefined {
  if (!existsSync(path)) return undefined;

  const [to = '', mode = ''] = readFileSync(path, 'utf-8').split('\n').map((line) => line.trim());
  rmSync(path, { force: true });

  const target = config.profiles[to];
  if (!target || to === from || (target.cli ?? 'claude') !== 'claude') return undefined;

  return { to, anytime: mode === 'anytime' };
}


function resolveProfile(config: AimuxConfig, input: string): string {
  if (config.profiles[input]) return input;
  const matches = Object.keys(config.profiles).filter(n => n.startsWith(input));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    console.error(`Ambiguous profile '${input}': ${matches.join(', ')}`);
    process.exit(1);
  }
  console.error(profileNotFound(config, input).message);
  process.exit(1);
}

/** The Claude Code mod shipped beside dist/ (see mod/hooks/register.ts). */
const MOD_DIR = fileURLToPath(new URL('../mod', import.meta.url));

function getCliVersion(): string {
  try {
    const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { version?: string };
    return packageJson.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function formatSyncSummary(result: {
  created: string[];
  repaired: string[];
  conflicts: string[];
}): string {
  const parts = [`${result.created.length} created`, `${result.repaired.length} repaired`];
  if (result.conflicts.length > 0) {
    parts.push(`${result.conflicts.length} conflicts`);
  }
  return parts.join(', ');
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function topModels(models: Map<string, number>): string {
  const entries = Array.from(models.entries()).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return '-';
  return entries.slice(0, 2).map(([model]) => model).join(', ');
}

// A token typed after --token stays in the shell's history and shows in the process list.
// The message never repeats it.
const TYPED_TOKEN_ERROR = '--token takes no value: a token typed on the command line stays in your shell history. '
  + 'Run the command without it and paste the token when asked (or pipe it in: --token < token.env).';

/**
 * Makes a setup-token for a profile: `claude setup-token` in this terminal, its token
 * taken once Anthropic accepts it. Runs in the profile's own config dir once there is
 * one (a profile still being added has none: then the user's usual claude), and never
 * with a token the shell already carries.
 */
function tokenMaker(name: string, profile: ProfileConfig, profilePath: string): () => Promise<string | null> {
  return () => {
    console.log(`Starting claude setup-token. In the browser, sign in with the account '${name}' should run on.`);
    const env: NodeJS.ProcessEnv = { ...baseEnvFor(profile, profilePath) };
    if (existsSync(profilePath)) Object.assign(env, adapterFor('claude').configDirEnv(profilePath, profile.is_source === true));
    delete env[SETUP_TOKEN_ENV];

    return makeSetupToken(env, setupTokenWorks);
  };
}

function printUsageTable(summaries: ProfileUsageSummary[]): void {
  const headers = ['PROFILE', 'SESS', 'REQ', 'INPUT', 'CACHE+', 'CACHE', 'OUTPUT', 'TOTAL', 'COST', 'MODELS'];
  const cells = (t: UsageTotals) => [
    formatInteger(t.inputTokens),
    formatInteger(t.cacheCreationInputTokens),
    formatInteger(t.cacheReadInputTokens),
    formatInteger(t.outputTokens),
    formatInteger(totalTokens(t)),
    formatUsd(t.estimatedCostUsd),
  ];
  // Under each profile, the part of it background helpers spent (subagents, plugins'
  // own claude runs): counted in the profile's line, and shown on its own.
  const rows = summaries.flatMap((s) => [
    [s.profile, formatInteger(s.sessions), formatInteger(s.requests), ...cells(s), topModels(s.models)],
    ...(s.background.requests > 0 ? [['  └ background', '', formatInteger(s.background.requests), ...cells(s.background), '']] : []),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  console.log(headers.map((h, i) => h.padEnd(widths[i])).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    console.log(row.map((cell, i) => cell.padEnd(widths[i])).join('  '));
  }
}

// The causes the API gives for a prompt-cache miss, in plain words. A cause it adds later
// shows as it came.
const MISS_CAUSES: Record<string, string> = {
  previous_message_not_found: 'nothing cached to build on: a session\'s first request, a cache that expired while idle, a session reopened or moved',
  messages_changed: 'earlier messages changed: a compaction, a rewind, an edit',
  system_changed: 'the system prompt changed: settings, CLAUDE.md, plugins, MCP',
  tools_changed: 'the tool list changed: MCP servers, plugins',
  model_changed: 'the model was switched',
};

/** Why the money went where it did: the effort claude ran at, and what cache misses cost. */
function printCostCauses(causes: CostCauses): void {
  const spent = causes.efforts.reduce((sum, e) => sum + e.estimatedCostUsd, 0);
  if (spent <= 0) return;

  const share = (usd: number) => `${Math.round((usd / spent) * 100)}%`;
  console.log(`\nClaude spend by effort: ${causes.efforts.map((e) => `${e.effort} ${formatUsd(e.estimatedCostUsd)} (${share(e.estimatedCostUsd)})`).join(' · ')}`);

  if (causes.cacheMisses.length === 0) return;
  console.log('Cache misses: input written to the cache again, and what that cost over reading it from the cache');
  const rows = causes.cacheMisses.slice(0, 6).map((m) => [formatInteger(m.tokens), formatUsd(m.extraCostUsd), MISS_CAUSES[m.cause] ?? m.cause]);
  const widths = [0, 1].map((i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) console.log(`  ${r[0].padStart(widths[0])}  ${r[1].padStart(widths[1])}  ${r[2]}`);
}

const program = new Command();

program
  .name('aimux')
  .description('Local AI workspace orchestrator — manage multiple AI CLI subscriptions')
  .version(getCliVersion())
  .enablePositionalOptions();

program
  .command('status')
  .helpGroup('Everyday:')
  .description('Show overview of profiles and shared source')
  .option('--no-limits', 'Skip the live 5h/7d rate-limit probe (no network request)')
  .option('--json', 'Print every subscription\'s 5h/7d usage as JSON instead (for scripts)')
  .option('--max-age <seconds>', 'With --json: reuse a reading this recent instead of probing again', '0')
  .option('--watch [seconds]', 'Keep the table on screen and read the limits again every N seconds (default 60, at least 15)')
  .action(async (options: { limits: boolean; json?: boolean; maxAge: string; watch?: string | true }) => {
    const config = requireConfig();
    if (options.json) {
      if (options.watch !== undefined) {
        console.error('--watch keeps the table on screen; it cannot be combined with --json');
        process.exit(1);
      }

      const maxAge = Number(options.maxAge);
      if (!Number.isFinite(maxAge) || maxAge < 0) {
        console.error(`--max-age takes a number of seconds, not '${options.maxAge}'`);
        process.exit(1);
      }

      // The spend order rides along: the mod picks where a move goes by it, as aimux does.
      // `source`: the profile a plain `claude` runs on, for the mod in a session aimux did not start.
      const source = Object.entries(config.profiles).find(([, p]) => p.is_source && (p.cli ?? 'claude') === 'claude')?.[0];
      console.log(JSON.stringify({ ...(await limitsSnapshot(config, maxAge * 1000)), spendOrder: config.spend_order ?? [], ...(source && { source }) }));
      return;
    }

    const every = options.watch === undefined ? undefined : options.watch === true ? 60 : Number(options.watch);
    // A day at most: past ~24 days Node turns a timer's delay into 1 ms.
    if (every !== undefined && !(every >= 15 && every <= 86_400)) {
      console.error(`--watch takes a number of seconds from 15 to 86400, not '${options.watch}'`);
      process.exit(1);
    }
    if (every !== undefined && !options.limits) {
      console.error('--watch re-reads the limits, so it cannot be combined with --no-limits');
      process.exit(1);
    }

    const { render } = await import('ink');
    const { StatusView } = await import('./components/StatusView.js');
    const draw = async () => {
      const [limits, service] = await Promise.all([
        probeRateLimits(config, options.limits),
        options.limits ? fetchServiceStatus() : null,
      ]);
      const footer = every && `Read at ${new Date().toLocaleTimeString('en-GB')} · again every ${every}s · Ctrl-C to stop`;

      return <StatusView config={config} limits={limits} footer={footer || undefined} service={service} watchAt={every ? Date.now() : undefined} />;
    };

    const app = render(await draw());
    // Each reading is a request per subscription, so the pace has a floor (15s above).
    if (every) setInterval(async () => app.rerender(await draw()), every * 1000);
  });

program
  .command('memory')
  .helpGroup('Everyday:')
  .description("Claude's auto-memory for this folder: notes saved twice, notes the index misses; export copies them into the repo")
  .argument('[action]', 'list (default) or export')
  .argument('[dir]', 'export: the folder in this repo to copy into', '.claude/memory')
  .option('--all', 'Every project that has notes, with how many were saved twice')
  .action((action: string | undefined, dir: string, options: { all?: boolean }) => {
    try {
      const config = requireConfig();
      const projects = join(expandHome(config.shared_source), 'projects');

      if (options.all) {
        const overview = memoryOverview(projects);
        if (overview.length === 0) console.log('No project has auto-memory notes.');
        for (const p of overview) {
          console.log(`${p.project}  ${p.notes} ${p.notes === 1 ? 'note' : 'notes'}${p.duplicates > 0 ? `, ${p.duplicates} saved twice` : ''}`);
        }
        return;
      }

      const memoryDir = join(projects, projectDirName(process.cwd()), 'memory');
      if (action === 'export' && readMemory(memoryDir).notes.length === 0) {
        console.log(`No auto-memory notes for this folder (${memoryDir}).`);
        return;
      }
      if (action === 'export') {
        const r = exportMemory(memoryDir, resolve(process.cwd(), dir), process.cwd());
        console.log(`Copied ${r.copied.length} into ${dir}, ${r.same.length} already the same.`);
        if (r.differs.length > 0) console.log(`Left alone, different in the repo: ${r.differs.join(', ')}`);
        return;
      }
      if (action && action !== 'list') throw new Error(`Unknown action '${action}'. Use list or export.`);

      const r = readMemory(memoryDir);
      if (r.notes.length === 0) {
        console.log(`No auto-memory notes for this folder (${memoryDir}).`);
        return;
      }

      console.log(`${r.notes.length} notes in ${memoryDir}\n`);
      for (const n of r.notes) console.log(`  ${n.file}  [${n.type ?? '—'}]  ${n.description || n.name}`);
      for (const g of r.duplicates) console.log(`\n⚠ saved twice: ${g.join(', ')}`);
      if (r.unindexed.length > 0) console.log(`\n⚠ not in MEMORY.md, so no session loads them: ${r.unindexed.join(', ')}`);
      if (r.missing.length > 0) console.log(`\n⚠ MEMORY.md points at notes that are gone: ${r.missing.join(', ')}`);
      console.log(`\nThe folder is outside the repo, with no history. Keep a copy: aimux memory export`);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

async function showDashboard(open: boolean, port?: number, report?: { since: string; profile?: string }): Promise<void> {
  const dashboard = await startDashboard({ port, report });
  console.log(`aimux ${report ? 'usage' : 'dashboard'}: ${dashboard.url}`);
  console.log('Served to this machine only, and only through this address: it is good until you stop it with Ctrl-C.');
  if (open) openBrowser(dashboard.launchFile());
}

program
  .command('usage')
  .helpGroup('Everyday:')
  .description('Show token usage by profile (Claude transcripts + codex rollouts)')
  .option('-p, --profile <profile>', 'Only show one profile (supports prefix matching)')
  .option('--since <duration>', 'Only include usage since duration: 24h, 7d, 4w', '7d')
  .option('--all', 'Include all known transcript usage')
  .option('--json', 'Print the full report as JSON instead: per profile, day, model, project and the heaviest sessions')
  .option('--hourly', 'With --json: split the days by the hour')
  .addOption(new Option('--chart-details').hideHelp())
  .addOption(new Option('--web', 'Open this usage report in the browser').conflicts(['json', 'hourly']))
  .option('--no-open', 'With --web: print the address without launching a browser')
  .action(async (options: { profile?: string; since: string; all?: boolean; json?: boolean; hourly?: boolean; chartDetails?: boolean; web?: boolean; open: boolean }) => {
    try {
      const config = requireConfig();
      const profile = options.profile ? resolveProfile(config, options.profile) : undefined;
      const sinceMs = options.all ? undefined : parseSinceDuration(options.since);
      if (options.web) {
        await showDashboard(options.open, undefined, { since: options.all ? 'all' : options.since.trim().toLowerCase(), profile });
        return;
      }
      if (!options.open) throw new Error('--no-open requires --web');
      // Codex packs old sessions; each packed one is read once, by stream, before the scan.
      await warmCompressedRollouts(config, sinceMs, (n) => console.error(`Reading ${n} packed codex session${n === 1 ? '' : 's'} once; the first time can take a few minutes…`));
      if (options.json) {
        console.log(JSON.stringify({ since: options.all ? 'all' : options.since, ...usageReport(config, { profile, sinceMs, byHour: options.hourly, chartDetails: options.chartDetails }) }));
        return;
      }

      const { summaries, causes } = usageWithCauses(config, { profile, sinceMs });
      printUsageTable(summaries);
      printCostCauses(causes);
      if (!options.all) {
        console.log(`\nWindow: ${options.since}`);
      }
      console.log('Source: Claude projects/*.jsonl transcripts + codex session rollouts; duplicate Claude requestIds counted once. $ are list-price estimates.');
      if (summaries.some((s) => s.profile === 'unknown')) {
        console.log('Note: unknown means aimux could not map a transcript session to a profile.');
      }
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('dashboard')
  .helpGroup('Everyday:')
  .description('Open a page in the browser: every subscription\'s limits and pace, and where the tokens went')
  .option('--port <port>', 'Serve on this port (default 4747, or any free one when that is taken)')
  .option('--no-open', 'Print the address without opening the browser')
  .action(async (options: { port?: string; open: boolean }) => {
    requireConfig();

    const port = options.port === undefined ? undefined : Number(options.port);
    if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
      console.error(`--port takes a port number from 1 to 65535, not '${options.port}'`);
      process.exit(1);
    }

    try {
      await showDashboard(options.open, port);
    } catch (err) {
      console.error(`Could not start the dashboard: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('mcp')
  .helpGroup('Everyday:')
  .description('Serve limits and usage to an AI client over MCP (stdio). Add it with: claude mcp add aimux -- aimux mcp')
  .action(() => serveMcp(liveData(), getCliVersion()));

program
  .command('init')
  .helpGroup('Setup:')
  .description('Initialize aimux — detect and migrate existing Claude directories')
  .option('-s, --source <path>', 'Path to shared source directory (default: auto-detect)')
  .action((options: { source?: string }) => {
    try {
      const codexHint = () => {
        if (detectCodex()) {
          console.log('\nCodex detected (~/.codex). Add a Codex profile with:');
          console.log('  aimux profile add codework --cli codex');
        }
        if (detectGemini()) {
          console.log('\nGemini detected (~/.gemini). Add a Gemini profile with:');
          console.log('  aimux profile add gem --cli gemini');
        }
      };

      if (options.source) {
        const result = initFromSource(options.source);
        console.log(`✓ Initialized with source: ${result.source}`);
        codexHint();
        return;
      }

      const dirs = detectClaudeDirs();
      if (dirs.length === 0) {
        console.error('No Claude directories found. Use --source <path> to specify.');
        process.exit(1);
      }

      console.log(`Found ${dirs.length} Claude director${dirs.length === 1 ? 'y' : 'ies'}:`);
      for (const d of dirs) {
        const tag = d.isSource ? ' (source)' : '';
        const auth = d.hasCredentials ? '✓ auth' : '✗ no auth';
        console.log(`  ${d.name}: ${d.path} — ${d.realFileCount} files, ${d.symlinkCount} symlinks [${auth}]${tag}`);
      }

      const result = initAutoDetect();
      console.log(`\n✓ Config created: source=${result.source}`);
      for (const p of result.profiles) {
        const copied = p.privatesCopied.length > 0 ? `, private: ${p.privatesCopied.join(', ')}` : '';
        console.log(`  ${p.name}: ${p.sync.created.length} symlinks created${copied}`);
      }
      codexHint();
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('run [profile] [cliArgs...]')
  .helpGroup('Everyday:')
  .description('Launch AI CLI with the specified profile (extra flags forwarded to CLI)')
  .option('-m, --model <model>', 'Override default model')
  .option('--auto', 'Pick the subscription with the most limit headroom right now')
  .allowUnknownOption()
  .action(async (profile: string | undefined, cliArgs: string[], options: { model?: string; auto?: boolean }) => {
    try {
      const config = requireConfig();
      // With no profile named, commander hands the first passthrough flag to
      // [profile] — `aimux run --auto --continue`. A profile name never starts with '-'.
      if (profile?.startsWith('-')) {
        cliArgs = [profile, ...cliArgs];
        profile = undefined;
      }
      let profileName = profile;
      const launchingSubcommand = looksLikeSubcommand(cliArgs[0]);

      if (!profileName) {
        const cwd = process.cwd();
        const boundProfile = resolveProfileForDir(config, cwd);
        if (boundProfile) {
          profileName = boundProfile;
        } else {
          const last = getLastProfile(cwd);
          const names = Object.keys(config.profiles);

          if (names.length === 1) {
            profileName = names[0];
          } else if (options.auto) {
            // Asking the user to pick and then overriding their pick would be
            // absurd — under --auto this only settles which CLI to stay within.
            profileName = last ?? names[0];
          } else {
            const { render } = await import('ink');
            const { ProfilePicker } = await import('./components/ProfilePicker.js');
            let selectedProfile: string | undefined;
            const { waitUntilExit } = render(
              <ProfilePicker
                config={config}
                lastProfile={last}
                onSelect={(selected: string) => {
                  selectedProfile = selected;
                }}
              />
            );
            await waitUntilExit();
            if (!selectedProfile) return;
            profileName = selectedProfile;
          }
        }
      }

      profileName = resolveProfile(config, profileName);

      if (options.auto) {
        // Only ever swap within the same CLI: `aimux run --auto` must not answer
        // "which subscription has room" by launching a different tool than the
        // one the directory (or the user) asked for.
        const baseCli = config.profiles[profileName].cli ?? 'claude';
        const sameCli = Object.fromEntries(
          Object.entries(config.profiles).filter(([, p]) => (p.cli ?? 'claude') === baseCli),
        );
        const limits = await probeRateLimits({ ...config, profiles: sameCli }, true);
        const freest = limits ? pickFreestProfile(limits, config.spend_order) : null;
        if (freest) {
          const picked = limits!.get(freest)!.status!;
          console.log(`Auto: ${freest} (5h ${fmtPct(picked.fiveHourPct)}, 7d ${fmtPct(picked.weeklyPct)})`);
          profileName = freest;
        } else {
          // Offline, every token stale, or every window spent — the user still
          // wants a session, so fall through to the profile they would have got.
          console.log(`Auto: no live limits available, keeping ${profileName}`);
        }
      }

      // Everything a profile needs right before the CLI starts under it — run for the
      // first launch and again for every subscription a session continues on.
      const prepare = (name: string) => {
        if (!config.profiles[name].is_source && !launchingSubcommand) {
          const sync = syncProfile(config, name);
          const hasChanges = sync.created.length > 0 || sync.repaired.length > 0 || sync.conflicts.length > 0;
          // stderr: a `-p` run's stdout is its answer, which a script reads.
          if (hasChanges) {
            console.error(`Auto-sync: ${formatSyncSummary(sync)}`);
          }
        }

        // The folder's last profile is the one a person chose to work on here: a `-p` run
        // (a script, or a search the mod sent to another subscription) does not change it.
        if (!launchingSubcommand && !printRun) {
          recordHistory(process.cwd(), name);
        }

        // Self-heal profiles created before the onboarding seed existed: an AUTHENTICATED
        // claude profile with no `.claude.json` hits claude's first-run wizard and is asked
        // for an account again. Gated on credentials being present so a genuinely
        // unauthenticated profile still gets its real login prompt.
        const p = config.profiles[name];
        const pPath = expandHome(p.path);
        if (p.cli === 'claude' && !p.is_source
            && existsSync(join(pPath, adapterFor(p.cli).credentialsFile()))) {
          seedClaudeOnboarding(pPath);
        }

        const permWarning = checkDotenvPermissions(pPath);
        if (permWarning) {
          console.error(`\x1b[33m⚠ ${permWarning}\x1b[0m`);
        }
        // Other profiles never see a token from the shell (baseEnvFor leaves it out);
        // the source profile does, and runs on it.
        const tokenWarning = p.is_source ? inheritedSetupTokenWarning(name, loadProfileEnv(p, pPath), p.cli) : null;
        if (tokenWarning) console.error(`\x1b[33m⚠ ${tokenWarning}\x1b[0m`);
      };

      // A session whose subscription ran out can carry on under another one of the same
      // CLI: sessions are shared, only the login changes. Interactive claude and codex
      // sessions — a subcommand has no conversation to continue, and without a TTY there
      // is nobody to ask.
      const runCli = config.profiles[profileName].cli ?? 'claude';
      const printRun = cliArgs.some((a) => a === '-p' || a === '--print');
      const continuable = isatty(0) && (
        runCli === 'claude' ? !launchingSubcommand && !printRun
          : runCli === 'codex' ? !launchingSubcommand || cliArgs[0] === 'resume'
            : false);

      // A claude `-p` run that keeps its session carries on too: nobody watches it, so it
      // moves on its own. It runs under an id aimux gives it, so the session is known.
      const unattended = runCli === 'claude' && !launchingSubcommand && printRun
        && !cliArgs.includes('--no-session-persistence');
      const runArgs = unattended ? withSessionId(cliArgs, randomUUID()) : cliArgs;

      // The Claude Code mod (mod/): every subscription's usage on the status line, a
      // warning before this one runs out, and `/exit` offered once it has. Only in the
      // interactive claude sessions aimux starts.
      const withMod = continuable && runCli === 'claude' && !process.env.AIMUX_NO_MOD && !cliArgs.includes('--bare') && existsSync(MOD_DIR);
      // With `aimux mod on` the settings load the mod already: a --plugin-dir would load it
      // twice. Asked of each profile's own settings, which one that keeps its own does not
      // share. The link follows this aimux, wherever an upgrade put it.
      const loadedBySettings = (profile: string) => {
        if (!withMod || !modIsOn(config, join(expandHome(config.profiles[profile].path), 'settings.json'))) return false;

        try {
          linkMod(MOD_DIR);
        } catch {
          // a folder of the person's own at the link: leave it, the mod loads from settings as it is
        }
        return true;
      };
      // An unattended run's answer is held until it is known to be the last (see
      // runWithContinuation); a stream of events is left to flow as it comes.
      const holdAnswer = unattended && !cliArgs.some((a) => a === 'stream-json' || a === '--output-format=stream-json');
      // In a pane of `aimux split`: each launch names its subscription on the pane's border.
      const splitPane = process.env.AIMUX_SPLIT_PANE === process.env.TMUX_PANE ? process.env.TMUX_PANE : undefined;
      const clearPaneState = splitPane && ['set-option', '-pu', '-t', splitPane, '@aimux_state'];
      let launches = 0;
      let lastSince = 0;

      // Run one claude and learn which session it ended on — from claude's own record of
      // the process, which follows /clear and /resume, so a continuation never picks up a
      // session another terminal runs under the same profile (codex: the rollout the
      // process holds open). Without that record: the id the args name, then (in
      // planContinuation) the session file written last.
      // `moveAgreed`: the person already said yes inside claude, by running the mod's /exit.
      const launch = async (profile: string, extraArgs: string[]) => {
        let follower: { current: () => string | undefined; stop: () => void } | undefined;
        const since = Date.now();
        lastSince = since;
        const handoff = withMod ? join(getAimuxDir(), 'handoff', `${process.pid}-${launches++}`) : undefined;
        let output: string | undefined;
        if (splitPane && clearPaneState) {
          spawnSync('tmux', ['set-option', '-p', '-t', splitPane, '@aimux_profile', profile, ';', ...clearPaneState], { stdio: 'ignore', timeout: 1000 });
        }
        const code = await launchProfile(config, profile, {
          model: options.model,
          extraArgs: withMod && !loadedBySettings(profile) ? ['--plugin-dir', MOD_DIR, ...extraArgs] : extraArgs,
          env: withMod && handoff
            ? {
              AIMUX_RUN_PROFILE: profile,
              // execArgv too: under tsx (npm run dev) the loader flags are what run a .tsx entry
              AIMUX_SELF: JSON.stringify([process.execPath, ...process.execArgv, process.argv[1]]),
              AIMUX_HANDOFF: handoff,
            }
            : undefined,
          onSpawn: continuable
            ? (pid) => {
              follower = runCli === 'codex'
                ? followCodexSession(pid)
                : followProcessSession(expandHome(config.profiles[profile].path), pid);
            }
            : undefined,
          holdStdout: holdAnswer ? (text) => { output = text; } : undefined,
        }).finally(() => {
          follower?.stop();
          if (clearPaneState) spawnSync('tmux', clearPaneState, { stdio: 'ignore', timeout: 1000 });
        });

        const agreed = handoff ? takeHandoff(handoff, config, profile) : undefined;
        const named = runCli === 'codex' ? codexSessionIdFromArgs(extraArgs) : sessionIdFromArgs(extraArgs);
        return { code, since, moveAgreed: agreed?.to, moveAnytime: agreed?.anytime, sessionId: follower?.current() ?? named, output };
      };

      const exitCode = await runWithContinuation(profileName, runArgs, continuable || unattended, {
        prepare,
        launch,
        plan: (name, session) => planContinuation(config, name, session),
        ask: askYes,
        say: (line) => console.error(line),
        emit: (text, isAnswer) => (isAnswer ? process.stdout : process.stderr).write(text),
      }, {
        cli: runCli,
        unattended,
        // The prompt the run already sent is in the session; the next one gets a word to
        // carry on instead of the same prompt twice.
        carry: unattended
          ? (args, id) => {
            const transcript = findTranscript(config, id);
            return printContinuationArgs(args, id, transcript ? promptSince(transcript, lastSince) : undefined);
          }
          : undefined,
      });

      process.exit(exitCode);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('split [profiles...]')
  .helpGroup('Everyday:')
  .description('Open several subscriptions side by side in one terminal — one tmux pane each (default: every claude profile)')
  .action((names: string[]) => {
    try {
      const config = requireConfig();
      const profiles = names.length > 0
        ? names.map((n) => resolveProfile(config, n))
        // Subscriptions only: an API-key profile bills per token, and opening one nobody
        // asked for next to the subscription panes would quietly start spending.
        : rateLimitProfiles(config.profiles).filter((n) => (config.profiles[n].cli ?? 'claude') === 'claude');
      if (profiles.length === 0) {
        console.error('No logged-in claude subscription to open. Name the profiles: aimux split <profile> <profile>');
        process.exit(1);
      }

      if (spawnSync('tmux', ['-V']).error) {
        console.error('aimux split needs tmux. Install it (sudo apt install tmux, or brew install tmux) and run again.');
        process.exit(1);
      }

      // Each pane re-invokes this same aimux, so a pane never depends on what `aimux`
      // resolves to on the PATH inside tmux.
      const self = `${posixQuote(process.execPath)} ${posixQuote(process.argv[1])}`;
      openSplit({
        profiles,
        cwd: process.cwd(),
        command: (p) => keepOpenOnFailure(`AIMUX_SPLIT_PANE="$TMUX_PANE" ${self} run ${posixQuote(p)}`),
        insideTmux: Boolean(process.env.TMUX),
        sessionName: `aimux-${Date.now().toString(36)}`,
      }, {
        tmux: (args) => execFileSync('tmux', args, { encoding: 'utf-8' }),
        attach: (args) => { spawnSync('tmux', args, { stdio: 'inherit' }); },
      });
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('use [profile]')
  .helpGroup('Everyday:')
  .description('Switch the current shell to a profile (persistent until you switch again)')
  .option('--export', 'Emit shell export statements for eval (used by the shell wrapper)')
  .option('--shell <shell>', 'Target shell for --export: bash, zsh, or fish')
  .option('--pick', 'Always show the profile picker, ignoring any directory binding')
  .action(async (profile: string | undefined, options: { export?: boolean; shell?: string; pick?: boolean }) => {
    try {
      const config = requireConfig();

      const shell = parseShell(options.shell, process.env.SHELL);

      let profileName = profile;
      if (!profileName) {
        const cwd = process.cwd();
        // A binding auto-selects the profile for this directory; --pick opts back into
        // the interactive picker so `aimux use` never becomes un-overridable.
        const boundProfile = options.pick ? null : resolveProfileForDir(config, cwd);
        if (boundProfile) {
          profileName = boundProfile;
        } else {
          const names = Object.keys(config.profiles);
          if (names.length === 1) {
            profileName = names[0];
          } else {
            const { render } = await import('ink');
            const { ProfilePicker } = await import('./components/ProfilePicker.js');
            const last = getLastProfile(cwd);
            let selected: string | undefined;
            // Under the shell wrapper, --export's stdout is captured by command
            // substitution, so draw the picker on stderr (still a TTY) to keep
            // stdout eval-clean. Direct invocation draws on stdout as usual.
            const { waitUntilExit } = render(
              <ProfilePicker config={config} lastProfile={last} onSelect={(s: string) => { selected = s; }} />,
              options.export ? { stdout: process.stderr } : undefined,
            );
            await waitUntilExit();
            if (!selected) return;
            profileName = selected;
          }
        }
      }

      profileName = resolveProfile(config, profileName);
      const profile_ = config.profiles[profileName];
      // Before anything is recorded: an agy profile can't be switched into a shell.
      const env = buildSwitchEnv(config, profileName);

      // Keep the runtime dir fresh, same as `run`. Source profiles need no sync.
      if (!profile_.is_source) {
        const sync = syncProfile(config, profileName);
        // Only surface real repairs — switching is frequent, and a steady
        // conflict count would spam every switch. stderr keeps stdout eval-clean.
        if (sync.created.length > 0 || sync.repaired.length > 0) {
          console.error(`Auto-sync: ${formatSyncSummary(sync)}`);
        }
      }
      const permWarning = checkDotenvPermissions(expandHome(profile_.path));
      if (permWarning) console.error(`\x1b[33m⚠ ${permWarning}\x1b[0m`);
      // A setup-token the shell got from outside aimux is unset for any profile but the
      // source one, the way `aimux run` leaves it out; the source keeps it, with a warning.
      const dropToken = shellTokenToDrop(profile_, env);
      const tokenWarning = dropToken ? null : inheritedSetupTokenWarning(profileName, env, profile_.cli);
      if (tokenWarning) console.error(`\x1b[33m⚠ ${tokenWarning}\x1b[0m`);

      recordHistory(process.cwd(), profileName);

      if (options.export) {
        // stdout: ONLY shell code (it gets eval'd). Confirmation goes to stderr.
        process.stdout.write(
          renderShellExports({
            env,
            profileName,
            previousManaged: process.env.AIMUX_MANAGED,
            drop: dropToken ? [SETUP_TOKEN_ENV] : [],
            shell,
          }) + '\n'
        );
        if (dropToken) {
          console.error(`Unset ${SETUP_TOKEN_ENV} in this shell: it did not come from aimux, and claude would have logged in with it instead of '${profileName}'s own login. New shells get it back while your rc file sets it.`);
        }
        const bits: string[] = [];
        if (env.ANTHROPIC_BASE_URL) {
          try { bits.push(`endpoint ${new URL(env.ANTHROPIC_BASE_URL).host}`); }
          catch { bits.push(`endpoint ${env.ANTHROPIC_BASE_URL}`); }
        }
        const model = env.ANTHROPIC_MODEL ?? profile_.model;
        if (model) bits.push(`model ${model}`);
        const suffix = bits.length > 0 ? ` — ${bits.join(', ')}` : '';
        console.error(`Switched to '${profileName}' (${profile_.cli})${suffix}. Run \`${profile_.cli}\` to start.`);
        return;
      }

      // Not eval'd — the user ran `aimux use` directly without shell integration.
      console.error(`Profile '${profileName}' (${profile_.cli}) selected, but this shell was not updated.`);
      console.error('Enable the shell wrapper once so `aimux use` switches in place:');
      console.error('');
      console.error(`  echo 'eval "$(aimux shell-init)"' >> ~/.${shell === 'fish' ? 'config/fish/config.fish' : `${shell}rc`}`);
      console.error('');
      console.error('Or switch just this once with:');
      console.error(shell === 'fish'
        ? `  eval (aimux use ${profileName} --export --shell fish | string collect)`
        : `  eval "$(aimux use ${profileName} --export)"`);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('shell-init')
  .helpGroup('Setup:')
  .description('Print the shell function enabling `aimux use` (add to your rc: eval "$(aimux shell-init)")')
  .option('--shell <shell>', 'Target shell: bash, zsh, or fish')
  .action((options: { shell?: string }) => {
    try {
      console.log(renderShellInit(parseShell(options.shell, process.env.SHELL)));
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('migrate')
  .helpGroup('Maintenance:')
  .description('Migration utilities')
  .addCommand(
    new Command('isolate')
      .description('Convert per-profile jobs/daemon/projects symlinks into real private dirs so each profile gets its own supervisor + sessions (one-time, safe — no data is deleted)')
      .option('--dry-run', 'Show what would change without touching the filesystem')
      .action(async (options: { dryRun?: boolean }) => {
        try {
          const config = requireConfig();
          const { isolateProfile } = await import('./core/migration.js');
          const { lstatSync, existsSync } = await import('node:fs');
          const { join } = await import('node:path');

          const nonSource = Object.entries(config.profiles).filter(([, p]) => !p.is_source);
          if (nonSource.length === 0) {
            console.log('No non-source profiles to isolate.');
            return;
          }

          let totalUnlinked = 0;
          for (const [name, profile] of nonSource) {
            if (options.dryRun) {
              const profilePath = expandHome(profile.path);
              const wouldUnlink: string[] = [];
              for (const element of config.private) {
                const target = join(profilePath, element);
                try {
                  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
                    wouldUnlink.push(element);
                  }
                } catch {
                  // ignore
                }
              }
              if (wouldUnlink.length === 0) {
                console.log(`✓ ${name}: already isolated`);
              } else {
                console.log(`• ${name}: would convert ${wouldUnlink.length} symlink(s): ${wouldUnlink.join(', ')}`);
                totalUnlinked += wouldUnlink.length;
              }
              continue;
            }

            const result = isolateProfile(config, name);
            if (result.unlinkedSymlinks.length === 0) {
              console.log(`✓ ${name}: already isolated`);
            } else {
              totalUnlinked += result.unlinkedSymlinks.length;
              console.log(`✓ ${name}: converted ${result.unlinkedSymlinks.join(', ')} to private dirs`);
            }
          }

          // Persist the merged private list so future syncs respect it.
          if (!options.dryRun) {
            saveConfig(config);
          }

          if (totalUnlinked === 0) {
            console.log('\nAll profiles already isolated.');
          } else {
            console.log(`\nDone. ${totalUnlinked} symlink(s) converted. Each non-source profile now has its own supervisor and sessions.`);
            console.log('Existing sessions in the source profile (~/.claude/jobs/) remain accessible from the source profile only.');
          }
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      }),
  )
  .addCommand(
    new Command('share-projects')
      .description('Re-share <profile>/projects/ with the source so interactive session transcripts work across profiles (resume the same session from another subscription when limits hit). Earlier 0.3.0 migrate isolate over-isolated projects/ — this reverts that subset.')
      .action(async () => {
        try {
          const config = requireConfig();
          const { shareProjectsForAllProfiles } = await import('./core/migration.js');
          const result = shareProjectsForAllProfiles(config);
          let symlinked = 0;
          let conflicts = 0;
          for (const r of result.perProfile) {
            if (r.status === 'symlinked') {
              symlinked++;
              console.log(`✓ ${r.profile}: projects/ re-symlinked to source`);
            } else if (r.status === 'already-shared') {
              console.log(`• ${r.profile}: already shared`);
            } else if (r.status === 'skipped-missing-source') {
              console.log(`⚠ ${r.profile}: source projects/ missing — skipped`);
            } else if (r.status === 'skipped-non-empty') {
              conflicts++;
              console.log(`⚠ ${r.profile}: projects/ is non-empty (${r.contents?.length ?? 0} entries) — skipped to avoid losing data`);
              console.log(`  Manual: merge contents into ${expandHome(config.shared_source)}/projects/ then remove ${expandHome(config.profiles[r.profile].path)}/projects/ and re-run.`);
            }
          }
          console.log(
            `\nDone. ${symlinked} profile(s) re-shared.` +
            (conflicts > 0 ? ` ${conflicts} need manual merge.` : ''),
          );
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      }),
  );

program
  .command('agents')
  .helpGroup('Everyday:')
  .description('Multi-profile agent view — manage claude background sessions across all profiles')
  .action(async () => {
    try {
      const config = requireConfig();
      // Warn once at startup if any non-source profile still has its
      // session-state dirs symlinked to the source — without isolation
      // every profile shares the same sessions.
      const { lstatSync, existsSync } = await import('node:fs');
      const { join } = await import('node:path');
      const sharedProfiles: string[] = [];
      for (const [pname, pcfg] of Object.entries(config.profiles)) {
        if (pcfg.is_source) continue;
        const ppath = expandHome(pcfg.path);
        for (const element of ['jobs', 'daemon']) {
          const target = join(ppath, element);
          try {
            if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
              sharedProfiles.push(pname);
              break;
            }
          } catch {
            // ignore per-profile errors
          }
        }
      }
      if (sharedProfiles.length > 0) {
        console.error(
          `\x1b[33m⚠ Profiles still share sessions with the source: ${sharedProfiles.join(', ')}\n` +
          `  Run \`aimux migrate isolate\` so each profile gets its own supervisor.\n\x1b[0m`,
        );
      }

      const { render } = await import('ink');
      const { AgentsView } = await import('./components/AgentsView.js');
      const { resumeSession } = await import('./core/sessionActions.js');
      const { recordSessionUsage } = await import('./core/sessionHistory.js');

      type PendingAction =
        | { type: 'exit' }
        | { type: 'attach'; profile: string; sessionId: string; cwd: string; live: boolean; cli: string };

      const { existsSync: existsSyncFn } = await import('node:fs');

      let running = true;
      while (running) {
        const actionRef: { value: PendingAction } = { value: { type: 'exit' } };

        const { waitUntilExit, unmount } = render(
          <AgentsView
            config={config}
            onAction={(action) => {
              actionRef.value = action;
            }}
          />
        );
        await waitUntilExit();
        unmount();

        const action = actionRef.value;
        switch (action.type) {
          case 'exit':
            running = false;
            break;
          case 'attach': {
            // Cross-CLI attach (e.g. a claude session under a codex profile) is NOT a
            // native resume — the transcripts are mutually unreadable. That is the
            // summary-handoff path (`aimux handoff`), shipped separately. Guard it here.
            const targetCli = getProfile(config, action.profile).cli;
            if (targetCli !== action.cli) {
              console.error(
                `Cannot resume a ${action.cli} session under a ${targetCli} profile — ` +
                `cross-CLI continuation uses summary handoff (coming via 'aimux handoff'). ` +
                `Attach via a ${action.cli} profile instead.`,
              );
              break;
            }
            // Same as `aimux run <profile> --resume <id>`: resume the shared
            // transcript under the chosen profile. A live session needs
            // --fork-session (claude refuses to resume a running one otherwise).
            const cwd = action.cwd && existsSyncFn(action.cwd) ? action.cwd : undefined;
            const code = await resumeSession(config, action.profile, action.sessionId, {
              cwd,
              forkSession: action.live,
            });
            recordSessionUsage(action.sessionId, action.profile);
            if (code !== 0) console.error(`Resume exited with code ${code}`);
            break;
          }
        }
      }
      process.exit(0);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('mod')
  .helpGroup('Setup:')
  .description('The aimux band in Claude Code: every subscription\'s usage above the prompt, a warning before this one runs out')
  .addCommand(
    new Command('on')
      .description('Show it in every Claude session, not only in the ones aimux run starts')
      .action(() => {
        try {
          const config = requireConfig();
          setModEverywhere(config, true, MOD_DIR);
          console.log('✓ The aimux band now loads in every Claude session: new ones, and open ones once restarted.');
          console.log(`  It is named in ${join(expandHome(config.shared_source), 'settings.json')} (env CLAUDE_CODE_PLUGIN_DIRS). Undo: aimux mod off`);
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      }),
  )
  .addCommand(
    new Command('off')
      .description('Show it only in the sessions aimux run starts')
      .action(() => {
        try {
          const config = requireConfig();
          setModEverywhere(config, false, MOD_DIR);
          console.log('✓ The aimux band loads only in the sessions aimux run starts again.');
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      }),
  );

program
  .command('profile')
  .helpGroup('Setup:')
  .description('Manage profiles')
  .addCommand(
    new Command('order')
      .argument('[profiles...]', 'Subscriptions in the order to spend them')
      .option('--clear', 'Forget the order: a move goes to the subscription with the most room')
      .description('Set the order subscriptions are spent in: a move goes to the first with room, the next only once it runs out')
      .action((names: string[], options: { clear?: boolean }) => {
        try {
          const config = requireConfig();
          if (options.clear) {
            delete config.spend_order;
            saveConfig(config);
            console.log('✓ Spend order cleared: a move goes to the subscription with the most room');
            return;
          }

          if (names.length === 0) {
            console.log(config.spend_order?.length
              ? `Spend order: ${config.spend_order.join(' → ')}`
              : 'No spend order: a move goes to the subscription with the most room. Set one: aimux profile order <first> <second> …');
            return;
          }

          const order = names.map((n) => resolveProfile(config, n));
          const other = order.find((n) => (config.profiles[n].cli ?? 'claude') !== 'claude');
          if (other) throw new Error(`'${other}' is a ${config.profiles[other].cli} profile: the order is for claude subscriptions, which a session moves between`);
          if (new Set(order).size !== order.length) throw new Error('A profile is named twice');

          config.spend_order = order;
          saveConfig(config);
          console.log(`✓ Spend order: ${order.join(' → ')}`);
          console.log('  A session that runs out moves to the first of these with room; aimux offers to move back once an earlier one has room again.');
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  )
  .addCommand(
    new Command('add')
      .argument('<name>', 'Profile name')
      .option('--no-auth', 'Skip authentication')
      .option('-m, --model <model>', 'Default model for this profile')
      .option('--fallback-model <model>', 'Fallback model when the primary is overloaded/unavailable')
      .option('--api', 'Configure a 3rd-party API endpoint instead of a Claude subscription')
      .option('--provider <name>', 'Anthropic-compatible provider preset (deepseek, kimi, glm, qwen, minimax, mimo)')
      .option('--token [token]', 'Log in with a `claude setup-token` token (asked for hidden, or read from a pipe)')
      .option('--cli <cli>', 'CLI for this profile (claude, codex, …)', 'claude')
      .description('Add a new profile')
      .action(async (name: string, options: { auth: boolean; model?: string; fallbackModel?: string; api?: boolean; provider?: string; token?: boolean | string; cli?: string }) => {
        try {
          const config = requireConfig();

          // Reject a duplicate name up front so the user isn't asked to type a
          // token blind only to hit "already exists" after the prompts.
          if (config.profiles[name]) {
            throw new Error(`Profile '${name}' already exists`);
          }

          if (typeof options.token === 'string') throw new Error(TYPED_TOKEN_ERROR);
          if (options.token) {
            const conflict = setupTokenAddError(options);
            if (conflict) throw new Error(conflict);
          }

          // Collect credentials BEFORE mutating config/disk so a Ctrl+C
          // mid-prompt leaves no half-created profile behind.
          let apiVars: Record<string, string> | undefined;
          let tokenVars: Record<string, string> | undefined;
          if (options.token) {
            tokenVars = await collectSetupToken({ make: tokenMaker(name, { cli: 'claude', path: '' }, '') });
          } else if (options.provider) {
            // Provider presets are Anthropic-compatible endpoints — they run on the claude
            // CLI. A non-claude --cli would ignore the ANTHROPIC_* env entirely.
            if ((options.cli ?? 'claude') !== 'claude') {
              throw new Error(`--provider works only with the claude CLI, not --cli ${options.cli}`);
            }
            const preset = PROVIDER_PRESETS[options.provider.toLowerCase()];
            if (!preset) {
              throw new Error(
                `Unknown provider '${options.provider}'. Available: ${Object.keys(PROVIDER_PRESETS).join(', ')}`,
              );
            }
            console.log(`Configure ${preset.label} (${preset.baseUrl}) — enter your API token:`);
            apiVars = await collectProviderCredentials(preset);
          } else if (options.api) {
            console.log('Configure API endpoint (leave blank to use default):');
            apiVars = await collectApiCredentials();
          }

          const updated = addProfile(config, name, { cli: options.cli, model: options.model, fallbackModel: options.fallbackModel });
          saveConfig(updated);
          const profilePath = ensureProfileDir(updated, name);
          const sync = syncProfile(updated, name);
          console.log(`✓ Profile '${name}' created`);
          if (sync.created.length > 0) {
            console.log(`  ${sync.created.length} symlinks created`);
          }
          if (sync.conflicts.length > 0) {
            console.log(`  conflicts left unchanged: ${sync.conflicts.join(', ')}`);
          }

          // Every claude profile needs the onboarding flag, not just API ones: without it
          // `aimux run` opens claude's first-run wizard (account step included), which
          // looks like the login was lost even though `aimux auth login` succeeded.
          const isClaudeProfile = (options.cli ?? 'claude') === 'claude';
          if (isClaudeProfile && seedClaudeOnboarding(profilePath)) {
            console.log('  Seeded .claude.json (skips Claude Code onboarding)');
          }

          if (tokenVars) {
            writeProfileDotEnv(profilePath, tokenVars);
            console.log(`  Token saved to ${join(profilePath, '.env')} as ${SETUP_TOKEN_ENV} (chmod 600)`);
            console.log(`  Run: aimux run ${name}   or switch a shell to it: aimux use ${name}`);
          } else if (apiVars) {
            writeProfileDotEnv(profilePath, apiVars);
            console.log(`  Credentials saved to ${join(profilePath, '.env')} (chmod 600)`);
            console.log(`  Run: aimux run ${name}`);
          } else if (!options.auth) {
            console.log('  Auth skipped (--no-auth). Run: aimux auth login ' + name);
          } else {
            console.log('  Run: aimux auth login ' + name);
          }
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  )
  .addCommand(
    new Command('list')
      .description('List all profiles')
      .option('--no-limits', 'Skip the live 5h/7d rate-limit probe (no network request)')
      .action(async (options: { limits: boolean }) => {
        const { render } = await import('ink');
        const { StatusView } = await import('./components/StatusView.js');
        const config = requireConfig();
        render(<StatusView config={config} limits={await probeRateLimits(config, options.limits)} />);
      })
  )
  .addCommand(
    new Command('update')
      .argument('<name>', 'Profile name')
      .option('-m, --model <model>', 'Set default model')
      .option('--fallback-model <model>', 'Set fallback model (used when primary is overloaded/unavailable)')
      .option('--unset-model', 'Remove the default model, so the CLI picks its own (newest) default')
      .option('--unset-fallback-model', 'Remove the fallback model')
      .option('--cli <cli>', 'Set CLI command')
      .option('-e, --env <KEY=VALUE>', 'Set an env var in the profile .env file (repeatable)', collectRepeatable, [])
      .option('--unset-env <KEY>', 'Remove an env var from the profile .env file (repeatable)', collectRepeatable, [])
      .option('--token [token]', 'Set or replace the profile\'s `claude setup-token` token (asked for hidden, or read from a pipe)')
      .description('Update profile settings')
      .action(async (name: string, options: { model?: string; unsetModel?: boolean; fallbackModel?: string; unsetFallbackModel?: boolean; cli?: string; env: string[]; unsetEnv: string[]; token?: boolean | string }) => {
        try {
          const config = requireConfig();
          const resolved = resolveProfile(config, name);
          const profile = config.profiles[resolved];

          // Asked for before anything is saved, so a bad paste or Ctrl+C changes nothing.
          if (typeof options.token === 'string') throw new Error(TYPED_TOKEN_ERROR);
          if (options.token) {
            const conflict = setupTokenUpdateError(resolved, profile, options);
            if (conflict) throw new Error(conflict);
            const make = tokenMaker(resolved, profile, expandHome(profile.path));
            const token = (await collectSetupToken({ make }))[SETUP_TOKEN_ENV];
            options.env = [...options.env, `${SETUP_TOKEN_ENV}=${token}`];
          }

          if (options.model) profile.model = options.model;
          if (options.fallbackModel) profile.fallback_model = options.fallbackModel;
          if (options.unsetModel) delete profile.model;
          if (options.unsetFallbackModel) delete profile.fallback_model;
          if (options.cli) profile.cli = options.cli;
          config.profiles[resolved] = profile;
          saveConfig(config);

          let envChange: { set: string[]; unset: string[] } | undefined;
          if (options.env.length > 0 || options.unsetEnv.length > 0) {
            envChange = mergeProfileDotEnv(expandHome(profile.path), options.env, options.unsetEnv);
          }

          console.log(`✓ Profile '${resolved}' updated`);
          if (options.model) console.log(`  model: ${options.model}`);
          if (options.fallbackModel) console.log(`  fallback model: ${options.fallbackModel}`);
          if (options.unsetFallbackModel) console.log('  fallback model removed');
          if (options.cli) console.log(`  cli: ${options.cli}`);
          if (envChange?.set.length) console.log(`  .env set: ${envChange.set.join(', ')}`);
          if (envChange?.unset.length) console.log(`  .env unset: ${envChange.unset.join(', ')}`);
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  )
  .addCommand(
    new Command('remove')
      .argument('<name>', 'Profile name')
      .option('--keep-dir', 'Keep profile directory on disk')
      .option('-y, --yes', 'Skip the deletion confirmation prompt')
      .description('Remove a profile')
      .action(async (name: string, options: { keepDir?: boolean; yes?: boolean }) => {
        try {
          let config = requireConfig();
          const resolved = resolveProfile(config, name);
          const profilePath = expandHome(config.profiles[resolved].path);
          // An agy profile's dir sits inside its stand-in home, full of links to the real
          // one; left behind, a profile made later under this name would inherit them.
          const homeDir = adapterFor(config.profiles[resolved].cli).homeDir;
          const standIn = homeDir ? standInHome(profilePath, homeDir) : '';
          const fullPath = standIn.startsWith(getProfilesDir() + sep) ? standIn : profilePath;

          // Deleting the directory wipes that profile's credentials and is
          // irreversible; with prefix-matched names a typo could target the wrong
          // profile. Confirm before destroying anything, and never delete silently
          // in a non-interactive shell.
          if (!options.keepDir && !options.yes) {
            if (!process.stdin.isTTY) {
              console.error(`Refusing to delete '${resolved}' and its directory (${fullPath}) without confirmation. Re-run with --yes, or --keep-dir to keep the files.`);
              process.exit(1);
            }
            const ok = await confirm(`Delete profile '${resolved}' and its directory ${fullPath}? [y/N] `);
            if (!ok) { console.log('Aborted — nothing was removed.'); return; }
          }

          config = removeProfile(config, resolved);
          saveConfig(config);
          if (!options.keepDir) {
            rmSync(fullPath, { recursive: true, force: true });
            console.log(`✓ Profile '${resolved}' removed (directory deleted)`);
          } else {
            console.log(`✓ Profile '${resolved}' removed (directory kept)`);
          }
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  )
  .addCommand(
    new Command('clone')
      .argument('<source>', 'Source profile to clone')
      .argument('<name>', 'New profile name')
      .option('-m, --model <model>', 'Override model for new profile')
      .description('Clone a profile with its private files')
      .action((source: string, name: string, options: { model?: string }) => {
        try {
          let config = requireConfig();
          const resolvedSrc = resolveProfile(config, source);
          const srcProfile = config.profiles[resolvedSrc];
          if (config.profiles[name]) {
            console.error(`Profile '${name}' already exists`);
            process.exit(1);
          }

          config = addProfile(config, name, {
            cli: srcProfile.cli,
            model: options.model ?? srcProfile.model,
            fallbackModel: srcProfile.fallback_model,
          });
          saveConfig(config);

          const newDir = expandHome(config.profiles[name].path);
          mkdirSync(newDir, { recursive: true });

          const srcDir = expandHome(srcProfile.path);
          for (const item of config.private) {
            const srcPath = join(srcDir, item);
            if (existsSync(srcPath)) {
              cpSync(srcPath, join(newDir, item), { recursive: true });
            }
          }

          const sync = syncProfile(config, name);
          console.log(`✓ Profile '${name}' cloned from '${source}'`);
          console.log(`  ${sync.created.length} symlinks, ${config.private.filter(p => existsSync(join(newDir, p))).length} private files copied`);
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  );

program
  .command('rebuild')
  .helpGroup('Maintenance:')
  .description('Rebuild symlinks for all profiles and surface local conflicts')
  .argument('[profile]', 'Specific profile to rebuild')
  .action((profile?: string) => {
    try {
      const config = requireConfig();
      if (profile) {
        const resolved = resolveProfile(config, profile);
        const result = syncProfile(config, resolved);
        console.log(`Profile '${resolved}':`);
        console.log(`  created: ${result.created.length}, skipped: ${result.skipped.length}, repaired: ${result.repaired.length}, conflicts: ${result.conflicts.length}, private: ${result.private.length}`);
      } else {
        const results = syncAllProfiles(config);
        for (const [name, result] of results) {
          const src = config.profiles[name]?.is_source ? ' (source)' : '';
          console.log(`${name}${src}: created=${result.created.length} skipped=${result.skipped.length} repaired=${result.repaired.length} conflicts=${result.conflicts.length}`);
        }
        console.log(`\n✓ Rebuilt ${results.size} profiles`);
      }
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('handoff <sessionId>')
  .helpGroup('Everyday:')
  .description('Continue a session under another profile/CLI via summary handoff')
  .requiredOption('--to <profile>', 'Target profile to continue the session under')
  .action(async (sessionId: string, options: { to: string }) => {
    try {
      const config = requireConfig();
      const toProfile = resolveProfile(config, options.to);
      const { handoffSession } = await import('./core/handoff.js');
      console.log(`Summarizing session '${sessionId}' and handing off to '${toProfile}'…`);
      const res = await handoffSession(config, sessionId, toProfile);
      if (res.exitCode !== 0) console.error(`Handoff target exited with code ${res.exitCode}`);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('doctor')
  .helpGroup('Maintenance:')
  .description('Health check — find broken symlinks, missing shared entries, and local conflicts')
  .action(() => {
    try {
      const config = requireConfig();
      const reports = checkAllProfiles(config);
      let healthy = true;

      for (const [name, report] of reports) {
        const src = config.profiles[name]?.is_source ? ' (source)' : '';
        const issues = report.broken.length + report.missing.length + report.orphaned.length + report.conflicts.length;

        if (issues === 0) {
          console.log(`✓ ${name}${src}: ${report.valid.length} valid`);
        } else {
          healthy = false;
          console.log(`✗ ${name}${src}:`);
          if (report.broken.length > 0) console.log(`    broken: ${report.broken.join(', ')}`);
          if (report.missing.length > 0) console.log(`    missing: ${report.missing.join(', ')}`);
          if (report.conflicts.length > 0) console.log(`    conflicts: ${report.conflicts.join(', ')}`);
          if (report.orphaned.length > 0) console.log(`    orphaned: ${report.orphaned.join(', ')}`);
        }
      }

      // Not a symlink issue, so it doesn't fail the check — but an older claude makes
      // aimux leave a lapsed login alone instead of renewing it.
      const claude = claudeVersion();
      if (Object.values(config.profiles).some((p) => p.cli === 'claude') && claude && !versionAtLeast(claude, RENEW_MIN_CLAUDE)) {
        console.log(`\n⚠ claude ${claude} is older than ${RENEW_MIN_CLAUDE}: aimux won't renew a lapsed login. Update with: claude update`);
      }

      // Not a fault either: a folder no profile uses, often with an old login in it.
      const leftovers = leftoverProfileDirs(config);
      if (leftovers.length > 0) {
        console.log(`\n⚠ ${leftovers.length === 1 ? 'A folder' : 'Folders'} in ~/.aimux/profiles no profile uses (an old login may still be in it):`);
        for (const dir of leftovers) console.log(`    rm -rf ${posixQuote(dir)}`);
      }

      // `aimux mod on`: the settings name a link; with nothing behind it no session gets the band.
      if (modIsOn(config) && !existsSync(join(modLink(), '.claude-plugin', 'plugin.json'))) {
        console.log(`\n⚠ The settings load the aimux band from ${modLink()}, but no mod is there. Fix: aimux mod on`);
      }

      if (healthy) {
        console.log('\n✓ All profiles healthy');
      } else {
        console.log('\nRun "aimux rebuild" to fix symlink issues');
        process.exit(1);
      }
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

program
  .command('auth')
  .helpGroup('Setup:')
  .description('Manage authentication')
  .addCommand(
    new Command('login')
      .argument('<profile>', 'Profile to authenticate')
      .description('Launch auth flow for a profile')
      .action((profile: string) => {
        try {
          const config = requireConfig();
          const resolved = resolveProfile(config, profile);
          const p = getProfile(config, resolved);
          const adapter = adapterFor(p.cli);
          const profilePath = expandHome(p.path);
          const env: Record<string, string> = loadProfileEnv(p, profilePath);
          // claude takes the token ahead of any stored login, so a browser login here
          // would be saved and never used.
          if (profileSetupToken(p, profilePath)) {
            throw new Error(`'${resolved}' logs in with a setup-token. To replace it: aimux auth setup-token ${resolved}. For a browser login instead, drop it first: aimux profile update ${resolved} --unset-env ${SETUP_TOKEN_ENV}`);
          }
          Object.assign(env, adapter.configDirEnv(profilePath, p.is_source === true));
          const permWarning = checkDotenvPermissions(profilePath);
          if (permWarning) {
            console.error(`\x1b[33m⚠ ${permWarning}\x1b[0m`);
          }
          console.log(`Launching auth for profile '${resolved}'...`);
          const result = spawnSync(p.cli, adapter.authArgs(), {
            stdio: 'inherit',
            env: { ...baseEnvFor(p, profilePath), ...env },
          });
          if (result.error) {
            throw new Error(`Failed to launch ${p.cli}: ${result.error.message}`);
          }
          const hasAuth = existsSync(join(profilePath, adapter.credentialsFile()));
          if (hasAuth) {
            // Self-heal profiles created before the seed existed: without the onboarding
            // flag the next `aimux run` opens claude's first-run wizard and asks for an
            // account again, right after this login succeeded.
            if (p.cli === 'claude') seedClaudeOnboarding(profilePath);
            console.log(`✓ Profile '${resolved}' authenticated`);
          } else if (adapter.homeDir) {
            // agy writes its login to a file only where the system has no keychain (WSL, a
            // headless Linux). Elsewhere the login lands in the keychain, which every agy
            // profile of this user shares: the stand-in home can't keep it apart.
            console.log(`⚠ No login file appeared in '${resolved}'. If ${p.cli} signed you in, it kept the login in the system keychain`
              + ' (Windows Credential Manager, macOS Keychain, Linux Secret Service), which every agy profile of this user shares:'
              + ' signing in or out here does the same for your usual agy.');
          }
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  )
  .addCommand(
    new Command('setup-token')
      .argument('<profile>', 'Profile to log in with a long-lived token')
      .description('Make a `claude setup-token` token and save it to the profile (a piped token is saved as it is)')
      .action(async (profile: string) => {
        try {
          const config = requireConfig();
          const resolved = resolveProfile(config, profile);
          const p = getProfile(config, resolved);
          const conflict = setupTokenUpdateError(resolved, p, {});
          if (conflict) throw new Error(conflict);

          const profilePath = expandHome(p.path);
          const token = (await collectSetupToken({ make: tokenMaker(resolved, p, profilePath), makeFirst: true }))[SETUP_TOKEN_ENV];

          mkdirSync(profilePath, { recursive: true });
          mergeProfileDotEnv(profilePath, [`${SETUP_TOKEN_ENV}=${token}`], []);
          seedClaudeOnboarding(profilePath);
          console.log(`✓ '${resolved}' logs in with the token now. Saved to ${join(profilePath, '.env')} as ${SETUP_TOKEN_ENV} (chmod 600)`);
          console.log(`  Run: aimux run ${resolved}`);
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  )
  .addCommand(
    new Command('status')
      .description('Show auth status for all profiles')
      .action(() => {
        try {
          const config = requireConfig();

          for (const [name, profile] of Object.entries(config.profiles)) {
            const pPath = expandHome(profile.path);
            const tag = profile.is_source ? ' (source)' : '';
            const credFile = adapterFor(profile.cli).credentialsFile();
            // The credential file is the auth signal; claude has extra state files worth surfacing.
            const authFiles = profile.cli === 'claude'
              ? [credFile, '.claude.json', 'policy-limits.json', 'mcp-needs-auth-cache.json', 'remote-settings.json']
              : [credFile];
            console.log(`${name} [${profile.cli}]${tag}:`);
            // claude takes this ahead of any credentials file below.
            if (profileSetupToken(profile, pPath)) console.log(`  ✓ .env ${SETUP_TOKEN_ENV} (setup-token, used ahead of any file below)`);
            for (const file of authFiles) {
              const exists = existsSync(join(pPath, file));
              console.log(`  ${exists ? '✓' : '✗'} ${file}`);
            }
          }
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      })
  );

program
  .command('completions')
  .helpGroup('Setup:')
  .argument('<shell>', 'Shell type: bash, zsh, or fish')
  .description('Generate shell completion script')
  .action((shell: string) => {
    const config = loadConfig();
    const profiles = config ? Object.keys(config.profiles).join(' ') : '';

    if (shell === 'bash') {
      console.log(`_aimux() {
  local cur prev commands
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  commands="init run split status usage profile rebuild doctor auth logs prompt-indicator prompt completions"

  case "\${prev}" in
    run|auth)
      COMPREPLY=( $(compgen -W "${profiles}" -- "\${cur}") )
      return 0;;
    profile)
      COMPREPLY=( $(compgen -W "add list update remove clone" -- "\${cur}") )
      return 0;;
    aimux)
      COMPREPLY=( $(compgen -W "\${commands}" -- "\${cur}") )
      return 0;;
  esac
}
complete -F _aimux aimux
# Add to ~/.bashrc: eval "$(aimux completions bash)"`);
    } else if (shell === 'zsh') {
      console.log(`#compdef aimux
_aimux() {
  local -a commands profiles
  commands=(init run split status usage profile rebuild doctor auth logs prompt-indicator prompt completions)
  profiles=(${profiles})

  _arguments '1:command:($commands)' '*::arg:->args'

  case $state in
    args)
      case \${words[1]} in
        run) _arguments '1:profile:($profiles)';;
        profile) _arguments '1:action:(add list update remove clone)';;
        auth) _arguments '1:action:(login status)' '2:profile:($profiles)';;
      esac;;
  esac
}
_aimux
# Add to ~/.zshrc: eval "$(aimux completions zsh)"`);
    } else if (shell === 'fish') {
      console.log(`complete -c aimux -n '__fish_use_subcommand' -a 'init run split status usage profile rebuild doctor auth logs prompt-indicator prompt completions'
complete -c aimux -n '__fish_seen_subcommand_from run' -a '${profiles}'
complete -c aimux -n '__fish_seen_subcommand_from profile' -a 'add list update remove clone'
complete -c aimux -n '__fish_seen_subcommand_from auth' -a 'login status'
# Add to config.fish: aimux completions fish | source`);
    } else {
      console.error(`Unknown shell: ${shell}. Supported: bash, zsh, fish`);
      process.exit(1);
    }
  });

program
  .command('setup-shell')
  .helpGroup('Setup:')
  .description('Install shell completions into your shell config')
  .action(async () => {
    const home = (await import('node:os')).homedir();
    const shell = process.env.SHELL ?? '/bin/bash';
    const shellType = shell.includes('fish')
      ? 'fish'
      : shell.includes('zsh')
        ? 'zsh'
        : 'bash';
    const line = shellType === 'fish'
      ? '\naimux completions fish | source'
      : `\neval "$(aimux completions ${shellType})"`;

    const rcFile = shellType === 'fish'
      ? join(home, '.config', 'fish', 'config.fish')
      : shellType === 'zsh'
        ? join(home, '.zshrc')
        : join(home, '.bashrc');
    mkdirSync(dirname(rcFile), { recursive: true });

    const existing = existsSync(rcFile) ? readFileSync(rcFile, 'utf-8') : '';
    if (existing.includes('aimux completions')) {
      console.log(`✓ Completions already in ${rcFile}`);
    } else {
      appendFileSync(rcFile, `\n# aimux — AI workspace orchestrator${line}\n`);
      console.log(`✓ Completions added to ${rcFile}`);
    }

    console.log(`\nReload with: source ${rcFile}`);
  });

program
  .command('prompt-indicator')
  .helpGroup('Setup:')
  .alias('prompt')
  .description('Print the active profile name (for zsh/bash/Starship prompt)')
  .option('-f, --format <pattern>', 'Format pattern (e.g. "[aimux: %s]"). If omitted, outputs raw profile name.')
  .action((options: { format?: string }) => {
    try {
      const active = process.env.AIMUX_PROFILE || loadActiveProfile();
      if (!active) return;
      if (options.format) {
        // replaceAll + function replacer: substitutes EVERY `%s`, and the profile name is
        // inserted literally (a bare `replace` would treat `$&`/`` $` `` in a name as
        // replacement patterns).
        console.log(options.format.replaceAll('%s', () => active));
      } else {
        console.log(active);
      }
    } catch {
      // fail silently so shell prompts do not break/spew errors
    }
  });

program
  .command('logs [session]')
  .helpGroup('Everyday:')
  .description('View and grep chat transcripts of a session')
  .option('--last', 'View logs of the most recent session')
  .option('-g, --grep <query>', 'Filter transcript lines matching the query')
  .action(async (session: string | undefined, options: { last?: boolean; grep?: string }) => {
    try {
      const config = requireConfig();
      if (!session && !options.last) {
        console.error('Error: Please specify a session ID or use --last');
        process.exit(1);
      }

      const { unifyAllSessions } = await import('./core/unifiedSessions.js');
      const { readTranscript } = await import('./core/handoff.js');
      const { formatTranscript } = await import('./core/index.js');

      const all = unifyAllSessions(config, { windowDays: Infinity });
      let target: any;
      if (options.last) {
        target = all[0];
      } else {
        target = all.find(s => s.sessionId === session || s.short === session);
      }

      if (!target) {
        console.error(`Error: Session '${session || 'last'}' not found`);
        process.exit(1);
      }

      const raw = await readTranscript(config, target);
      if (!raw) {
        console.error('Error: No transcript log found for this session');
        process.exit(1);
      }

      const formatted = formatTranscript(raw, {
        color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
      });

      if (options.grep) {
        const query = options.grep.toLowerCase();
        const matches = formatted.filter(f => f.toLowerCase().includes(query));
        if (matches.length === 0) {
          console.log('(No matching lines found)');
        } else {
          console.log(matches.join('\n\n'));
        }
      } else {
        console.log(formatted.join('\n\n'));
      }
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  });

// `help [command]` joins the everyday group instead of trailing alone under "Commands:".
program.commandsGroup('Everyday:').helpCommand(true);

program.parse();



