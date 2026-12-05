import { looksLikeSubcommand } from '../subcommand.js';
import type { CliAdapter } from './types.js';

export const claudeAdapter: CliAdapter = {
  id: 'claude',

  modelArgs({ model, fallbackModel, isSubcommand, userPassedModel, userPassedFallback }) {
    const args: string[] = [];
    if (model && !isSubcommand && !userPassedModel) {
      args.push('--model', model);
    }
    if (fallbackModel && !isSubcommand && !userPassedFallback) {
      args.push('--fallback-model', fallbackModel);
    }
    return args;
  },

  modelEnv(model) {
    return { ANTHROPIC_MODEL: model };
  },

  configDirEnv(profilePath, isSource): Record<string, string> {
    return isSource ? {} : { CLAUDE_CONFIG_DIR: profilePath };
  },

  isSubcommand(firstArg) {
    return looksLikeSubcommand(firstArg);
  },

  isShared(entry, configPrivate) {
    // A private file's companions (`policy-limits.json.signature.json`, `remote-settings.json.synced-at`)
    // belong to the same account: Claude Code writes them beside it.
    return !configPrivate.has(entry) && ![...configPrivate].some((p) => entry.startsWith(`${p}.`));
  },

  authArgs() {
    return ['auth', 'login'];
  },

  credentialsFile() {
    return '.credentials.json';
  },

  defaultSource() {
    return '~/.claude';
  },

  resumeArgs(sessionId, opts) {
    const args = ['--resume', sessionId];
    if (opts?.fork) args.push('--fork-session');
    return args;
  },

  headlessArgs(prompt) {
    return ['-p', prompt];
  },

  headlessCaptureToFile: false,

  globalArgs() {
    return [];
  },

  extraLinks() {
    return [];
  },
};
