import {
  type Stats,
  readdirSync, lstatSync, statSync, symlinkSync, readlinkSync,
  existsSync, mkdirSync, unlinkSync, realpathSync,
  readFileSync, writeFileSync, renameSync, openSync, closeSync,
} from 'node:fs';
import { join, resolve, sep, dirname, basename, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AimuxConfig } from '../types/index.js';
import { expandHome, standInHome, userHome } from './paths.js';
import { profileNotFound, sourceFor } from './config.js';
import { adapterFor, type CliAdapter } from './adapters/index.js';

export interface SyncResult {
  created: string[];
  skipped: string[];
  broken: string[];
  repaired: string[];
  conflicts: string[];
  private: string[];
}

export interface HealthReport {
  profile: string;
  valid: string[];
  broken: string[];
  missing: string[];
  orphaned: string[];
  conflicts: string[];
}

const PLUGINS_DIRNAME = 'plugins';
const PLUGINS_SENTINEL = '.aimux-managed';
const PLUGINS_MERGE_LOCK = '.aimux-merge.lock';
const PLUGIN_METADATA: { file: string; mergeKey: string }[] = [
  { file: 'known_marketplaces.json', mergeKey: '' },
  { file: 'installed_plugins.json', mergeKey: 'plugins' },
];

/**
 * Rewrite any string under `fromPrefix` (path-segment boundary) to `toPrefix`,
 * recursing through objects and arrays. Non-matching strings and non-strings are
 * returned unchanged. Used to project plugin metadata between config dirs.
 */
export function rewritePluginPaths(value: unknown, fromPrefix: string, toPrefix: string): unknown {
  if (typeof value === 'string') {
    if (value === fromPrefix) return toPrefix;
    if (value.startsWith(fromPrefix + sep)) return toPrefix + value.slice(fromPrefix.length);
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => rewritePluginPaths(v, fromPrefix, toPrefix));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewritePluginPaths(v, fromPrefix, toPrefix);
    }
    return out;
  }
  return value;
}

function entryMap(data: unknown, mergeKey: string): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  if (mergeKey === '') return obj;
  const m = obj[mergeKey];
  return m && typeof m === 'object' ? (m as Record<string, unknown>) : undefined;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

let tmpCounter = 0;

function writeJsonAtomic(path: string, data: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${tmpCounter++}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, path);
}

/** Best-effort advisory lock; steals a stale (>30s) lock. Returns false if held. */
function acquireLock(lockPath: string): boolean {
  try {
    closeSync(openSync(lockPath, 'wx'));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > 30_000) {
        unlinkSync(lockPath);
        closeSync(openSync(lockPath, 'wx'));
        return true;
      }
    } catch {
      // lost the race or cannot stat — treat as held
    }
    return false;
  }
}

function releaseLock(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // already gone
  }
}

/**
 * Project one source metadata file into the profile with paths rewritten, after
 * back-merging any profile-local entries (keys absent from source) into the source
 * file. Additive only — existing source entries are never modified. Source writes
 * are atomic and guarded by an advisory lock. No-ops if the source file is missing
 * or unparseable.
 */
function projectPluginMetadata(
  srcJson: string,
  dstJson: string,
  srcPlugins: string,
  dstPlugins: string,
  mergeKey: string,
  lockPath: string,
): void {
  let srcData = readJson(srcJson);
  if (srcData === undefined) return;

  const dstData = existsSync(dstJson) ? readJson(dstJson) : undefined;
  const srcMap = entryMap(srcData, mergeKey);
  const dstMap = entryMap(dstData, mergeKey);

  if (srcMap && dstMap) {
    const additions: Record<string, unknown> = {};
    for (const key of Object.keys(dstMap)) {
      if (!(key in srcMap)) additions[key] = rewritePluginPaths(dstMap[key], dstPlugins, srcPlugins);
    }
    if (Object.keys(additions).length > 0 && acquireLock(lockPath)) {
      try {
        // Re-read the source under lock so we merge into the freshest copy. If it is
        // missing or unparseable now (e.g. a concurrent writer mid-rename), abort the
        // back-merge rather than overwrite the source with our stale snapshot.
        const current = readJson(srcJson);
        const currentMap = entryMap(current, mergeKey);
        if (currentMap) {
          let changed = false;
          for (const [key, val] of Object.entries(additions)) {
            if (!(key in currentMap)) {
              currentMap[key] = val;
              changed = true;
            }
          }
          if (changed) writeJsonAtomic(srcJson, current);
          srcData = current;
        }
      } finally {
        releaseLock(lockPath);
      }
    }
  }

  writeJsonAtomic(dstJson, rewritePluginPaths(srcData, srcPlugins, dstPlugins));
}

