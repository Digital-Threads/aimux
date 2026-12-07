/**
 * What writing the prompt cache costs, per million tokens, at Anthropic's list price:
 * the input price twice for a cache kept an hour, 1.25 times for five minutes. A move
 * to another subscription writes the whole conversation into a cache there.
 *
 * The same figures as aimux's src/core/pricing.ts: a test there holds the two together.
 * Longest prefix first. Haiku 5.5 is at its long-prompt price: a conversation worth
 * moving is well past its 100K line.
 */
export const INPUT_PRICE: Array<[string, number]> = [
  ['claude-opus-5-5', 4],
  ['claude-opus-5', 5],
  ['claude-opus-4-8', 5],
  ['claude-opus-4-7', 5],
  ['claude-opus-4-6', 5],
  ['claude-opus-4-5', 5],
  ['claude-opus-4', 15],
  ['claude-opus', 4],
  ['claude-sonnet-5-5', 2],
  ['claude-sonnet-5', 2],
  ['claude-sonnet-4', 3],
  ['claude-sonnet', 2],
  ['claude-fable-5-2', 8],
  ['claude-fable-5-1', 10],
  ['claude-fable-5', 10],
  ['claude-fable', 8],
  ['claude-haiku-5-5', 0.5],
  ['claude-haiku', 1],
];

/** `Opus 5.5`, `opus`, `claude-opus-5-5[1m]` → `claude-opus-5-5`, `claude-opus`, … */
function modelId(model: string): string {
  const id = model.toLowerCase().replace(/\[.*?\]/g, '').trim().replace(/[\s.]+/g, '-');

  return id.startsWith('claude-') ? id : `claude-${id}`;
}

/** Dollars per million tokens written to the cache, or undefined for a model not listed. */
export function cacheWritePrice(model: string, ttl: '5m' | '1h'): number | undefined {
  const id = modelId(model);
  const input = INPUT_PRICE.find(([prefix]) => id.startsWith(prefix))?.[1];

  return input === undefined ? undefined : input * (ttl === '1h' ? 2 : 1.25);
}
