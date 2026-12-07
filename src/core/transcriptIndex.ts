import { createHash } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as zlib from 'node:zlib';
import { basename, join } from 'node:path';
import { getAimuxDir } from './paths.js';
import { resolvePricing } from './pricing.js';

/** One request found in a transcript: what was spent, when, on which model. */
export interface UsageRow {
  /** Identifies the request across transcripts (a fork repeats its parent's requests). */
  key: string;
  at: number;
  sessionId: string;
  model: string;
  /** The directory the session ran in, when the transcript says. */
  cwd: string | null;
  /** input, cache write, cache read, output tokens, the cost when the provider gave one,
   *  and how much of the cache write was kept for an hour (it costs more). */
  usage: [number, number, number, number, number, number];
  /** The effort the request ran at (claude: `low` … `max`), when the transcript says. */
  effort?: string;
  /** Why the prompt cache missed, and how many input tokens it had to write again. */
  miss?: [string, number];
}

// 2: a codex call is keyed by its figures (was: its timestamp), a request repeated within
// a claude transcript is kept once.
// 3: a claude request keeps the part of its cache writes kept for an hour.
// 4: a codex call is read from the record codex 0.174 writes of it, when there is one.
// 5: a claude request keeps the effort it ran at and why its prompt cache missed.
const VERSION = 5;

/** The oldest index still good for a file. A codex rollout's rows did not change in 5.
 *  A packed rollout runs to gigabytes and predates codex 0.174, so 3 to 5 add nothing
 *  to it. */
function oldestKept(filePath: string, kind: 'claude' | 'codex'): number {
  if (kind === 'claude') return 5;

  return filePath.endsWith(PACKED) ? 2 : 4;
}

interface TranscriptIndex {
  v: number;
  /** A fingerprint of the file's first bytes: a different start is a different file. */
  head: string;
  /** How far the file has been read: the end of its last complete line. */
  offset: number;
  /** How many lines that was. */
  lines: number;
  rows: UsageRow[];
  /** codex: what reading the rollout carries from line to line. */
  codex?: CodexState;
}

interface CodexState {
  sessionId: string;
  /** The session this one was forked from: its rollout opens with a copy of that one's calls. */
  forkedFrom?: string;
  /** The thread that started this one — a subagent's parent, or what it was forked from. */
  parent?: string;
  model: string;
  cwd: string | null;
  /** The running total the last counted call stated: the same total again is no new call. */
  total: number;
  /** codex 0.174 on: each call has a record of its own, and its token_count is a repeat. */
  records?: true;
}

const CHUNK_BYTES = 1 << 20;
const HEAD_BYTES = 256;
const MARKER = Buffer.from('"usage"');
// Since claude 2.1.300 a transcript also stores the requests themselves, some many
// megabytes. None is a reply to count, and searching one for MARKER reads all of it.
const REQUEST_RECORD = Buffer.from('{"type":"api-request');
const CODEX_MARKERS = ['"token_count"', '"token_usage_record"', '"turn_context"', '"session_meta"'].map((m) => Buffer.from(m));

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const indexName = (filePath: string) => `${createHash('sha1').update(filePath).digest('hex').slice(0, 20)}.json`;
const indexDir = () => join(getAimuxDir(), 'usage-index');
const indexPath = (filePath: string) => join(indexDir(), indexName(filePath));

/**
 * Write a file under ~/.aimux/usage-index, readable by this user only: it names projects
 * and sessions, like the transcripts it was read from. Written aside and renamed, so two
 * scans at once never leave half a file.
 */