/** Ensure `dst` is a symlink to `src`, repairing a wrong one and leaving real files. */
function ensurePluginSymlink(src: string, dst: string): void {
  if (lstatExists(dst)) {
    const st = lstatSync(dst);
    if (st.isSymbolicLink()) {
      if (resolve(dirname(dst), readlinkSync(dst)) === resolve(src)) return;
      unlinkSync(dst);
    } else {
      return; // a real file/dir we did not create — leave it
    }
  }
  symlinkSync(src, dst);
}

/**
 * Build/refresh the per-profile `plugins/` directory: a real dir whose content
 * entries are symlinked to the shared source (bytes stay shared) while the two
 * metadata files are real, path-projected copies. Idempotent; converts a legacy
 * whole-dir symlink; reports a user-owned dir (no sentinel) as a conflict.
 */
function syncPluginsDir(sourcePluginsDir: string, profilePluginsDir: string, result: SyncResult): void {
  if (lstatExists(profilePluginsDir)) {
    const st = lstatSync(profilePluginsDir);
    if (st.isSymbolicLink()) {
      unlinkSync(profilePluginsDir); // legacy whole-dir symlink → rebuild
    } else if (st.isDirectory()) {
      if (!existsSync(join(profilePluginsDir, PLUGINS_SENTINEL))) {
        result.conflicts.push(PLUGINS_DIRNAME);
        return;
      }
      // managed → refresh below
    } else {
      result.conflicts.push(PLUGINS_DIRNAME);
      return;
    }
  }

  const isNew = !existsSync(profilePluginsDir);
  mkdirSync(profilePluginsDir, { recursive: true });

  const metaFiles = new Set(PLUGIN_METADATA.map((m) => m.file));

  for (const entry of readdirSync(sourcePluginsDir)) {
    if (metaFiles.has(entry)) continue;
    ensurePluginSymlink(join(sourcePluginsDir, entry), join(profilePluginsDir, entry));
  }

  const srcPlugins = resolve(sourcePluginsDir);
  const dstPlugins = resolve(profilePluginsDir);

  // Prune only the symlinks we created — those pointing into the source plugins dir —
  // whose source entry has since disappeared. A user's own symlink (pointing elsewhere)
  // is left untouched even if dangling.
  for (const entry of readdirSync(profilePluginsDir)) {
    if (entry === PLUGINS_SENTINEL || metaFiles.has(entry)) continue;
    const p = join(profilePluginsDir, entry);
    if (!lstatSync(p).isSymbolicLink()) continue;
    const target = resolve(dirname(p), readlinkSync(p));
    if ((target === srcPlugins || target.startsWith(srcPlugins + sep)) && !existsSync(target)) {
      unlinkSync(p);
    }
  }

  const lockPath = join(sourcePluginsDir, PLUGINS_MERGE_LOCK);
  for (const meta of PLUGIN_METADATA) {
    projectPluginMetadata(
      join(sourcePluginsDir, meta.file),
      join(profilePluginsDir, meta.file),
      srcPlugins,
      dstPlugins,
      meta.mergeKey,
      lockPath,
    );
  }

  writeFileSync(join(profilePluginsDir, PLUGINS_SENTINEL), '');
  (isNew ? result.created : result.skipped).push(PLUGINS_DIRNAME);
}

export function getSharedElements(config: AimuxConfig): string[] {
  const sourcePath = expandHome(config.shared_source);
  if (!existsSync(sourcePath)) {
    throw new Error(`Shared source not found: ${sourcePath}`);
  }
  const all = readdirSync(sourcePath);
  const privateSet = new Set(config.private);
  return all.filter(name => adapterFor('claude').isShared(name, privateSet));
}

export function getPrivateElements(config: AimuxConfig): string[] {
  const sourcePath = expandHome(config.shared_source);
  if (!existsSync(sourcePath)) return config.private;
  const all = readdirSync(sourcePath);
  const privateSet = new Set(config.private);
  return all.filter(name => !adapterFor('claude').isShared(name, privateSet));
}

/**
 * Whether a real DB in a profile may be replaced by the source link: a regular file (a
 * directory would make unlinkSync throw EISDIR and abort the sync) with no SQLite
 * sidecars. SQLite removes `-wal`/`-shm` when the last connection closes, so their
 * presence means a process may have it open — unlinking it then loses whatever that
 * process writes next, and a leftover WAL beside the new link could be replayed into the
 * shared DB.
 */
function reclaimable(path: string, stat: Stats): boolean {
  return stat.isFile() && !existsSync(`${path}-wal`) && !existsSync(`${path}-shm`);
}

