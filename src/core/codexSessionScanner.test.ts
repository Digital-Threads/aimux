import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import { scanCodexInteractive } from './codexSessionScanner.js';

const TEST_DIR = join(tmpdir(), `aimux-codex-scan-${Date.now()}`);
const SRC = join(TEST_DIR, 'codex');

function rollout(dir: string, file: string, records: unknown[]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

beforeEach(() => {
  mkdirSync(SRC, { recursive: true });
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('scanCodexInteractive', () => {
  it('returns empty when there is no sessions dir', () => {
    expect(scanCodexInteractive(SRC)).toEqual([]);
  });

  it('extracts sessionId, cwd, createdAt and the first user message as intent', () => {
    rollout(join(SRC, 'sessions', '2026', '06', '18'), 'rollout-2026-06-18T14-05-17-019eda31-3172-7182-98a4-6c86e3c1ad6c.jsonl', [
      { timestamp: '2026-06-18T10:05:23.926Z', type: 'session_meta', payload: { id: '019eda31-3172-7182-98a4-6c86e3c1ad6c', cwd: '/home/u/proj' } },
      { timestamp: '2026-06-18T10:05:24.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the auth bug' }] } },
      { timestamp: '2026-06-18T10:05:25.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'sure' }] } },
    ]);

    const out = scanCodexInteractive(SRC);
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('019eda31-3172-7182-98a4-6c86e3c1ad6c');
    expect(out[0].cwd).toBe('/home/u/proj');
    expect(out[0].intent).toBe('fix the auth bug');
    expect(out[0].events).toBe(2);
    expect(out[0].createdAtMs).toBe(Date.parse('2026-06-18T10:05:23.926Z'));
  });

  it('skips codex context preamble (environment_context / AGENTS.md) for the intent', () => {
    rollout(join(SRC, 'sessions', '2026', '06', '19'), 'rollout-2026-06-19T08-00-00-22222222-2222-2222-2222-222222222222.jsonl', [
      { timestamp: '2026-06-19T08:00:00.000Z', type: 'session_meta', payload: { id: '22222222-2222-2222-2222-222222222222', cwd: '/p' } },
      { timestamp: '2026-06-19T08:00:01.000Z', type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>\ncwd=/p\n</environment_context>' }] } },
      { timestamp: '2026-06-19T08:00:02.000Z', type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /p' }] } },
      { timestamp: '2026-06-19T08:00:03.000Z', type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'refactor the parser' }] } },
    ]);
    const out = scanCodexInteractive(SRC);
    expect(out).toHaveLength(1);
    expect(out[0].intent).toBe('refactor the parser');
  });

  it('falls back to the first user message when every one looks like preamble', () => {
    rollout(join(SRC, 'sessions', '2026', '06', '19'), 'rollout-2026-06-19T09-00-00-33333333-3333-3333-3333-333333333333.jsonl', [
      { timestamp: '2026-06-19T09:00:00.000Z', type: 'session_meta', payload: { id: '33333333-3333-3333-3333-333333333333', cwd: '/p' } },
      { timestamp: '2026-06-19T09:00:01.000Z', type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>only</environment_context>' }] } },
    ]);
    const out = scanCodexInteractive(SRC);
    expect(out[0].intent).toBe('<environment_context>only</environment_context>');
  });

  it('falls back to the UUID in the filename when session_meta is missing an id', () => {
    rollout(join(SRC, 'sessions', '2026', '06', '18'), 'rollout-2026-06-18T09-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl', [
      { timestamp: '2026-06-18T09:00:00.000Z', type: 'session_meta', payload: { cwd: '/x' } },
    ]);
    const out = scanCodexInteractive(SRC);
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });

  it('honors the scan window when a clock is provided', () => {
    const day = 86_400_000;
    const now = Date.parse('2026-06-18T12:00:00.000Z');
    const dir = join(SRC, 'sessions', '2026', '06', '18');
    const file = 'rollout-2026-06-18T11-00-00-11111111-1111-1111-1111-111111111111.jsonl';
    rollout(dir, file, [
      { timestamp: '2026-06-18T11:00:00.000Z', type: 'session_meta', payload: { id: '11111111-1111-1111-1111-111111111111', cwd: '/y' } },
    ]);
    // Pin the file's mtime to the test clock. Left at the real "now", the check below
    // only held until 100 days after 2026-06-18 — the test expired on its own.
    utimesSync(join(dir, file), now / 1000, now / 1000);
    const recent = scanCodexInteractive(SRC, { now, windowDays: 1 });
    expect(recent).toHaveLength(1);
    // A 100-day window cutoff in the FUTURE relative to mtime would exclude it.
    const excluded = scanCodexInteractive(SRC, { now: now + 100 * day, windowDays: 1 });
    expect(excluded).toHaveLength(0);
  });
});

describe('scanCodexInteractive and compressed rollouts', () => {
  // codex 0.156+ packs old sessions into rollout-*.jsonl.zst; the start is enough to list one.
  const ID = '44444444-4444-4444-4444-444444444444';
  const records = [
    { timestamp: '2026-06-20T08:00:00.000Z', type: 'session_meta', payload: { id: ID, cwd: '/packed' } },
    { timestamp: '2026-06-20T08:00:01.000Z', type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'ship the fix' }] } },
  ];
  const dir = () => join(SRC, 'sessions', '2026', '06', '20');
  const pack = (file: string) => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), file), zstdCompressSync(Buffer.from(records.map((r) => JSON.stringify(r)).join('\n') + '\n')));
  };

  it('lists a compressed session with its id, folder and first prompt', () => {
    pack(`rollout-2026-06-20T08-00-00-${ID}.jsonl.zst`);

    expect(scanCodexInteractive(SRC)).toMatchObject([{ sessionId: ID, cwd: '/packed', intent: 'ship the fix' }]);
  });

  it('lists a session once while codex still has both its plain and packed file', () => {
    pack(`rollout-2026-06-20T08-00-00-${ID}.jsonl.zst`);
    rollout(dir(), `rollout-2026-06-20T08-00-00-${ID}.jsonl`, records);

    expect(scanCodexInteractive(SRC)).toHaveLength(1);
  });
});
