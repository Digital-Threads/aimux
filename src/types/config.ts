export interface ProfileConfig {
  cli: string;
  model?: string;
  /** Fallback model tried when the primary is overloaded/unavailable (claude --fallback-model). */
  fallback_model?: string;
  path: string;
  is_source?: boolean;
  /** Non-secret env vars injected into the spawned CLI; overrides `.env` on conflict. */
  env?: Record<string, string>;
}

export interface ProjectBinding {
  pattern: string;
  profile: string;
}

export interface AimuxConfig {
  version: number;
  /** Legacy single source (the claude source-of-truth). Always present for backward
   *  compatibility; equivalent to `shared_sources.claude`. */
  shared_source: string;
  /** Per-CLI source-of-truth dirs, keyed by `cli` (e.g. `claude` → ~/.claude,
   *  `codex` → ~/.codex). Additive; absence falls back to `shared_source`. */
  shared_sources?: Record<string, string>;
  profiles: Record<string, ProfileConfig>;
  private: string[];
  bindings?: ProjectBinding[];
  /** The order subscriptions are spent in: a move goes to the first with room, the next
   *  one only once it runs out. Names no profile has are passed over. */
  spend_order?: string[];
}


export const DEFAULT_PRIVATE_ELEMENTS = [
  '.credentials.json',
  '.env',
  '.claude.json',
  '.last-cleanup',
  'policy-limits.json',
  'mcp-needs-auth-cache.json',
  'remote-settings.json',
  // The account's answers to managed remote settings (Claude Code 2.1.32x).
  'remote-settings-consent.json',
  'remote-settings-helper-consent',
  'settings.local.json',
  'stats-cache.json',
  'statsig',
  'telemetry',
  // Per-profile background-session supervisor state — PRIVATE so each
  // profile has its own daemon and dispatched-session pool.
  //
  // NOTE: `projects/` stays SHARED (not in this list). It holds interactive
  // session transcripts keyed by cwd hash. Sharing it is what makes the
  // killer aimux workflow possible: hit a rate limit on one profile,
  // Ctrl+C, resume the SAME session from another profile's subscription
  // via `claude --resume <id>`.
  'jobs',
  'daemon',
  'daemon.lock',
  'daemon.log',
  'daemon.status.json',
  // Runtime Claude Code grew after this list was first written (2.1.2xx). Each is
  // per-install or per-session state that two profiles would otherwise write to one
  // copy of: MCP protocol verdicts, per-session env, the Remote Control daemon and
  // its binaries, the Agent SDK venv and its logs, shell snapshots, and the fetched
  // model catalog. `backups/` matters most — it holds copies of the private
  // `.claude.json`, account and all.
  'state',
  'session-env',
  'backups',
  'remote',
  'security',
  'shell-snapshots',
  'cache',
];

export const DEFAULT_CONFIG: AimuxConfig = {
  version: 1,
  shared_source: '~/.claude',
  profiles: {},
  private: DEFAULT_PRIVATE_ELEMENTS,
};
