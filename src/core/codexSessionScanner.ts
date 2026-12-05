import { readdirSync, readFileSync, statSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import * as zlib from 'node:zlib';
import { join } from 'node:path';
import { expandHome } from './paths.js';
import { isRolloutName } from './transcriptIndex.js';
import type { InteractiveSession } from './sessionScanner.js';

// Codex stores each session as a JSONL "rollout" under
// <source>/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl. Record shape is
// { timestamp, type, payload } with types session_meta | turn_context |
// response_item | event_msg (verified against codex-cli 0.139.0).

interface ScanCodexOptions {
  windowDays?: number;
  /** Injectable clock for deterministic windowing in tests. */
  now?: number;
}

function parseJson(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Best-effort text extraction from a codex response_item content field, which is
 *  either a string or an array of parts ({ text } / { type, text }). */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  return '';
}

// codex injects context as the first 'user' message(s): an <environment_context> /
// <permissions …> XML block, or the project's AGENTS.md instructions. These aren't the
// real prompt, so they're skipped when deriving a session's intent/name.
function isCodexPreamble(text: string): boolean {
  const t = text.trimStart();
  return (
    t.startsWith('<environment_context') ||
    t.startsWith('<permissions') ||
    t.startsWith('<user_instructions') ||
    t.startsWith('# AGENTS.md') ||
    t.startsWith('# Instructions')
  );
}

export function listRolloutFiles(sessionsRoot: string): string[] {
  const out: string[] = [];
  const stack = [sessionsRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      // codex packs an old rollout into .jsonl.zst; while both are there, the plain one is it.
      else if (isRolloutName(name) && !(name.endsWith('.zst') && existsSync(p.slice(0, -'.zst'.length)))) out.push(p);
    }
  }
  return out;
}

/** Scan a codex source dir for interactive sessions, returning records compatible with
 *  the claude `InteractiveSession` shape so `unifyAllSessions` can merge both. */
interface ParsedRollout {
  sessionId: string;
  cwd: string;
  createdAtMs: number;
  intent: string;
  events: number;
}

interface CodexScanCacheEntry {
  mtimeMs: number;
  size: number;
  result: ParsedRollout | null; // null => file yielded no session (skip)
}

// (path → (mtime,size)-keyed parse) so a warm re-scan on the AgentsView poll path reuses
// the parse instead of re-reading + re-parsing every rollout. Mirrors sessionScanner's cache.
const codexScanCache = new Map<string, CodexScanCacheEntry>();

// What of a packed rollout is unpacked to list it: its start holds the session's id,
// folder and first prompt. The whole runs to gigabytes.
const PACKED_HEAD_BYTES = 256 * 1024;

/** A rollout's text: whole when plain, only its start when packed (events then counted
 *  from that start). Empty when this Node has no zstd (before 22.15). */
function rolloutText(filePath: string): string {
  if (!filePath.endsWith('.zst')) return readFileSync(filePath, 'utf-8');

  const unpack = (zlib as { zstdDecompressSync?: typeof zlib.zstdDecompressSync }).zstdDecompressSync;
  if (!unpack) return '';

  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(PACKED_HEAD_BYTES);
    const read = readSync(fd, buf, 0, buf.length, 0);
    // An unfinished frame unpacks as far as it goes instead of failing.
    return unpack(buf.subarray(0, read), { finishFlush: zlib.constants.ZSTD_e_continue, maxOutputLength: 64 << 20 }).toString('utf-8');
  } finally {
    closeSync(fd);
  }
}

/** Parse one codex rollout file into its session fields, or null if it has no id. */
function parseRollout(filePath: string): ParsedRollout | null {
  let lines: string[];
  try {
    lines = rolloutText(filePath).split('\n');
  } catch {
    return null;
  }

  let sessionId = '';
  let cwd = '';
  let createdAtMs = 0;
  let intent = '';
  let events = 0;

  for (const raw of lines) {
    if (!raw) continue;
    const rec = parseJson(raw);
    const payload = rec?.payload;
    if (!rec || !payload) continue;

    if (rec.type === 'session_meta') {
      sessionId = payload.id ?? sessionId;
      cwd = payload.cwd ?? cwd;
      const t = Date.parse(rec.timestamp ?? payload.timestamp ?? '');
      if (!Number.isNaN(t)) createdAtMs = t;
    } else if (rec.type === 'response_item') {
      events += 1;
      if (payload.role === 'user') {
        // First real prompt wins; while we still only have a codex context preamble
        // (<environment_context>, AGENTS.md, …) keep overwriting until a real one shows.
        const text = contentText(payload.content);
        if (text && (!intent || isCodexPreamble(intent))) intent = text;
      }
    }
  }

  if (!sessionId) {
    const m = /rollout-.*-([0-9a-fA-F-]{36})\.jsonl(?:\.zst)?$/.exec(filePath);
    if (!m) return null;
    sessionId = m[1];
  }

  return { sessionId, cwd, createdAtMs, intent, events };
}

export function scanCodexInteractive(sourceDir: string, opts: ScanCodexOptions = {}): InteractiveSession[] {
  const sessionsRoot = join(expandHome(sourceDir), 'sessions');
  if (!existsSync(sessionsRoot)) return [];

  const windowDays = opts.windowDays ?? 7;
  const now = opts.now ?? 0; // 0 => no windowing (tests pass explicit now)
  const windowCutoff = now > 0 && Number.isFinite(windowDays) ? now - windowDays * 86_400_000 : -Infinity;

  const sessions: InteractiveSession[] = [];

  for (const filePath of listRolloutFiles(sessionsRoot)) {
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      continue;
    }
    if (stat.mtimeMs < windowCutoff) continue;

    // Warm path: file unchanged since last scan → reuse the parse (updatedAtMs still
    // tracks live mtime). Cold path: parse fully and cache.
    const cached = codexScanCache.get(filePath);
    let result: ParsedRollout | null;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      result = cached.result;
    } else {
      result = parseRollout(filePath);
      codexScanCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, result });
    }
    if (!result) continue;

    sessions.push({
      sessionId: result.sessionId,
      cwd: result.cwd,
      intent: result.intent,
      title: '',
      cwdHashDir: '',
      createdAtMs: result.createdAtMs || stat.birthtimeMs || stat.mtimeMs,
      updatedAtMs: stat.mtimeMs,
      events: result.events,
    });
  }

  sessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return sessions;
}
