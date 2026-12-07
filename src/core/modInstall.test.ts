import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AimuxConfig } from '../types/index.js';
import { resetAimuxDir, setAimuxDir } from './paths.js';
import { linkMod, modIsOn, modLink, setModEverywhere } from './modInstall.js';

let root: string;
let config: AimuxConfig;
const settingsFile = () => join(root, 'claude', 'settings.json');
const settings = () => JSON.parse(readFileSync(settingsFile(), 'utf-8'));
const modDir = () => join(root, 'pkg', 'mod');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aimux-mod-'));
  setAimuxDir(join(root, '.aimux'));
  mkdirSync(join(root, 'claude'), { recursive: true });
  mkdirSync(modDir(), { recursive: true });
  config = { version: 1, shared_source: join(root, 'claude'), private: [], profiles: { main: { cli: 'claude', path: join(root, 'claude'), is_source: true } } };
});
afterEach(() => {
  resetAimuxDir();
  rmSync(root, { recursive: true, force: true });
});

describe('the mod in every session', () => {
  it('names the link in the shared settings, keeping every other setting and folder', () => {
    writeFileSync(settingsFile(), JSON.stringify({ model: 'opus', env: { FOO: '1', CLAUDE_CODE_PLUGIN_DIRS: '/x/other' } }));

    setModEverywhere(config, true, modDir());

    expect(settings()).toEqual({ model: 'opus', env: { FOO: '1', CLAUDE_CODE_PLUGIN_DIRS: ['/x/other', modLink()].join(delimiter) } });
    expect(readlinkSync(modLink())).toBe(modDir());
    expect(modIsOn(config)).toBe(true);
  });

  it('is named once, however often it is turned on', () => {
    setModEverywhere(config, true, modDir());
    setModEverywhere(config, true, modDir());

    expect(settings().env.CLAUDE_CODE_PLUGIN_DIRS).toBe(modLink());
  });

  it('takes away only itself when turned off', () => {
    writeFileSync(settingsFile(), JSON.stringify({ env: { CLAUDE_CODE_PLUGIN_DIRS: `/x/other${delimiter}${modLink()}` } }));
    linkMod(modDir());

    setModEverywhere(config, false, modDir());

    expect(settings()).toEqual({ env: { CLAUDE_CODE_PLUGIN_DIRS: '/x/other' } });
    expect(existsSync(modLink())).toBe(false);
    expect(modIsOn(config)).toBe(false);
  });

  it('leaves no empty env behind', () => {
    setModEverywhere(config, true, modDir());
    setModEverywhere(config, false, modDir());

    expect(settings()).toEqual({});
  });

  it('writes through a settings.json kept as a link', () => {
    const real = join(root, 'dotfiles-settings.json');
    writeFileSync(real, '{}');
    symlinkSync(real, settingsFile());

    setModEverywhere(config, true, modDir());

    expect(readlinkSync(settingsFile())).toBe(real);
    expect(JSON.parse(readFileSync(real, 'utf-8')).env.CLAUDE_CODE_PLUGIN_DIRS).toBe(modLink());
  });

  it('points the link at the aimux that runs now, after an upgrade moved it', () => {
    linkMod(modDir());
    const moved = join(root, 'pkg2', 'mod');
    mkdirSync(moved, { recursive: true });

    expect(linkMod(moved)).toBe(true);
    expect(readlinkSync(modLink())).toBe(moved);
    expect(linkMod(moved)).toBe(false);
  });

  it('turned off, leaves a folder of the person\'s own at the link alone and does not fail', () => {
    setModEverywhere(config, true, modDir());
    rmSync(modLink());
    mkdirSync(modLink());

    expect(() => setModEverywhere(config, false, modDir())).not.toThrow();
    expect(existsSync(modLink())).toBe(true);
    expect(modIsOn(config)).toBe(false);
  });

  it('is asked of the settings a profile reads, which one keeping its own does not share', () => {
    setModEverywhere(config, true, modDir());
    const own = join(root, 'work', 'settings.json');
    mkdirSync(join(root, 'work'));
    writeFileSync(own, '{}\n');

    expect(modIsOn(config, settingsFile())).toBe(true);
    expect(modIsOn(config, own)).toBe(false);
  });

  it('refuses settings that are not JSON, rather than write over them', () => {
    writeFileSync(settingsFile(), '{ not json');
    expect(() => setModEverywhere(config, true, modDir())).toThrow();
    expect(readFileSync(settingsFile(), 'utf-8')).toBe('{ not json');
  });
});
