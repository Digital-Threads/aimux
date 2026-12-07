export {
  loadConfig,
  saveConfig,
  createDefaultConfig,
  addProfile,
  removeProfile,
  profileNotFound,
  getProfile,
  getSourceProfile,
  sourceFor,
  validateConfig,
  loadHistory,
  saveHistory,
  recordHistory,
  getLastProfile,
  resolveProfileForDir,
  configExists,
  ensureAimuxDir,
  ensureProfileDir,
  leftoverProfileDirs,
} from './config.js';


export {
  expandHome,
  getAimuxDir,
  getConfigPath,
  getHistoryPath,
  getProfilesDir,
  setAimuxDir,
  standInHome,
} from './paths.js';

export {
  getSharedElements,
  getPrivateElements,
  syncProfile,
  syncAllProfiles,
  checkProfileHealth,
  checkAllProfiles,
} from './symlinks.js';

export type { SyncResult, HealthReport } from './symlinks.js';

export {
  detectClaudeDirs,
  detectCodex,
  detectGemini,
  initFromSource,
  initAutoDetect,
} from './init.js';

export type { DetectedDir, InitResult } from './init.js';

export { baseEnvFor, buildRunParams, launchProfile, runProfileHeadless, looksLikeSubcommand, parseDotenv, loadProfileEnv, profileSetupToken } from './run.js';
export type { RunOptions, RunParams, HeadlessOptions, HeadlessResult } from './run.js';
export { adapterFor } from './adapters/index.js';
export type { CliAdapter } from './adapters/index.js';
export { detectShell, parseShell, buildSwitchEnv, renderShellExports, renderShellInit, posixQuote } from './shellSwitch.js';
export type { SupportedShell, RenderExportsOptions } from './shellSwitch.js';
export { openSession, buildSessionArgs } from './liveSession.js';
export type { OpenSessionOptions, SessionEvent, TurnResult, LiveSession } from './liveSession.js';

export {
  collectApiCredentials,
  collectProviderCredentials,
  collectSetupToken,
  validateSetupToken,
  extractSetupToken,
  setupTokenAddError,
  setupTokenUpdateError,
  inheritedSetupTokenWarning,
  shellTokenToDrop,
  SETUP_TOKEN_ENV,
  providerEnv,
  PROVIDER_PRESETS,
  writeProfileDotEnv,
  mergeProfileDotEnv,
  checkDotenvPermissions,
  seedClaudeOnboarding,
  seedApiClaudeJson,
  API_MODEL_DEFAULTS,
  isAffirmative,
  confirm,
} from './apiProfile.js';
export type { ProviderPreset } from './apiProfile.js';

export { summarizeUsage, usageWithCauses, usageBySession, usageReport, parseSinceDuration, totalTokens, warmCompressedRollouts } from './usage.js';
export type { CostCauses } from './usage.js';
export type { UsageReport, UsageSlice } from './usage.js';
export type { ProfileUsageSummary, SessionUsageSummary, UsageOptions, UsageTotals } from './usage.js';

export { readProfileAutoMode } from './autoMode.js';
export type { AutoModeStatus } from './autoMode.js';

export { limitsInsight, windowPace } from './insights.js';
export type { LimitsInsight, ProfileInsight, Verdict, WindowPace } from './insights.js';
export { limitsHistory, recordLimits } from './limitsHistory.js';
export type { LimitsReading } from './limitsHistory.js';
export { fetchRateLimits, limitsSnapshot, fmtPct, parseRateLimitHeaders, parseCodexUsage, classifyProfile, rateLimitProfiles, pctColor, formatResetAt, probeError, pickFreestProfile, claudeVersion, versionAtLeast, RENEW_MIN_CLAUDE, fetchServiceStatus, setupTokenWorks } from './limits.js';
export { makeSetupToken } from './setupToken.js';
export type { RateLimitStatus, RateLimitProbe, ProfileKind } from './limits.js';

export { estimateCost, resolvePricing, hasPricing } from './pricing.js';
export { readMemory, exportMemory, memoryOverview, projectDirName } from './memory.js';
export type { ModelPricing } from './pricing.js';

export { unifyAllSessions, cachedUnifiedSessions, deriveName } from './unifiedSessions.js';
export type { UnifiedSession } from './unifiedSessions.js';

export { handoffSession, buildHandoffPrompt, buildSummarizePrompt, readTranscript } from './handoff.js';
export type { HandoffDeps, HandoffResult } from './handoff.js';

export { loadActiveProfile, saveActiveProfile, getActiveProfilePath } from './activeProfile.js';

export { formatTranscript } from './logs.js';

export { sessionOwners, ownerAt, sessionTouchedSince, followProcessSession, findTranscript, sessionQuotaHit, promptSince } from './sessionMarkers.js';
export type { QuotaHit, SessionOwner } from './sessionMarkers.js';
export { planContinuation, continuationArgs, sessionIdFromArgs, codexContinuationArgs, codexSessionIdFromArgs, printContinuationArgs, withSessionId, CARRY_ON_PROMPT, runWithContinuation } from './continuation.js';
export { codexQuotaHit, followCodexSession } from './codexMarkers.js';
export type { LaunchResult, RunDeps } from './continuation.js';
export type { ContinuationPlan } from './continuation.js';
export { openSplit, keepOpenOnFailure } from './split.js';
export type { SplitOptions, SplitDeps } from './split.js';
export { startDashboard, liveData, openBrowser, browserCommand } from './dashboard.js';
export type { AimuxData, Dashboard, UsageWindow } from './dashboard.js';
export { mcpReply, serveMcp } from './mcp.js';
export { setModEverywhere, modIsOn, linkMod, modLink } from './modInstall.js';