/** Link the real home into the stand-in home of a profile whose CLI only finds its config
 *  under HOME (agy), one level per segment of `homeDir`, skipping the segment that leads
 *  down to the profile's own config dir. The agent's tools inherit the stand-in, and
 *  without these links git, ssh and gh lose the user's dotfiles. */
function mirrorHome(profilePath: string, adapter: CliAdapter, home: string, result: SyncResult): void {
  const segments = adapter.homeDir!.split('/');
  const top = standInHome(profilePath, adapter.homeDir!);

  // Taken for the real home (an agy session that lost AIMUX_REAL_HOME), the stand-in
  // would be linked to itself.
  try {
    if (realpathSync(home) === realpathSync(top)) return;
  } catch {
    return;
  }

  for (const dir of adapter.sharedHomeDirs ?? []) mkdirSync(join(home, dir), { recursive: true });

  let standIn = top;
  let real = home;
  for (const own of segments) {
    let entries: string[];
    try {
      entries = readdirSync(real);
    } catch {
      return;
    }

    for (const entry of entries) {
      const target = join(real, entry);
      // The aimux dir holds the stand-in itself: linked, it would loop.
      if (entry === own || top.startsWith(target + sep)) continue;

      const link = join(standIn, entry);
      try {
        if (!lstatExists(link)) {
          symlinkSync(target, link);
        } else if (!lstatSync(link).isSymbolicLink()) {
          // A real copy (sed -i swaps a link for one) no longer follows the real file.
          result.conflicts.push(`~/${relative(top, link)}`);
        } else if (!existsSync(link)) {
          unlinkSync(link);
          symlinkSync(target, link);
        }
        // A live link to somewhere else is the user's own (a work .gitconfig) and stays.
      } catch {
        // One odd entry (no symlink right on Windows, a second run racing this one) must
        // not keep the profile from starting.
      }
    }

    // A link to an entry since removed from the real home points at nothing.
    for (const entry of readdirSync(standIn)) {
      const link = join(standIn, entry);
      const target = join(real, entry);
      try {
        if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target && !lstatExists(target)) unlinkSync(link);
      } catch {
        // gone already
      }
    }

    standIn = join(standIn, own);
    real = join(real, own);
  }
}

