import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { looksLikeSubcommand } from '../subcommand.js';
import type { CliAdapter } from './types.js';

// Codex keeps creds/state in many top-level files (auth.json, config.toml, logs, sqlite
// DBs, …). Sharing is an ALLOWLIST, not a denylist — new codex state files are never
// accidentally shared. We share:
//   - knowledge: skills, rules, memories
//   - session transcripts: sessions/ + session_index.jsonl — the codex analogue of
//     claude's shared projects/. Sharing them is what lets you switch codex
//     subscriptions and `codex resume` the SAME session under another profile.
// Settings + plugins are shared via the config OVERLAY (see extraLinks/globalArgs):
// `config.toml` itself stays PRIVATE (codex churns it with trust-levels/runtime state),
// but a symlinked `aimux.config.toml` overlay carries the source's
// model/features/[plugins]/[marketplaces] when layered via `-p aimux`. Settings changed
// from inside a session land in that layer — through the link, in the source's own
// config.toml, where every profile sees them; trust levels still go to the private file.
const CODEX_SHARED_ENTRIES = new Set(['skills', 'rules', 'memories', 'sessions', 'session_index.jsonl']);

// codex 0.14x moved the session/resume index out of session_index.jsonl into a SQLite DB
// (`state_<N>.sqlite`, schema-versioned; the picker reads its `threads` table). Share it
// too, or `aimux run <codex> resume` shows an empty/stale list while plain `codex resume`
// (reading the source DB) shows everything. The `-wal`/`-shm` sidecars are NOT shared:
// SQLite recreates them next to the symlink's resolved (source) path on its own.
function isSessionStateDb(entry: string): boolean {
  return /^state_\d+\.sqlite$/.test(entry);
}

/** Entries of a directory that may not exist — codex 0.14x has no `sqlite/`. */
function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// The overlay profile name: codex layers `$CODEX_HOME/<name>.config.toml` on top of the
// base config when invoked with `-p <name>`.
const OVERLAY_PROFILE = 'aimux';

/** The installed codex's version (`0.160.0`), read once; null when codex cannot be asked.
 *  A field, so tests can stand in for the machine's codex. */
let installed: string | null | undefined;
export const codexProbe = {
  version(): string | null {
    if (installed === undefined) {
      const out = spawnSync('codex', ['--version'], { encoding: 'utf-8', timeout: 5000 }).stdout ?? '';
      installed = /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
    }
    return installed;
  },
};

/**
 * Whether to pass `--no-daemon`. With `-p`, codex cannot use its shared background
 * server ("--profile requires embedded mode") and says so at every start; asking for
 * embedded mode outright keeps it quiet. Embedded is also the right mode here: the
 * server is one per CODEX_HOME with its environment frozen at start, and only backs
 * `codex agents` and remote control. The flag exists from codex 0.156.0 and only on
 * the interactive TUI, `resume` and `fork` — an older codex rejects it.
 */
function wantsNoDaemon(firstArg: string | undefined): boolean {
  const isTui = !firstArg || firstArg.startsWith('-') || firstArg === 'resume' || firstArg === 'fork';
  if (!isTui) return false;

  const [major, minor] = (codexProbe.version() ?? '0.0.0').split('.').map(Number);
  return major > 0 || minor >= 156;
}

// Codex subcommands that accept `-p` (runtime). Management subcommands (plugin, doctor,
// login, logout, update, completion) reject it, so the overlay is skipped for them, and so
// do `agents` and `cloud` (codex 0.169).
const CODEX_RUNTIME_SUBCOMMANDS = new Set([
  'exec', 'review', 'resume', 'archive', 'unarchive', 'fork', 'mcp', 'sandbox', 'queue', 'delete',
]);

function isRuntimeInvocation(firstArg: string | undefined): boolean {
  if (!firstArg) return true; // interactive
  if (firstArg.startsWith('-')) return true; // leading flag → interactive
  return CODEX_RUNTIME_SUBCOMMANDS.has(firstArg);
}

export const codexAdapter: CliAdapter = {
  id: 'codex',

  modelArgs({ model, isSubcommand, userPassedModel }) {
    // Codex takes the model via `-m`; it has no `--fallback-model`, so fallbackModel
    // is intentionally ignored.
    if (!model || isSubcommand || userPassedModel) return [];
    return ['-m', model];
  },

  configDirEnv(profilePath, isSource): Record<string, string> {
    return isSource ? {} : { CODEX_HOME: profilePath };
  },

  isSubcommand(firstArg) {
    return looksLikeSubcommand(firstArg);
  },

  isShared(entry) {
    return CODEX_SHARED_ENTRIES.has(entry) || isSessionStateDb(entry);
  },

  reclaimsFromSource(entry) {
    // The session-index DB is codex-managed state, not user data, and the source is
    // authoritative (its `threads` are backfilled from the shared `sessions/` rollouts).
    // So a profile's stale real copy should be replaced by the source symlink on sync —
    // this migrates existing codex profiles to the shared resume index automatically.
    return isSessionStateDb(entry);
  },

  authArgs() {
    return ['login'];
  },

  credentialsFile() {
    return 'auth.json';
  },

  defaultSource() {
    return '~/.codex';
  },

  resumeArgs(sessionId) {
    // codex resume <uuid>; no fork-on-resume flag. The `-p aimux` overlay is added by the
    // single injection point: globalArgs() (callers prepend it, incl. resumeSession).
    return ['resume', sessionId];
  },

  headlessArgs(prompt, outFile) {
    // codex exec stdout is noisy (header, token counts, echo). --output-last-message
    // writes ONLY the final assistant message, so the summarizer reads a clean result.
    // No `-p aimux` here: headless goes through buildRunParams, whose globalArgs() injects
    // the overlay for the runtime `exec` subcommand — adding it here would double it.
    const head = ['exec'];
    return outFile ? [...head, '--output-last-message', outFile, prompt] : [...head, prompt];
  },

  headlessCaptureToFile: true,

  globalArgs(firstArg) {
    if (!isRuntimeInvocation(firstArg)) return [];

    return wantsNoDaemon(firstArg) ? ['-p', OVERLAY_PROFILE, '--no-daemon'] : ['-p', OVERLAY_PROFILE];
  },

  extraLinks(sourceDir) {
    // Overlay (settings + plugin metadata) + plugin content. config.toml is read via the
    // overlay symlink.
    const links = [
      { link: `${OVERLAY_PROFILE}.config.toml`, target: join(sourceDir, 'config.toml') },
      { link: 'plugins', target: join(sourceDir, 'plugins') },
    ];

    // codex 0.15x is relocating its DBs into `$CODEX_HOME/sqlite/`, one at a time —
    // logs and queues have moved, the resume index has not. Follow it there as well as
    // at the top level (isShared), so the move lands without breaking `resume` again.
    for (const entry of readdirSafe(join(sourceDir, 'sqlite'))) {
      if (isSessionStateDb(entry)) {
        links.push({ link: join('sqlite', entry), target: join(sourceDir, 'sqlite', entry) });
      }
    }

    return links;
  },
};
