import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { AimuxConfig } from '../types/index.js';
import { expandHome, getAimuxDir } from './paths.js';

// The aimux mod in every Claude session, not only the ones `aimux run` starts: Claude
// Code loads the folders `CLAUDE_CODE_PLUGIN_DIRS` names, from the `env` block of the
// user's settings.json — the source's, which every profile shares. It names a link
// aimux keeps, `~/.aimux/mod`, so an aimux installed somewhere else after an upgrade
// moves nothing in the settings.

const PLUGIN_DIRS = 'CLAUDE_CODE_PLUGIN_DIRS';

/** The folder the settings name: a link to the mod of the aimux that runs. */
export function modLink(): string {
  return join(getAimuxDir(), 'mod');
}

function settingsPath(config: AimuxConfig): string {
  return join(expandHome(config.shared_source), 'settings.json');
}

function readSettings(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};

  const parsed = JSON.parse(readFileSync(path, 'utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path} is not a settings object`);
  return parsed;
}

function pluginDirs(settings: Record<string, unknown>): string[] {
  const env = settings.env as Record<string, unknown> | undefined;
  const value = env?.[PLUGIN_DIRS];
  return typeof value === 'string' ? value.split(delimiter).map((d) => d.trim()).filter(Boolean) : [];
}

/** Whether settings load the mod: the shared ones, or the file a profile reads (its own, where it keeps one). */
export function modIsOn(config: AimuxConfig, settingsFile = settingsPath(config)): boolean {
  try {
    return pluginDirs(readSettings(settingsFile)).some((d) => expandHome(d) === modLink());
  } catch {
    return false;
  }
}

/** Point the link at this aimux's mod; whether it had to change. */
export function linkMod(modDir: string): boolean {
  const link = modLink();
  let target: string | undefined;
  try {
    target = lstatSync(link).isSymbolicLink() ? readlinkSync(link) : undefined;
  } catch {
    // no link yet
  }
  if (target === modDir) return false;

  mkdirSync(dirname(link), { recursive: true });
  if (target !== undefined) rmSync(link);
  else if (existsSync(link)) throw new Error(`${link} is not a link aimux made; move it away and run again`);
  symlinkSync(modDir, link, 'dir');
  return true;
}

/** Add or take away the link in the settings' `CLAUDE_CODE_PLUGIN_DIRS`, keeping every
 *  other folder and setting as it was. */
export function setModEverywhere(config: AimuxConfig, on: boolean, modDir: string): void {
  const path = settingsPath(config);
  const settings = readSettings(path);
  if (on) linkMod(modDir);

  const others = pluginDirs(settings).filter((d) => expandHome(d) !== modLink());
  const dirs = on ? [...others, modLink()] : others;

  const env = { ...(settings.env as Record<string, unknown> | undefined) };
  if (dirs.length > 0) env[PLUGIN_DIRS] = dirs.join(delimiter);
  else delete env[PLUGIN_DIRS];

  const next = { ...settings, env };
  if (Object.keys(env).length === 0) delete (next as { env?: unknown }).env;

  // Written through the path, not replaced: a settings.json kept as a link stays one.
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);

  // Only a link of aimux's own: a folder of the person's there is theirs.
  if (!on && isLink(modLink())) rmSync(modLink());
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