export function syncProfile(config: AimuxConfig, profileName: string, home = userHome()): SyncResult {
  const profile = config.profiles[profileName];
  if (!profile) {
    throw profileNotFound(config, profileName);
  }
  if (profile.is_source) {
    return {
      created: [],
      skipped: [],
      broken: [],
      repaired: [],
      conflicts: [],
      private: [],
    };
  }

  const adapter = adapterFor(profile.cli);
  const sourcePath = expandHome(sourceFor(config, profile.cli));
  const profilePath = expandHome(profile.path);
  const configPrivate = new Set(config.private);

  if (!existsSync(profilePath)) {
    mkdirSync(profilePath, { recursive: true });
  }

  const result: SyncResult = {
    created: [],
    skipped: [],
    broken: [],
    repaired: [],
    conflicts: [],
    private: [],
  };

  // Adapter-managed links (codex's `aimux.config.toml` overlay + `plugins`) are created
  // by extraLinks, NOT by the shared-entry loop, so they are deliberately absent from
  // `isShared`. Exempt them from the prune/health sweeps below — otherwise every sync
  // unlinks and recreates them (spurious "repaired") and `doctor` reports a healthy
  // codex profile as broken.
  const adapterLinkNames = new Set(adapter.extraLinks(sourcePath).map((l) => l.link));

  // Prune orphaned symlinks (pointing to deleted source entries)
  // and obsolete symlinks (now private) to enable self-healing on version updates.
  if (existsSync(profilePath)) {
    try {
      const profileEntries = readdirSync(profilePath);
      for (const entry of profileEntries) {
        if (adapterLinkNames.has(entry)) continue;
        const targetInProfile = join(profilePath, entry);
        let stat;
        try {
          stat = lstatSync(targetInProfile);
        } catch {
          continue;
        }
        if (!stat.isSymbolicLink()) continue;

        let linkTarget;
        try {
          linkTarget = resolve(profilePath, readlinkSync(targetInProfile));
        } catch {
          continue;
        }
        const expectedSourceTarget = join(sourcePath, entry);

        if (linkTarget === expectedSourceTarget) {
          const isShared = adapter.isShared(entry, configPrivate);
          const sourceExists = existsSync(expectedSourceTarget);

          if (!isShared || !sourceExists) {
            try {
              unlinkSync(targetInProfile);
              result.repaired.push(entry);
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // agy shares nothing from its own dir, and someone who only ever ran it through aimux
  // has no such dir at all. A missing claude or codex source stays an error.
  const sourceEntries = adapter.homeDir && !existsSync(sourcePath) ? [] : readdirSync(sourcePath);


  for (const entry of sourceEntries) {
    const targetInProfile = join(profilePath, entry);
    const sourceTarget = join(sourcePath, entry);

    if (!adapter.isShared(entry, configPrivate)) {
      result.private.push(entry);
      continue;
    }

    if (entry === PLUGINS_DIRNAME && statSync(sourceTarget).isDirectory()) {
      syncPluginsDir(sourceTarget, targetInProfile, result);
      continue;
    }

    if (existsSync(targetInProfile) || lstatExists(targetInProfile)) {
      const stat = lstatSync(targetInProfile);
      if (stat.isSymbolicLink()) {
        const linkTarget = resolve(profilePath, readlinkSync(targetInProfile));
        if (linkTarget === sourceTarget) {
          result.skipped.push(entry);
        } else {
          unlinkSync(targetInProfile);
          symlinkSync(sourceTarget, targetInProfile);
          result.repaired.push(entry);
        }
      } else if (adapter.reclaimsFromSource?.(entry) && reclaimable(targetInProfile, stat)) {
        // A real file where a source-authoritative entry (codex's session-index DB)
        // belongs — replace it with the source symlink instead of leaving a conflict.
        // Guarded to a regular file that nothing has open (see reclaimable); anything
        // else falls through to `conflicts`.
        unlinkSync(targetInProfile);
        symlinkSync(sourceTarget, targetInProfile);
        result.repaired.push(entry);
      } else {
        result.conflicts.push(entry);
      }
    } else {
      symlinkSync(sourceTarget, targetInProfile);
      result.created.push(entry);
    }
  }

  // Per-CLI extra symlinks (codex config overlay + plugin content) — names that do not
  // exist as source entries, so they are created beyond the readdir loop above.
  const extraLinks = adapter.extraLinks(sourcePath);
  for (const { link, target } of extraLinks) {
    const linkPath = join(profilePath, link);
    // A link can sit inside a subdirectory (codex's `sqlite/state_<N>.sqlite`), and the
    // profile has no such directory until we make one.
    mkdirSync(dirname(linkPath), { recursive: true });
    if (lstatExists(linkPath)) {
      const st = lstatSync(linkPath);
      if (!st.isSymbolicLink()) {
        // Same rule as the top-level reclaim: a real copy of a source-authoritative file
        // (codex made its own state DB before the source had one) gives way to the link.
        if (adapter.reclaimsFromSource?.(basename(link)) && reclaimable(linkPath, st) && existsSync(target)) {
          unlinkSync(linkPath);
          symlinkSync(target, linkPath);
          result.repaired.push(link);
        } else {
          result.conflicts.push(link);
        }
      } else if (symlinkTargetMatches(profilePath, linkPath, target)) {
        result.skipped.push(link);
      } else {
        unlinkSync(linkPath);
        symlinkSync(target, linkPath);
        result.repaired.push(link);
      }
      continue;
    }
    if (existsSync(target)) {
      symlinkSync(target, linkPath);
      result.created.push(link);
    }
  }

  // Nested adapter links live in a real directory of their own (codex's `sqlite/`) that the
  // top-level prune never walks. Clear links there that aimux made and no longer makes — a
  // state DB codex has since moved past leaves one pointing at nothing. Links that point
  // outside the source are the user's and stay.
  const currentLinks = new Set(extraLinks.map((l) => l.link));
  const nestedDirs = new Set(extraLinks.map((l) => dirname(l.link)).filter((d) => d !== '.'));
  for (const dir of nestedDirs) {
    let entries: string[];
    try {
      entries = readdirSync(join(profilePath, dir));
    } catch {
      continue;
    }

    for (const entry of entries) {
      const rel = join(dir, entry);
      if (currentLinks.has(rel)) continue;
      const full = join(profilePath, rel);
      try {
        if (!lstatSync(full).isSymbolicLink()) continue;
        if (!resolve(dirname(full), readlinkSync(full)).startsWith(resolve(sourcePath) + sep)) continue;
      } catch {
        continue;
      }
      unlinkSync(full);
      result.repaired.push(rel);
    }
  }

  if (adapter.homeDir) mirrorHome(profilePath, adapter, home, result);

  return result;
}

export function syncAllProfiles(config: AimuxConfig): Map<string, SyncResult> {
  const results = new Map<string, SyncResult>();
  for (const name of Object.keys(config.profiles)) {
    results.set(name, syncProfile(config, name));
  }
  return results;
}

export function checkProfileHealth(config: AimuxConfig, profileName: string): HealthReport {
  const profile = config.profiles[profileName];
  if (!profile) {
    throw profileNotFound(config, profileName);
  }

  const report: HealthReport = {
    profile: profileName,
    valid: [],
    broken: [],
    missing: [],
    orphaned: [],
    conflicts: [],
  };

  if (profile.is_source) return report;

  const adapter = adapterFor(profile.cli);
  const sourcePath = expandHome(sourceFor(config, profile.cli));
  const profilePath = expandHome(profile.path);
  const configPrivate = new Set(config.private);

  if (!existsSync(profilePath)) {
    report.missing.push('(profile directory)');
    return report;
  }

  const sourceEntries = new Set(adapter.homeDir && !existsSync(sourcePath) ? [] : readdirSync(sourcePath));
  const profileEntries = readdirSync(profilePath);

  for (const entry of sourceEntries) {
    if (!adapter.isShared(entry, configPrivate)) continue;

    const targetInProfile = join(profilePath, entry);
    if (!lstatExists(targetInProfile)) {
      report.missing.push(entry);
      continue;
    }

    if (entry === PLUGINS_DIRNAME) {
      const st = lstatSync(targetInProfile);
      if (st.isSymbolicLink()) {
        // legacy whole-dir symlink — valid if it still points at the source
        const linkTarget = resolve(profilePath, readlinkSync(targetInProfile));
        report[linkTarget === join(sourcePath, entry) && existsSync(linkTarget) ? 'valid' : 'broken'].push(entry);
      } else if (st.isDirectory() && existsSync(join(targetInProfile, PLUGINS_SENTINEL))) {
        report.valid.push(entry); // aimux-managed per-profile plugins dir
      } else {
        report.conflicts.push(entry);
      }
      continue;
    }

    const stat = lstatSync(targetInProfile);
    if (stat.isSymbolicLink()) {
      const linkTarget = resolve(profilePath, readlinkSync(targetInProfile));
      const expectedTarget = join(sourcePath, entry);
      if (linkTarget === expectedTarget && existsSync(linkTarget)) {
        report.valid.push(entry);
      } else {
        report.broken.push(entry);
      }
    } else {
      report.conflicts.push(entry);
    }
  }

  // Adapter-managed links are validated by the extraLinks loop below; skip them here so
  // they are not double-reported as both `conflicts` and `valid`.
  const adapterLinkNames = new Set(adapter.extraLinks(sourcePath).map((l) => l.link));

  for (const entry of profileEntries) {
    if (adapterLinkNames.has(entry)) continue;
    const targetInProfile = join(profilePath, entry);
    let stat;
    try {
      stat = lstatSync(targetInProfile);
    } catch {
      continue;
    }
    if (!stat.isSymbolicLink()) continue;

    let linkTarget;
    try {
      linkTarget = resolve(profilePath, readlinkSync(targetInProfile));
    } catch {
      continue;
    }

    if (linkTarget === join(sourcePath, entry) && !adapter.isShared(entry, configPrivate)) {
      report.conflicts.push(`${entry} (obsolete symlink, should be private)`);
    } else if (adapter.isShared(entry, configPrivate) && !sourceEntries.has(entry)) {
      report.orphaned.push(entry);
    }
  }



  // Per-CLI extra symlinks (codex overlay + plugins). They are not source entries, so
  // they're validated here rather than in the loops above.
  for (const { link, target } of adapter.extraLinks(sourcePath)) {
    // syncProfile only creates an extra link when its source target exists; mirror that
    // here so an absent optional source (e.g. no ~/.codex/plugins) isn't a false 'missing'.
    if (!existsSync(target)) continue;
    const linkPath = join(profilePath, link);
    if (!lstatExists(linkPath)) {
      report.missing.push(link);
      continue;
    }
    const ok = lstatSync(linkPath).isSymbolicLink() && symlinkTargetMatches(profilePath, linkPath, target);
    report[ok ? 'valid' : 'broken'].push(link);
  }

  return report;
}

export function checkAllProfiles(config: AimuxConfig): Map<string, HealthReport> {
  const reports = new Map<string, HealthReport>();
  for (const name of Object.keys(config.profiles)) {
    reports.set(name, checkProfileHealth(config, name));
  }
  return reports;
}

/** Whether the symlink at `linkPath` resolves to `target` (relative to `fromDir`). */
function symlinkTargetMatches(fromDir: string, linkPath: string, target: string): boolean {
  return resolve(fromDir, readlinkSync(linkPath)) === resolve(target);
}

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