function writeIndexFile(path: string, value: unknown): void {
  mkdirSync(indexDir(), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.${process.pid}`, path);
}

/** The usage a transcript line records, or nothing: only an assistant reply from a real model counts. */
function rowOf(raw: string, lineIndex: number, fallbackSessionId: string, fallbackMs: number): UsageRow | null {
  let line: any;
  try {
    line = JSON.parse(raw);
  } catch {
    return null;
  }

  const usage = line?.message?.usage;
  if (!line || line.type !== 'assistant' || !usage) return null;
  // Claude Code writes its own notices (a spent limit, an API error) as assistant
  // records with model `<synthetic>` and zero usage — no request was made.
  if (line.message.model === '<synthetic>') return null;

  const sessionId: string = line.sessionId ?? fallbackSessionId;
  const parsed = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
  const key = line.requestId
    ? `request:${line.requestId}`
    : line.message.id
      ? `${sessionId}:message:${line.message.id}`
      : line.uuid
        ? `${sessionId}:uuid:${line.uuid}`
        : `${sessionId}:line:${lineIndex}`;

  // Claude Code records the effort per request; the API says why the cache missed, and
  // how much of the prompt it had to write again. With nothing cached to build on it
  // gives no count: the request wrote its whole prompt.
  const effort = typeof line.effort === 'string' && line.effort ? line.effort : undefined;
  const cause = line.message.diagnostics?.cache_miss_reason;
  const missed = num(cause?.cache_missed_input_tokens)
    || (cause?.type === 'previous_message_not_found' ? num(usage.cache_creation_input_tokens) : 0);

  return {
    key,
    at: Number.isNaN(parsed) ? fallbackMs : parsed,
    sessionId,
    model: typeof line.message.model === 'string' && line.message.model.trim() ? line.message.model : 'unknown',
    cwd: typeof line.cwd === 'string' && line.cwd ? line.cwd : null,
    usage: [
      num(usage.input_tokens),
      num(usage.cache_creation_input_tokens),
      num(usage.cache_read_input_tokens),
      num(usage.output_tokens),
      num(usage.estimated_cost_usd ?? usage.cost_usd),
      num(usage.cache_creation?.ephemeral_1h_input_tokens),
    ],
    ...(effort && { effort }),
    ...(typeof cause?.type === 'string' && missed > 0 && { miss: [cause.type, missed] as [string, number] }),
  };
}

/**
 * The model call a codex rollout line records, or nothing. With every call codex states
 * what that call spent and a running total. The total starts over each time the session
 * is resumed, so its last value is not what the session spent: the calls are counted one
 * by one, and the total only tells a new call from a repeat — codex writes the same
 * figures again when nothing but the limits changed.
 *
 * A call is keyed by its figures, not its time: a forked session's rollout opens with a
 * copy of its parent's calls under new timestamps, and the figures are what still match.
 */
function codexRowOf(raw: string, state: CodexState, fallbackSessionId: string, fallbackMs: number): UsageRow | null {
  let line: any;
  try {
    line = JSON.parse(raw);
  } catch {
    return null;
  }

  const payload = line?.payload;
  if (!payload) return null;

  if (line.type === 'session_meta') {
    // Only the first one names this session: a fork carries its parent's right after its own.
    if (state.sessionId || typeof payload.id !== 'string') return null;

    state.sessionId = payload.id;
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd;
    if (typeof payload.forked_from_id === 'string') state.forkedFrom = payload.forked_from_id;

    const parent = payload.parent_thread_id ?? payload.source?.subagent?.thread_spawn?.parent_thread_id ?? payload.forked_from_id;
    if (typeof parent === 'string') state.parent = parent;
    return null;
  }

  if (line.type === 'turn_context') {
    if (typeof payload.model === 'string' && payload.model) state.model = payload.model;
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd;
    return null;
  }

  if (line.type === 'token_usage_record') return codexRecordRow(line, state, fallbackSessionId, fallbackMs);

  const spent = payload.info?.last_token_usage;
  if (line.type !== 'event_msg' || payload.type !== 'token_count' || !spent || state.records) return null;

  const total = num(payload.info.total_token_usage?.total_tokens);
  if (total === state.total) return null;
  state.total = total;

  const parsed = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
  const input = num(spent.input_tokens);
  const cached = num(spent.cached_input_tokens); // a part of input_tokens, not on top of it
  const output = num(spent.output_tokens);

  return {
    key: `codex:${total}:${input}:${cached}:${output}`,
    at: Number.isNaN(parsed) ? fallbackMs : parsed,
    sessionId: state.sessionId || fallbackSessionId,
    // Priced as the codex flagship when the rollout names no model, never at $0.
    model: state.model || 'gpt-5-codex',
    cwd: state.cwd,
    usage: [Math.max(0, input - cached), 0, cached, output, 0, 0],
  };
}

/**
 * A call as codex 0.174 records it: the model that answered (a turn can switch models),
 * the response's id, which a fork's copy of the call keeps too, and the cache writes
 * apart. From the first one on, token_count only repeats what a record said.
 */
function codexRecordRow(line: any, state: CodexState, fallbackSessionId: string, fallbackMs: number): UsageRow | null {
  const { payload } = line;
  const spent = payload.usage;
  if (!spent) return null;

  state.records = true;
  const parsed = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
  const input = num(spent.input_tokens);
  // Both parts of input_tokens, as the cached part always was.
  const cached = num(spent.cached_input_tokens);
  const written = num(spent.cache_write_input_tokens);
  const output = num(spent.output_tokens);
  const model = typeof payload.model === 'string' && payload.model ? payload.model : state.model;

  return {
    key: typeof payload.response_id === 'string' && payload.response_id ? `codex:${payload.response_id}` : `codex:${num(payload.thread_token_usage?.total_tokens)}:${input}:${cached}:${output}`,
    at: Number.isNaN(parsed) ? fallbackMs : parsed,
    sessionId: state.sessionId || fallbackSessionId,
    model: model || 'gpt-5-codex',
    cwd: state.cwd,
    usage: [Math.max(0, input - cached - written), written, cached, output, 0, 0],
  };
}

/**
 * Feed a file to `onLine` one complete line at a time, from byte `from`, a megabyte in
 * memory at once. Answers where the last complete line ended, and the unterminated
 * piece after it, if any.
 */
function readLines(fd: number, from: number, onLine: (line: Buffer) => void): { offset: number; tail: Buffer | null } {
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  // The pieces of a line that runs across chunks, copied out: `buf` is read into again.
  let carry: Buffer[] = [];
  let position = from;
  let offset = from;

  for (;;) {
    const read = readSync(fd, buf, 0, CHUNK_BYTES, position);
    if (read === 0) break;

    const chunk = buf.subarray(0, read);
    let start = 0;
    for (let end = chunk.indexOf(10, start); end !== -1; end = chunk.indexOf(10, start)) {
      onLine(carry.length > 0 ? Buffer.concat([...carry, chunk.subarray(start, end)]) : chunk.subarray(start, end));
      carry = [];
      start = end + 1;
      offset = position + start;
    }

    if (start < read) carry.push(Buffer.from(chunk.subarray(start)));
    position += read;
  }

  return { offset, tail: carry.length > 0 ? Buffer.concat(carry) : null };
}

/**
 * A claude transcript or a codex rollout as its index has it, after reading what was
 * appended since last time. Nothing when the file cannot be opened.
 *
 * These files only grow, and grow large — hundreds of megabytes for claude, gigabytes for
 * codex, past what Node can load as one string, so reading them whole used to drop the
 * heaviest sessions without a word. So the file is read in chunks, a line is only turned
 * into text when it mentions usage (nearly all of it is tool output with nothing to
 * count), and what was found is kept under ~/.aimux/usage-index with the place reading
 * stopped. A line still being written (no newline yet, not yet valid JSON) is left for
 * the next call.
 */
/** The start of a file, hashed: tells the file that was read from one put in its place. */
function headOf(fd: number): string {
  const buf = Buffer.alloc(HEAD_BYTES);
  const len = readSync(fd, buf, 0, HEAD_BYTES, 0);

  return createHash('sha1').update(buf.subarray(0, len)).digest('hex');
}

/** The index kept for a file, if it is still that file's. */
function savedIndex(filePath: string, head: string, kind: 'claude' | 'codex'): TranscriptIndex | null {
  try {
    const saved = JSON.parse(readFileSync(indexPath(filePath), 'utf-8')) as TranscriptIndex;
    const isCurrent = saved.v >= oldestKept(filePath, kind) && saved.v <= VERSION;
    if (isCurrent) saved.rows?.forEach((row) => { row.usage[5] ??= 0; });

    return isCurrent && saved.head === head && Array.isArray(saved.rows) && typeof saved.lines === 'number' ? saved : null;
  } catch {
    return null; // never read before
  }
}

/** What reading one more line adds to `index`: the request or model call it records, if any. */
function lineTaker(index: TranscriptIndex, filePath: string, mtimeMs: number, kind: 'claude' | 'codex'): (line: Buffer) => void {
  const name = basename(filePath).replace(/\.jsonl$/, '');
  const codex: CodexState = index.codex ?? { sessionId: '', model: '', cwd: null, total: -1 };
  if (kind === 'codex') index.codex = codex;
  const codexId = rolloutId(filePath);
  // Claude Code writes a request once per block of its reply, the same usage each time.
  const seen = new Set(kind === 'claude' ? index.rows.map((row) => row.key) : []);

  return (line: Buffer) => {
    index.lines++;

    let row: UsageRow | null = null;
    try {
      if (kind === 'codex') {
        if (CODEX_MARKERS.some((m) => line.includes(m))) row = codexRowOf(line.toString('utf-8'), codex, codexId, mtimeMs);
      } else if (!line.subarray(0, REQUEST_RECORD.length).equals(REQUEST_RECORD) && line.includes(MARKER)) {
        row = rowOf(line.toString('utf-8'), index.lines - 1, name, mtimeMs);
      }
    } catch {
      return; // a line too long to hold as text: nothing a request would be written in
    }
    if (!row || seen.has(row.key)) return;

    if (kind === 'claude') seen.add(row.key);
    index.rows.push(row);
  };
}

function readIndexed(filePath: string, mtimeMs: number, kind: 'claude' | 'codex'): TranscriptIndex | null {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return null;
  }

  let index: TranscriptIndex = { v: VERSION, head: '', offset: 0, lines: 0, rows: [] };

  try {
    index.head = headOf(fd);

    // A packed rollout is read once, in full and by stream (indexPackedRollout): here only
    // what that reading kept. It runs to gigabytes, past what can be unpacked at once.
    if (filePath.endsWith(PACKED)) return savedIndex(filePath, index.head, kind);

    // The same start and at least as long as last time: the file that was read, grown.
    const saved = savedIndex(filePath, index.head, kind);
    if (saved && saved.offset <= fstatSync(fd).size) index = saved;

    const startedAt = index.offset;
    const take = lineTaker(index, filePath, mtimeMs, kind);

    const { offset, tail } = readLines(fd, index.offset, take);
    index.offset = offset;

    // A last line with no newline: counted if it is already whole, left for next time if
    // it is still being written.
    if (tail) {
      let isWhole = true;
      try {
        JSON.parse(tail.toString('utf-8'));
      } catch {
        isWhole = false;
      }

      if (isWhole) {
        take(tail);
        index.offset = offset + tail.length;
      }
    }

    if (index.offset !== startedAt) {
      try {
        writeIndexFile(indexPath(filePath), index);
      } catch {
        // the index only saves time: without it the next scan reads from the top again
      }
    }
  } catch {
    // A read that failed midway. What was found stands; nothing is saved, so the next
    // scan picks up from where the last saved one stopped.
  } finally {
    closeSync(fd);
  }

  return index;
}

// ponytail: one JSON object per request, so the index runs to ~250 bytes a request and is
// rewritten whole when its file grows; pack rows as arrays over a string table if the size
// or the rewrite of a long-lived session's index starts to show.

/** The ending of a rollout codex packed (0.156+): zstd over the same lines. */
const PACKED = '.jsonl.zst';

/** Whether a file name is a codex rollout's, plain or packed. */
export function isRolloutName(name: string): boolean {
  return name.startsWith('rollout-') && (name.endsWith('.jsonl') || name.endsWith(PACKED));
}

/** The session a rollout is named after: `rollout-<date>-<session id>.jsonl[.zst]`. */
function rolloutId(filePath: string): string {
  const name = basename(filePath).replace(/\.jsonl(\.zst)?$/, '');

  return /[0-9a-fA-F-]{36}$/.exec(name)?.[0] ?? name;
}

/** Whether a packed rollout was read already: what indexPackedRollout kept is still its. */
export function packedRolloutKept(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r');
    try {
      return savedIndex(filePath, headOf(fd), 'codex') !== null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return true; // gone or unreadable: nothing to read
  }
}

/**
 * Read a packed rollout once, by stream, and keep its model calls the way readIndexed
 * keeps a plain one's. Packed rollouts run to gigabytes and never change again, so a
 * scan takes only what was kept. Whether it was read now: false when it was kept
 * already, or this Node has no zstd (before 22.15).
 */
export async function indexPackedRollout(filePath: string, mtimeMs: number): Promise<boolean> {
  const unpack = (zlib as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress;
  if (!unpack || packedRolloutKept(filePath)) return false;

  let index: TranscriptIndex;
  try {
    const fd = openSync(filePath, 'r');
    try {
      index = { v: VERSION, head: headOf(fd), offset: 0, lines: 0, rows: [] };
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }

  const take = lineTaker(index, filePath, mtimeMs, 'codex');
  const source = createReadStream(filePath);
  const lines = source.pipe(unpack());
  source.on('error', (err) => (lines as unknown as { destroy(e: Error): void }).destroy(err));

  try {
    let carry: Buffer[] = [];
    for await (const chunk of lines) {
      const buf = chunk as Buffer;
      let start = 0;
      for (let end = buf.indexOf(10); end !== -1; end = buf.indexOf(10, start)) {
        take(carry.length > 0 ? Buffer.concat([...carry, buf.subarray(start, end)]) : buf.subarray(start, end));
        carry = [];
        start = end + 1;
      }
      if (start < buf.length) carry.push(Buffer.from(buf.subarray(start)));
      index.offset += buf.length;
    }
    if (carry.length > 0) take(Buffer.concat(carry));

    writeIndexFile(indexPath(filePath), index);
  } catch {
    return false; // a damaged file, or a full disk: tried again next time
  }

  return true;
}

/** Every request a claude transcript records, each once. */
export function usageRows(filePath: string, mtimeMs: number): UsageRow[] {
  return readIndexed(filePath, mtimeMs, 'claude')?.rows ?? [];
}

/** A codex session as its rollout tells it: every model call, and where the session came from. */
export interface CodexCalls {
  sessionId: string;
  forkedFrom?: string;
  parent?: string;
  rows: UsageRow[];
}

export function codexCalls(filePath: string, mtimeMs: number): CodexCalls {
  const index = readIndexed(filePath, mtimeMs, 'codex');

  return { sessionId: index?.codex?.sessionId || rolloutId(filePath), forkedFrom: index?.codex?.forkedFrom, parent: index?.codex?.parent, rows: index?.rows ?? [] };
}

/** What a scan remembers about one file, so the next scan need not open it again. */
export interface FileNote {
  size: number;
  mtimeMs: number;
  /** Not a conversation (a background helper's own transcript: a subagent, a plugin's run). */
  skip?: boolean;
  /** Such a helper's spend, summed: see helperUsage. */
  bg?: HelperUsage[];
}

/** A background helper's spend in one session on one model. */
export interface HelperUsage {
  sessionId: string;
  model: string;
  /** The last request's time. */
  at: number;
  cwd: string | null;
  usage: UsageRow['usage'];
  requests: number;
  /** The effort these requests ran at: each effort is a sum of its own. */
  effort?: string;
  /** Cache misses by cause: requests, input tokens written again, and the part of those
   *  kept for an hour. */
  misses?: Record<string, [number, number, number]>;
}

/**
 * A helper transcript's requests, summed per session and model (and, for a model priced
 * by each request's prompt, per side of that line). There are tens of
 * thousands of these, each short-lived, and an index file for every one would be as
 * many files again; their requests appear in no other transcript, so the sums are
 * all a count needs.
 */
export function helperUsage(filePath: string, mtimeMs: number): HelperUsage[] {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return [];
  }

  const name = basename(filePath).replace(/\.jsonl$/, '');
  const seen = new Set<string>();
  const sums = new Map<string, HelperUsage>();
  let lines = 0;
  const take = (line: Buffer) => {
    lines++;
    if (line.subarray(0, REQUEST_RECORD.length).equals(REQUEST_RECORD) || !line.includes(MARKER)) return;

    let row: UsageRow | null;
    try {
      row = rowOf(line.toString('utf-8'), lines - 1, name, mtimeMs);
    } catch {
      return; // a line too long to hold as text
    }
    if (!row || seen.has(row.key)) return;
    seen.add(row.key);

    // A model priced by each request's prompt (Haiku 5.5) gets a sum per side of its line.
    const threshold = resolvePricing(row.model)?.longPrompt?.tokens;
    const isLong = threshold !== undefined && row.usage[0] + row.usage[1] + row.usage[2] > threshold;
    const key = `${row.sessionId}\n${row.model}\n${isLong}\n${row.effort ?? ''}`;
    const sum: HelperUsage = sums.get(key) ?? { sessionId: row.sessionId, model: row.model, at: row.at, cwd: row.cwd, usage: [0, 0, 0, 0, 0, 0], requests: 0, ...(row.effort && { effort: row.effort }) };
    sum.requests += 1;
    sum.at = Math.max(sum.at, row.at);
    sum.cwd ??= row.cwd;
    row.usage.forEach((n, i) => { sum.usage[i] += n; });
    if (row.miss) {
      const [cause, tokens] = row.miss;
      const miss = (sum.misses ??= {})[cause] ??= [0, 0, 0];
      miss[0] += 1;
      miss[1] += tokens;
      if (row.usage[5] > 0) miss[2] += tokens;
    }
    sums.set(key, sum);
  };

  try {
    const { tail } = readLines(fd, 0, take);
    if (tail) take(tail);
  } finally {
    closeSync(fd);
  }

  return [...sums.values()];
}

const NOTES_VERSION = 3;

/**
 * The notes kept between scans (`~/.aimux/usage-index/files.json`). A machine that has
 * run Claude Code for months holds tens of thousands of transcripts — nearly all of them
 * background helpers', which a scan used to open one by one just to set aside, every
 * time. Call `save()` once the scan is done.
 */
export function openScanNotes(): {
  get(path: string): FileNote | undefined;
  put(path: string, note: FileNote): void;
  /** After a scan of everything: forget the files it did not meet, and their indexes. */
  prune(met: Set<string>): void;
  save(): void;
} {
  const path = join(indexDir(), 'files.json');
  let files: Record<string, FileNote> = {};
  let isDirty = false;

  try {
    const saved = JSON.parse(readFileSync(path, 'utf-8'));
    // 2: a helper's sums keep the part of its cache writes kept for an hour.
    // 3: and the effort it ran at, and its cache misses by cause.
    if (saved.v === NOTES_VERSION && saved.files && typeof saved.files === 'object') files = saved.files;
  } catch {
    // first scan
  }

  return {
    get: (file) => files[file],
    put(file, note) {
      files[file] = note;
      isDirty = true;
    },
    // Transcripts are deleted in time (Claude Code clears old ones itself); what was kept
    // about them would otherwise stay for good. Only a scan of everything can tell.
    prune(met) {
      for (const file of Object.keys(files)) {
        if (met.has(file)) continue;

        delete files[file];
        isDirty = true;
      }

      const kept = new Set([...met].map(indexName));
      try {
        for (const name of readdirSync(indexDir())) {
          if (name !== 'files.json' && name.endsWith('.json') && !kept.has(name)) rmSync(join(indexDir(), name), { force: true });
        }
      } catch {
        // nothing indexed yet
      }
    },
    save() {
      if (!isDirty) return;

      try {
        writeIndexFile(path, { v: NOTES_VERSION, files });
      } catch {
        // the notes only save time
      }
    },
  };
}
