#!/usr/bin/env node
/**
 * zcode-bridge.js - Cross-OS ZCode runtime discovery and pure JSON-RPC 2.0 bridge.
 *
 * Design principles:
 *  - Zero external dependencies (Node.js 18+ built-ins only)
 *  - Single first-class transport: ZCode's native `app-server --stdio` (NDJSON JSON-RPC 2.0)
 *  - Cross-OS discovery (Windows / macOS / Linux) with provider-config env injection
 *  - Surrogate-safe UTF-16 truncation, secret redaction, fail-closed permission routing,
 *    AbortSignal cancellation, stateful turn management, idle reaping, and process-tree cleanup
 */
'use strict';

const { spawn, spawnSync, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const ALLOWED_MODES = new Set(['guarded', 'plan', 'yolo']);

const DEFAULT_WAIT_MS = 120 * 1000;
const MAX_WAIT_MS = 150 * 1000;
const IDLE_REAP_MS = 15 * 60 * 1000;
const MAX_DENIES_PER_TURN = 3;
const MAX_TOOL_TRACE_ITEMS = 60;
const MAX_TOOL_TRACE_HEAD_ITEMS = 5;
const MAX_TOOL_TRACE_TAIL_ITEMS = 25;
const STDERR_RING_MAX_CHARS = 16384;
const DEFAULT_RPC_TIMEOUT_MS = 60 * 1000;
const SETUP_LONG_TIMEOUT_MS = 45 * 1000;
const SETUP_OP_TIMEOUT_MS = 20 * 1000;
const STOP_WAIT_MS = 3000;
const FINISHED_TURN_TTL_MS = 5 * 60 * 1000;
const MAX_STREAMED_TEXT_CHARS = 1024 * 1024;
const TURN_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const TURN_MAX_DURATION_MS = 30 * 60 * 1000;
const READ_SESSION_MESSAGE_MAX_CHARS = 1500;
const READ_SESSION_MESSAGE_HEAD_CHARS = 300;
const RUNNING_RESPONSE_TAIL_CHARS = 500;
const RUNNING_TOOLS_LIMIT = 8;
const USER_INPUT_SUMMARY_MAX_CHARS = 300;
const UNEXPANDED_PLACEHOLDER = /\$\{[A-Za-z0-9_]+\}/;
const UNVERIFIED_THOUGHT_WARNING =
  'thoughtLevel could not be verified because the model catalog did not advertise reasoningLevels.';

const RUNTIME_PREFS = {
  nativeSearchEnhancementsEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
  toolSearchMode: 'off',
  modelContextBudgetStrategy: 'preflight-v1',
  appControlEnabled: false,
};

// ---------------------------------------------------------------------------
// Surrogate-safe UTF-16 & value helpers
// ---------------------------------------------------------------------------

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Return at most `maxUnits` UTF-16 code units from the start of `str` without splitting
 * a surrogate pair across the cut point.
 */
function slicePrefix(str, maxUnits) {
  const s = typeof str === 'string' ? str : String(str ?? '');
  const n = Number(maxUnits);
  if (!Number.isFinite(n) || n <= 0 || !s) return '';
  let end = Math.min(s.length, Math.trunc(n));
  if (end < s.length && isHighSurrogate(s.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end > 0 ? s.slice(0, end) : '';
}

/**
 * Return at most `maxUnits` UTF-16 code units from the end of `str` without splitting
 * a surrogate pair across the cut point.
 */
function sliceSuffix(str, maxUnits) {
  const s = typeof str === 'string' ? str : String(str ?? '');
  const n = Number(maxUnits);
  if (!Number.isFinite(n) || n <= 0 || !s) return '';
  const keep = Math.min(s.length, Math.trunc(n));
  let start = s.length - keep;
  if (start > 0 && isLowSurrogate(s.charCodeAt(start))) {
    start += 1;
  }
  return start < s.length ? s.slice(start) : '';
}

/**
 * Replace any unpaired UTF-16 surrogates with U+FFFD so JSON serialization never emits
 * lone `\ud800-\udfff` escapes onto strict UTF-8 / I-JSON transports.
 */
function sanitizeWellFormed(str) {
  const s = typeof str === 'string' ? str : String(str ?? '');
  if (!s) return '';
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();

  let needsFix = false;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      needsFix = true;
      break;
    }
  }
  if (!needsFix) return s;

  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < s.length && isLowSurrogate(s.charCodeAt(i + 1))) {
        out += s.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (isLowSurrogate(code)) {
      out += '\uFFFD';
    } else {
      out += s[i];
    }
  }
  return out;
}

function isFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isExecutable(p) {
  if (!isFile(p)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (process.platform === 'win32') return ra.toLowerCase() === rb.toLowerCase();
  return ra === rb;
}

/**
 * True when `targetPath` is strictly inside `rootDir`. With `allowRoot`, equality is accepted too.
 * Handles Windows drive/UNC/case semantics and sibling-prefix traps.
 */
function isPathInside(targetPath, rootDir, { allowRoot = false } = {}) {
  if (!targetPath || !rootDir) return false;
  let target = path.resolve(targetPath);
  let root = path.resolve(rootDir);
  if (process.platform === 'win32') {
    target = target.toLowerCase();
    root = root.toLowerCase();
  }
  if (target === root) return allowRoot;
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function clampInt(value, min, max, fallback = min) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const truncated = Math.trunc(n);
  return Math.min(max, Math.max(min, truncated));
}

function formatDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return `${ms}ms`;
  if (n >= 60000 && n % 60000 === 0) return `${n / 60000}m`;
  if (n >= 1000) return `${Math.round(n / 1000)}s`;
  return `${n}ms`;
}

function toTrimmedString(value) {
  if (value === undefined || value === null) return '';
  return (typeof value === 'string' ? value : String(value)).trim();
}

function normalizeSingleLine(value) {
  return toTrimmedString(value).replace(/\s+/g, ' ');
}

function normalizeWaitMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WAIT_MS;
  return Math.min(Math.trunc(n), MAX_WAIT_MS);
}

function createAbortError(label) {
  const err = new Error(`Operation aborted${label ? `: ${label}` : ''}`);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * Safely normalize strings, parts arrays, and arbitrary objects into a string.
 * Never throws, including for circular objects.
 */
function normalizeResponseText(value, depth = 0) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (depth > 6) return '';
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) out += normalizeResponseText(item, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (Array.isArray(value.parts)) return normalizeResponseText(value.parts, depth + 1);
    if (Array.isArray(value.content)) return normalizeResponseText(value.content, depth + 1);
    if (value.response !== undefined) return normalizeResponseText(value.response, depth + 1);
    if (value.message !== undefined && typeof value.message !== 'object') {
      return normalizeResponseText(value.message, depth + 1);
    }
    try {
      return JSON.stringify(value);
    } catch {
      try {
        return String(value);
      } catch {
        return '';
      }
    }
  }
  try {
    return String(value);
  } catch {
    return '';
  }
}

function redactSensitive(text) {
  let out = typeof text === 'string' ? text : normalizeResponseText(text);
  if (!out) return '';
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <REDACTED>');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '<REDACTED>');
  out = out.replace(
    /\b(api[_-]?key|apikey|password|passwd|secret|access_token|refresh_token|auth_token)\b(\s*[=:]\s*)("?)([^\s"',;]+)/gi,
    '$1$2$3<REDACTED>',
  );
  out = out.replace(
    /\b(authorization)\b(\s*[=:]\s*)("?)(?!(?:Bearer|Basic)\s+<REDACTED>)([^\s"',;]+)/gi,
    '$1$2$3<REDACTED>',
  );
  // Only redact bare `token=...` assignments, not prose/syntax errors like `Unexpected token: }`.
  out = out.replace(/\b(token)\b(\s*=\s*)("?)([^\s"',;]+)/gi, '$1$2$3<REDACTED>');
  return out;
}

/**
 * Surrogate-safe head+tail truncation: preserves opening context (head) and the latest
 * conclusion (tail) within `maxChars` UTF-16 code units, with an omitted-unit marker.
 */
function truncateHeadTail(
  text,
  maxChars,
  headChars,
  markerFor = (omitted) => `\n[... truncated ${omitted} chars ...]\n`,
) {
  const value = typeof text === 'string' ? text : normalizeResponseText(text);
  const parsedLimit = Number(maxChars);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.trunc(parsedLimit) : 1500;
  if (!value || value.length <= limit) return value;

  const parsedHead = Number(headChars);
  const requestedHead = Number.isFinite(parsedHead) && parsedHead >= 0 ? Math.trunc(parsedHead) : 300;
  let headBudget = Math.min(requestedHead, limit);
  let headText = slicePrefix(value, headBudget);

  if (markerFor(value.length - headText.length).length >= limit) {
    return slicePrefix(value, limit);
  }

  let tailText = '';
  let marker = markerFor(value.length - headText.length);
  for (let i = 0; i < 4; i++) {
    headBudget = Math.min(requestedHead, Math.max(0, limit - marker.length));
    headText = slicePrefix(value, headBudget);
    const tailBudget = Math.max(0, limit - headText.length - marker.length);
    tailText = sliceSuffix(value, tailBudget);
    const omitted = Math.max(0, value.length - headText.length - tailText.length);
    const next = markerFor(omitted);
    if (next === marker) break;
    marker = next;
  }

  let out = `${headText}${marker}${tailText}`;
  if (out.length > limit) {
    const allowedTail = Math.max(0, limit - headText.length - marker.length);
    tailText = sliceSuffix(value, allowedTail);
    marker = markerFor(Math.max(0, value.length - headText.length - tailText.length));
    out = `${headText}${marker}${tailText}`;
    if (out.length > limit) {
      const tighterTail = Math.max(0, limit - headText.length - marker.length);
      tailText = sliceSuffix(value, tighterTail);
      out = `${headText}${marker}${tailText}`;
    }
  }
  return out.length <= limit ? out : slicePrefix(value, limit);
}

// ---------------------------------------------------------------------------
// cwd safety policy
// ---------------------------------------------------------------------------

function canonicalizeExistingPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * System-directory policy. High-risk roots block their entire subtree; a few broad
 * roots that commonly host legitimate projects (or macOS temp dirs) only block exact matches.
 */
function systemDirectoryPolicies() {
  if (process.platform === 'win32') {
    return [
      { dir: process.env.SystemRoot || 'C:\\Windows', subtree: true },
      { dir: 'C:\\Windows', subtree: true },
      { dir: process.env.ProgramFiles || 'C:\\Program Files', subtree: false },
      { dir: process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', subtree: false },
      { dir: 'C:\\Program Files', subtree: false },
      { dir: 'C:\\Program Files (x86)', subtree: false },
    ];
  }
  return [
    { dir: '/etc', subtree: true },
    { dir: '/bin', subtree: true },
    { dir: '/sbin', subtree: true },
    { dir: '/System', subtree: true },
    { dir: '/proc', subtree: true },
    { dir: '/sys', subtree: true },
    { dir: '/dev', subtree: true },
    { dir: '/root', subtree: true },
    { dir: '/var', subtree: false },
    { dir: '/usr', subtree: false },
    { dir: '/Library', subtree: false },
  ];
}

function assertInsideAllowedRoots(realTarget) {
  const rawRoots = process.env.ZCODE_ALLOWED_ROOTS;
  if (!rawRoots) return;
  const roots = rawRoots
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (roots.length === 0) return;

  const canonicalRoots = roots.map((root) => canonicalizeExistingPath(root));
  const allowed = canonicalRoots.some((root) => isPathInside(realTarget, root, { allowRoot: true }));
  if (!allowed) {
    throw new Error(
      `Working directory is outside ZCODE_ALLOWED_ROOTS: ${realTarget} (allowed roots: ${canonicalRoots.join(', ')})`,
    );
  }
}

/**
 * Validate and canonicalize a working directory. Rejects roots, the home directory itself,
 * system directories (with subtree protection for high-risk roots), and anything outside
 * ZCODE_ALLOWED_ROOTS when that variable is set.
 */
function validateCwd(rawCwd) {
  const cwdInput = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!cwdInput) {
    throw new Error('cwd is required and must be a non-empty absolute path');
  }
  if (!path.isAbsolute(cwdInput)) {
    throw new Error(`cwd must be an absolute path: ${rawCwd}`);
  }

  const resolved = path.resolve(cwdInput);
  if (!isDir(resolved)) {
    throw new Error(`Working directory does not exist or is not a directory: ${resolved}`);
  }

  const real = canonicalizeExistingPath(resolved);

  if (path.dirname(real) === real) {
    throw new Error(`Refusing to use the filesystem root as a working directory: ${real}`);
  }

  const home = os.homedir();
  if (home && samePath(real, canonicalizeExistingPath(home))) {
    throw new Error(`Refusing to use the user home directory as a working directory: ${real}`);
  }

  for (const policy of systemDirectoryPolicies()) {
    const sysReal = canonicalizeExistingPath(policy.dir);
    const blocked = policy.subtree
      ? isPathInside(real, sysReal, { allowRoot: true })
      : samePath(real, sysReal);
    if (blocked) {
      throw new Error(`Refusing to use a system directory as a working directory: ${real}`);
    }
  }

  assertInsideAllowedRoots(real);
  return real;
}

/**
 * Validate and canonicalize an optional workspace filter (`listSessions` / `readSession`).
 * Rejects relative paths (so they never resolve against the daemon's cwd) and enforces
 * `ZCODE_ALLOWED_ROOTS`.
 */
function resolveOptionalWorkspaceCwd(rawCwd) {
  if (rawCwd === undefined || rawCwd === null) return null;
  const trimmed = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!trimmed) return null;
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`cwd must be an absolute path: ${rawCwd}`);
  }
  const real = canonicalizeExistingPath(trimmed);
  assertInsideAllowedRoots(real);
  return real;
}

// ---------------------------------------------------------------------------
// Runtime discovery & offline provider-config merging
// ---------------------------------------------------------------------------

function findInPath(binNames) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function findZCodeScriptInResources(resourcesDir) {
  if (!isDir(resourcesDir)) return null;
  for (const rel of [['glm', 'zcode.cjs'], ['zcode.cjs']]) {
    const candidate = path.join(resourcesDir, ...rel);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function findResourcesDirFromEntrypoint(entrypoint) {
  let cur = path.dirname(path.resolve(entrypoint));
  for (let i = 0; i < 4; i++) {
    if (
      isFile(path.join(cur, 'config', 'provider', 'zcode-builtin.json')) ||
      isFile(path.join(cur, 'provider', 'zcode-builtin.json'))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveBuiltinProviderConfig(entrypoint, resourcesDir) {
  const envPath = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  if (envPath && isFile(envPath)) return envPath;

  const cliDir = path.dirname(path.resolve(entrypoint));
  const candidates = [
    resourcesDir && path.join(resourcesDir, 'config', 'provider', 'zcode-builtin.json'),
    resourcesDir && path.join(resourcesDir, 'provider', 'zcode-builtin.json'),
    path.join(cliDir, 'provider', 'zcode-builtin.json'),
    path.resolve(cliDir, '..', 'config', 'provider', 'zcode-builtin.json'),
  ].filter(Boolean);
  return candidates.find(isFile) || null;
}

function resolvePersonalProviderConfig() {
  const envPath = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  if (envPath && isFile(envPath)) return envPath;
  const baseDir = process.env.ZCODE_DATA_BASE_DIR || os.homedir();
  const candidate = path.join(baseDir, '.zcode', 'v2', 'provider_config.json');
  return isFile(candidate) ? candidate : null;
}

/**
 * Reasoning levels are advertised either as plain strings (`['low', 'high']`) or as
 * `{ value: 'low' }` objects. Normalize both shapes, drop unusable entries, and keep order.
 */
function normalizeReasoningLevels(raw) {
  if (!Array.isArray(raw)) return [];
  const levels = [];
  for (const level of raw) {
    const value = typeof level === 'string' ? level : level?.value;
    if (typeof value === 'string' && value.length > 0 && !levels.includes(value)) {
      levels.push(value);
    }
  }
  return levels;
}

function readProviderConfigObject(filePath) {
  if (!filePath || !isFile(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const cfg = raw?.config || raw;
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : null;
  } catch {
    return null;
  }
}

function isProviderUsable(provider) {
  if (!provider) return true;
  if (provider.enabled === false) return false;
  if (provider.hasAccess && provider.access && typeof provider.access === 'object') {
    if (provider.access.type === 'zhipu-account') {
      return provider.access.entitled === true;
    }
    if (provider.access.type === 'api-key' || provider.access.type === 'zhipu-coding-plan-api-key') {
      return typeof provider.access.apiKey === 'string' && provider.access.apiKey.trim().length > 0;
    }
  }
  return true;
}

/**
 * Merge ordered provider-config layers (base `builtin` -> override `personal`) and project
 * non-sensitive model metadata. Never returns API keys or credentials.
 *
 *Merging rules before usability filtering ensures a signed-in Z.AI/BigModel user whose
 * `provider_config.json` supplies `{ access: { entitled: true } }` inherits `builtinModelIds`
 * from `zcode-builtin.json`, while unentitled `account:*` slots, keyless API providers,
 * and `enabled: false` providers/models are excluded.
 */
function buildConfiguredCatalogFromLayers(layers) {
  const validLayers = layers.filter(Boolean);
  if (validLayers.length === 0) return [];

  const providers = new Map();
  for (const cfg of validLayers) {
    for (const pr of cfg?.providerConfigRules?.providerRules || []) {
      if (!pr?.providerId) continue;
      const prev = providers.get(pr.providerId);
      const prCfg = pr.config && typeof pr.config === 'object' ? pr.config : {};
      const hasNewAccess = Object.prototype.hasOwnProperty.call(prCfg, 'access') && prCfg.access !== null;
      const mergedAccess = hasNewAccess
        ? { ...(prev?.access || {}), ...(typeof prCfg.access === 'object' ? prCfg.access : {}) }
        : prev?.access || null;

      const explicitOrder = Array.isArray(prCfg.modelOrder) ? prCfg.modelOrder : prev?.explicitOrder || null;
      const personalIds = Array.isArray(prCfg.personalModelIds)
        ? prCfg.personalModelIds
        : prev?.personalIds || null;
      const builtinIds = Array.isArray(prCfg.builtinModelIds) ? prCfg.builtinModelIds : prev?.builtinIds || null;

      providers.set(pr.providerId, {
        providerId: pr.providerId,
        providerName: pr.providerName || prev?.providerName || pr.providerId,
        enabled: pr.enabled !== undefined ? pr.enabled : prev?.enabled ?? true,
        hasAccess: Boolean(prev?.hasAccess || hasNewAccess),
        access: mergedAccess,
        explicitOrder,
        personalIds,
        builtinIds,
        modelOrder: explicitOrder || personalIds || builtinIds || [],
      });
    }
  }

  const identityOf = (providerId, modelId) => `${providerId || ''}/${modelId}`;
  const effectiveRules = new Map();

  const collectLayerModelRules = (cfg) => [
    ...(cfg?.modelConfigRules?.builtinProviderModelRules || []),
    ...(cfg?.modelConfigRules?.providerModelRules || []),
    ...(cfg?.modelConfigRules?.manualProviderModelRules || []),
  ];

  // Apply base -> override so personal rules (and later duplicate rules in the same file) win.
  for (const cfg of validLayers) {
    for (const mr of collectLayerModelRules(cfg)) {
      if (!mr?.modelId) continue;
      const id = identityOf(mr.providerId, mr.modelId);
      const prev = effectiveRules.get(id);
      const mrCfg = mr.config && typeof mr.config === 'object' ? mr.config : {};
      const nextEnabled = mrCfg.enabled !== undefined ? mrCfg.enabled : prev?.enabled ?? true;
      const nextContext =
        mrCfg.properties?.contextWindow !== undefined
          ? mrCfg.properties.contextWindow || null
          : prev?.contextWindow ?? null;
      const rawLevels = mrCfg.optionSpecs?.reasoningLevel?.values;
      const nextLevels = rawLevels !== undefined ? normalizeReasoningLevels(rawLevels) : prev?.reasoningLevels ?? [];

      effectiveRules.set(id, {
        providerId: mr.providerId || null,
        modelId: mr.modelId,
        enabled: nextEnabled,
        contextWindow: nextContext,
        reasoningLevels: nextLevels,
      });
    }
  }

  const models = [];
  const seen = new Set();

  const pushCandidate = (providerId, modelId) => {
    if (!modelId) return;
    const provider = providerId ? providers.get(providerId) : null;
    if (provider && !isProviderUsable(provider)) return;

    const id = identityOf(providerId, modelId);
    if (seen.has(id)) return;

    const rule = effectiveRules.get(id);
    if (rule && rule.enabled === false) return;

    seen.add(id);
    models.push({
      modelId,
      providerId: providerId || null,
      providerName: provider?.providerName || null,
      contextWindow: rule?.contextWindow ?? null,
      reasoningLevels: rule?.reasoningLevels ?? [],
      enabled: true,
      key: providerId ? `${providerId}/${modelId}` : modelId,
      label: modelId,
    });
  };

  // Emit highest-priority layer (personal) first, then lower-priority layers (builtin).
  for (let i = validLayers.length - 1; i >= 0; i--) {
    const cfg = validLayers[i];
    for (const mr of [
      ...(cfg?.modelConfigRules?.providerModelRules || []),
      ...(cfg?.modelConfigRules?.manualProviderModelRules || []),
      ...(cfg?.modelConfigRules?.builtinProviderModelRules || []),
    ]) {
      if (!mr?.modelId) continue;
      pushCandidate(mr.providerId || null, mr.modelId);
    }
    for (const pr of cfg?.providerConfigRules?.providerRules || []) {
      if (!pr?.providerId) continue;
      const mergedProvider = providers.get(pr.providerId);
      if (!mergedProvider || !Array.isArray(mergedProvider.modelOrder)) continue;
      for (const modelId of mergedProvider.modelOrder) {
        pushCandidate(mergedProvider.providerId, modelId);
      }
    }
  }

  return models;
}

/**
 * Inspect a single provider-config file (`provider_config.json` or `zcode-builtin.json`).
 */
function inspectConfiguredModels(configPath) {
  const filePath = configPath || resolvePersonalProviderConfig();
  const cfg = readProviderConfigObject(filePath);
  return cfg ? buildConfiguredCatalogFromLayers([cfg]) : [];
}

/**
 * Merge bundled (`zcode-builtin.json`) and personal (`provider_config.json`) provider rules
 * for offline fallback. Personal rules overlay builtin rules before usability filtering.
 */
function loadOfflineModelCatalog(spec = {}) {
  const builtinCfg = spec.builtinConfigFile ? readProviderConfigObject(spec.builtinConfigFile) : null;
  const personalCfg = spec.personalConfigFile ? readProviderConfigObject(spec.personalConfigFile) : null;
  return buildConfiguredCatalogFromLayers([builtinCfg, personalCfg]);
}

function desktopResourceDirs(platform, home) {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Programs', 'ZCode', 'resources'),
      path.join(localAppData, 'ZCode', 'resources'),
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'ZCode', 'resources'),
    ];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/ZCode.app/Contents/Resources',
      path.join(home, 'Applications', 'ZCode.app', 'Contents', 'Resources'),
    ];
  }
  return [
    '/opt/ZCode/resources',
    '/opt/zcode/resources',
    '/usr/lib/zcode/resources',
    '/usr/share/zcode/resources',
    path.join(home, '.local', 'share', 'ZCode', 'resources'),
    path.join(home, '.local', 'share', 'zcode', 'resources'),
  ];
}

/**
 * Auto-discover the ZCode entrypoint across Windows, macOS, and Linux.
 * Order: explicit override / ZCODE_CLI -> PATH -> Desktop app bundle -> POSIX common paths.
 */
function discoverZCode(overrides = {}) {
  const platform = process.platform;
  const home = os.homedir();
  const nodeBin = overrides.nodeBin || process.env.ZCODE_NODE || process.execPath;

  let entrypoint = overrides.cliPath || process.env.ZCODE_CLI || null;
  let source = entrypoint ? 'env/override' : null;
  let resourcesDir = null;

  if (entrypoint && !isFile(entrypoint)) {
    throw new Error(`Configured ZCODE_CLI does not exist: ${entrypoint}`);
  }

  if (!entrypoint) {
    // The POSIX npm shim `zcode` is not directly spawnable on Windows (no shebang
    // handling in CreateProcess), so only the native executable is a valid match there.
    const names = platform === 'win32' ? ['zcode.exe'] : ['zcode'];
    const found = findInPath(names);
    if (found) {
      entrypoint = found;
      source = 'PATH';
    }
  }

  if (!entrypoint) {
    for (const rDir of desktopResourceDirs(platform, home)) {
      const script = findZCodeScriptInResources(rDir);
      if (script) {
        entrypoint = script;
        resourcesDir = rDir;
        source = 'desktop-bundle';
        break;
      }
    }
  }

  if (!entrypoint && platform !== 'win32') {
    for (const candidate of [
      '/opt/homebrew/bin/zcode',
      '/usr/local/bin/zcode',
      path.join(home, '.local', 'bin', 'zcode'),
    ]) {
      if (isExecutable(candidate)) {
        entrypoint = candidate;
        source = 'common-bin';
        break;
      }
    }
  }

  if (!entrypoint) {
    throw new Error(
      'Unable to locate ZCode. Install ZCode Desktop/CLI or set ZCODE_CLI to the path of zcode.cjs (or the zcode executable).',
    );
  }

  if (!resourcesDir) resourcesDir = findResourcesDirFromEntrypoint(entrypoint);

  const ext = path.extname(entrypoint).toLowerCase();
  const isNodeScript = ext === '.cjs' || ext === '.js' || ext === '.mjs';
  const builtinConfigFile = resolveBuiltinProviderConfig(entrypoint, resourcesDir);
  const personalConfigFile = resolvePersonalProviderConfig();

  const env = { ...process.env };
  if (builtinConfigFile) {
    if (!isFile(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinConfigFile;
    }
    if (!isFile(env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE)) {
      env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = builtinConfigFile;
    }
  }
  if (personalConfigFile && !isFile(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)) {
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personalConfigFile;
  }

  return {
    platform,
    arch: process.arch,
    nodeVersion: process.version,
    source,
    entrypoint,
    resourcesDir,
    builtinConfigFile,
    personalConfigFile,
    command: isNodeScript ? nodeBin : entrypoint,
    baseArgs: isNodeScript ? [entrypoint] : [],
    env,
  };
}

// ---------------------------------------------------------------------------
// Process tree cleanup
// ---------------------------------------------------------------------------

const liveChildren = new Set();
let exitHookRegistered = false;

function ensureExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', () => {
    for (const child of liveChildren) {
      try {
        killProcessTreeSync(child);
      } catch {
        // never throw from an exit hook
      }
    }
    liveChildren.clear();
  });
}

function closeChildStdin(child) {
  try {
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.end();
    }
  } catch {
    // ignore
  }
}

function killProcessTreeSync(child) {
  if (!child || !child.pid) return;
  closeChildStdin(child);
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // ignore
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  closeChildStdin(child);
  if (process.platform === 'win32') {
    try {
      const killer = execFile(
        'taskkill',
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000 },
        () => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          } catch {
            // ignore
          }
        },
      );
      killer.unref?.();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  const killTimer = setTimeout(() => {
    try {
      killProcessTreeSync(child);
    } catch {
      // ignore
    }
  }, 1500);
  killTimer.unref?.();
  if (typeof child.once === 'function') {
    child.once('close', () => clearTimeout(killTimer));
  }
}

// ---------------------------------------------------------------------------
// Plugin settings persistence
// ---------------------------------------------------------------------------

const PLUGIN_DATA_SUBDIR = path.join('.gemini', 'antigravity', 'plugin_data', 'zcode-coder');
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function resolvePluginDataDir(dataDir) {
  const explicit = toTrimmedString(dataDir);
  if (explicit && !UNEXPANDED_PLACEHOLDER.test(explicit)) return path.resolve(explicit);
  const fromEnv = toTrimmedString(process.env.ZCODE_CODER_DATA_DIR);
  if (fromEnv && !UNEXPANDED_PLACEHOLDER.test(fromEnv)) return path.resolve(fromEnv);
  return path.join(os.homedir(), PLUGIN_DATA_SUBDIR);
}

function pluginSettingsPath(dataDir) {
  return path.join(resolvePluginDataDir(dataDir), 'settings.json');
}

/** Read the persisted plugin selection. Missing or corrupt JSON files degrade to null. */
function readPluginSettings(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginSettingsPath(dataDir), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function renameSyncWithWindowsRetry(tmp, target) {
  const maxAttempts = process.platform === 'win32' ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      if (attempt === maxAttempts || !err || !RENAME_RETRY_CODES.has(err.code)) {
        throw err;
      }
      Atomics.wait(RENAME_SYNC_WAIT_BUFFER, 0, 0, 15 * attempt);
    }
  }
}

/**
 * Atomically persist the plugin selection: write a sibling temp file, then rename it
 * over settings.json (with bounded Windows contention retries).
 */
function writePluginSettings(dataDir, settings) {
  const dir = resolvePluginDataDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'settings.json');
  const source = settings && typeof settings === 'object' ? settings : {};
  const payload = {
    model: source.model ?? null,
    thoughtLevel: source.thoughtLevel ?? null,
    updatedAt: source.updatedAt || new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSyncWithWindowsRetry(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup; the original error is more useful
    }
    throw e;
  }
  return file;
}

/** Remove the persisted selection. A missing file is already the desired state. */
function clearPluginSettings(dataDir) {
  const file = pluginSettingsPath(dataDir);
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

/**
 * Normalize a ZCode session snapshot (`session/create` or `session/resume`) into a flat
 * model catalog with `providerId/modelId` keys and reasoning metadata.
 */
function extractModelsFromSnapshot(snap) {
  const modelNode = snap?.settings?.model || {};
  const available = [];
  for (const item of Array.isArray(modelNode.available) ? modelNode.available : []) {
    const providerId = item?.ref?.providerId || null;
    const modelId = item?.ref?.modelId || null;
    if (!providerId || !modelId) continue;
    const reasoningLevels = normalizeReasoningLevels(item?.reasoning?.levels);
    available.push({
      key: `${providerId}/${modelId}`,
      providerId,
      providerName: item?.providerLabel || providerId,
      modelId,
      label: item?.label || modelId,
      enabled: true,
      contextWindow: item?.contextWindow || null,
      reasoningLevels,
      defaultReasoningLevel: item?.reasoning?.defaultLevel || null,
    });
  }
  return {
    available,
    current: modelNode.current || null,
    lastUsed: modelNode.lastUsed || null,
  };
}

function normalizeModelKey(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'object') {
    const providerId = value.providerId || value.ref?.providerId || null;
    const modelId = value.modelId || value.ref?.modelId || null;
    if (providerId && modelId) return `${providerId}/${modelId}`;
    if (typeof value.key === 'string' && value.key.trim()) return value.key.trim();
  }
  return null;
}

function listableModels(catalogModels) {
  if (!Array.isArray(catalogModels)) return [];
  return catalogModels.filter((m) => m && m.modelId && m.enabled !== false);
}

function modelIdentity(model) {
  return model.key || `${model.providerId}/${model.modelId}`;
}

function normalizeModelInput(value) {
  if (typeof value === 'string') return value.trim() || null;
  return value || null;
}

/**
 * Pure, single-source-of-truth precedence resolution for a turn's model intent.
 *
 * Precedence:
 *   1. `options.model`  -> per-call override on `zcode_code`
 *   2. `settings.model` -> persisted plugin selection (ZCode Models GUI / `zcode_models`)
 *   3. otherwise        -> ZCode's own default (no model is sent)
 *
 * When `options.model` is passed explicitly, the plugin's saved `thoughtLevel` is NOT
 * inherited: the caller must pass `thoughtLevel` explicitly or omit it for the model default.
 */
function resolveEffectiveSelection({ options = {}, settings = null } = {}) {
  const optionModel = normalizeModelInput(options?.model);
  const optionThought = toTrimmedString(options?.thoughtLevel) || null;
  const settingsModel = settings?.model;
  const pluginModel =
    settingsModel &&
    typeof settingsModel === 'object' &&
    toTrimmedString(settingsModel.providerId) &&
    toTrimmedString(settingsModel.modelId)
      ? {
          providerId: toTrimmedString(settingsModel.providerId),
          modelId: toTrimmedString(settingsModel.modelId),
        }
      : null;
  const pluginThought = toTrimmedString(settings?.thoughtLevel) || null;

  if (optionModel) {
    return { source: 'options', modelInput: optionModel, thoughtLevel: optionThought };
  }
  if (pluginModel) {
    return { source: 'plugin_selection', modelInput: pluginModel, thoughtLevel: optionThought || pluginThought };
  }
  return { source: 'zcode_default', modelInput: null, thoughtLevel: optionThought };
}

function unknownModelError(modelKey, models) {
  const known = models.map((m) => m.key || `${m.providerId}/${m.modelId}`).join(', ');
  return new Error(
    `Unknown model "${modelKey}" for this ZCode runtime.${
      known ? ` Available models: ${known}.` : ' No models are currently available.'
    }`,
  );
}

function validateThoughtLevelForEntry(level, providerId, modelId, entry) {
  if (!level || !entry) return;
  if (Array.isArray(entry.reasoningLevels) && entry.reasoningLevels.length > 0) {
    if (!entry.reasoningLevels.includes(level)) {
      const target = providerId && modelId ? `${providerId}/${modelId}` : modelId || 'selected model';
      throw new Error(
        `Unsupported thoughtLevel "${level}" for model "${target}". Available levels: ${entry.reasoningLevels.join(', ')}.`,
      );
    }
  }
}

/**
 * Resolve a model input against an in-memory catalog into ZCode's strict selection schema:
 *   `{ providerId, modelId, options?: { reasoningLevel? } }`
 */
function resolveModelSpec(modelInput, thoughtLevel, catalogModels = [], options = {}) {
  if (!modelInput) return null;
  const models = listableModels(catalogModels);
  const strictCatalog = Boolean(options?.strictCatalog) && models.length > 0;
  let providerId = null;
  let modelId = null;

  if (typeof modelInput === 'string') {
    const trimmed = modelInput.trim();
    if (!trimmed) throw new Error('model must be a non-empty string');

    // Match exact `modelId`, exact `providerId/modelId`, or both before slash-splitting
    // so modelIds containing `/` (e.g. "deepseek-ai/DeepSeek-V3") resolve accurately.
    const byModelId = models.filter((m) => m.modelId === trimmed && m.providerId);
    const byKey = models.filter((m) => modelIdentity(m) === trimmed);
    const candidates = new Map();
    for (const model of [...byModelId, ...byKey]) candidates.set(modelIdentity(model), model);

    if (candidates.size > 1) {
      throw new Error(
        `Ambiguous model "${trimmed}" matches multiple catalog entries: ${[...candidates.keys()]
          .sort()
          .join(', ')}. Pass "providerId/modelId" to disambiguate.`,
      );
    }
    if (candidates.size === 1) {
      const [match] = candidates.values();
      providerId = match.providerId;
      modelId = match.modelId;
    } else {
      const slashIdx = trimmed.indexOf('/');
      if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
        providerId = trimmed.slice(0, slashIdx).trim();
        modelId = trimmed.slice(slashIdx + 1).trim();
      } else {
        modelId = trimmed;
      }
      if (strictCatalog) throw unknownModelError(trimmed, models);
    }
  } else if (typeof modelInput === 'object') {
    providerId = toTrimmedString(modelInput.providerId) || null;
    modelId = toTrimmedString(modelInput.modelId) || null;
    if (
      providerId &&
      modelId &&
      strictCatalog &&
      !models.some((m) => m.providerId === providerId && m.modelId === modelId)
    ) {
      throw unknownModelError(`${providerId}/${modelId}`, models);
    }
  } else {
    throw new Error('model must be a string or an object with providerId and modelId');
  }

  if (!modelId || !providerId) {
    const known = models.map((m) => m.key || `${m.providerId}/${m.modelId}`).join(', ');
    throw new Error(
      `Cannot resolve providerId for model "${normalizeResponseText(modelInput)}". Pass "providerId/modelId" or omit model to use ZCode's default.${
        known ? ` Known configured models: ${known}` : ''
      }`,
    );
  }

  const spec = { providerId, modelId };
  const level = toTrimmedString(thoughtLevel);
  if (level) {
    const known =
      models.find((m) => m.modelId === modelId && m.providerId === providerId) ||
      models.find((m) => m.modelId === modelId);
    validateThoughtLevelForEntry(level, providerId, modelId, known);
    spec.options = { reasoningLevel: level };
  }

  return spec;
}

/**
 * Pure view model for `listModels()` and the MCP server's `structuredContent`.
 * Surfaces stale or corrupt `pluginSelection` entries via `effectiveDefault.valid = false`
 * + `effectiveDefault.warning`, and surfaces unverified saved `thoughtLevel`s via top-level
 * `warning` without throwing.
 */
function buildModelsCatalogView({
  source = null,
  models = [],
  zcodeCurrent = null,
  zcodeLastUsed = null,
  pluginSelection = null,
} = {}) {
  const catalogModels = Array.isArray(models) ? models : [];
  const hasRawSelection = pluginSelection !== null && pluginSelection !== undefined;
  const selection = resolveEffectiveSelection({ options: {}, settings: pluginSelection || null });
  const zcodeDefaultThought = toTrimmedString(zcodeCurrent?.options?.reasoningLevel) || null;

  const effectiveDefault =
    selection.source === 'zcode_default'
      ? {
          source: 'zcode_default',
          model: normalizeModelKey(zcodeCurrent) || normalizeModelKey(zcodeLastUsed),
          thoughtLevel: selection.thoughtLevel || zcodeDefaultThought,
        }
      : {
          source: selection.source,
          model: normalizeModelKey(selection.modelInput),
          thoughtLevel: selection.thoughtLevel,
        };

  let topLevelWarning = null;

  if (hasRawSelection && selection.source === 'zcode_default') {
    effectiveDefault.valid = false;
    effectiveDefault.warning =
      'Saved plugin model selection in settings.json is incomplete or corrupt; clear or re-select a model.';
  } else if (catalogModels.length > 0 && effectiveDefault.source !== 'zcode_default') {
    try {
      const spec = resolveModelSpec(selection.modelInput, effectiveDefault.thoughtLevel, catalogModels, {
        strictCatalog: true,
      });
      effectiveDefault.valid = true;
      if (effectiveDefault.thoughtLevel) {
        const entry = catalogModels.find(
          (m) => m && m.providerId === spec.providerId && m.modelId === spec.modelId,
        );
        if (!Array.isArray(entry?.reasoningLevels) || entry.reasoningLevels.length === 0) {
          topLevelWarning = UNVERIFIED_THOUGHT_WARNING;
        }
      }
    } catch (err) {
      effectiveDefault.valid = false;
      effectiveDefault.warning = err.message;
    }
  }

  return {
    source,
    effectiveDefault,
    pluginSelection: pluginSelection || null,
    zcodeCurrent,
    zcodeLastUsed,
    models: catalogModels,
    ...(topLevelWarning ? { warning: topLevelWarning } : {}),
  };
}

// ---------------------------------------------------------------------------
// Permission & user-input policy
// ---------------------------------------------------------------------------

/**
 * Extract a concise, redacted summary of an `interaction/requestUserInput` request (`cks`):
 * prompt + question texts and option labels, capped for warning output.
 */
function summarizeUserInputRequest(params) {
  const p = params && typeof params === 'object' ? params : {};
  const questionTexts = [];
  const optionLabels = [];

  const addOption = (opt) => {
    if (typeof opt === 'string' && opt.trim()) {
      optionLabels.push(normalizeSingleLine(opt));
    } else if (opt && typeof opt === 'object') {
      const label = opt.label || opt.value;
      if (typeof label === 'string' && label.trim()) optionLabels.push(normalizeSingleLine(label));
    }
  };

  const addQuestion = (value) => {
    if (typeof value === 'string' && value.trim()) {
      questionTexts.push(normalizeSingleLine(value));
      return;
    }
    if (!value || typeof value !== 'object') return;
    const text = value.question || value.prompt;
    if (typeof text === 'string' && text.trim()) questionTexts.push(normalizeSingleLine(text));
    const options = Array.isArray(value.options)
      ? value.options
      : Array.isArray(value.choices)
        ? value.choices
        : [];
    for (const opt of options) addOption(opt);
  };

  if (typeof p.prompt === 'string' && p.prompt.trim()) questionTexts.push(normalizeSingleLine(p.prompt));
  if (typeof p.question === 'string' && p.question.trim()) questionTexts.push(normalizeSingleLine(p.question));
  if (Array.isArray(p.questions)) {
    for (const item of p.questions) addQuestion(item);
  }
  if (Array.isArray(p.options)) {
    for (const opt of p.options) addOption(opt);
  }
  if (Array.isArray(p.choices)) {
    for (const opt of p.choices) addOption(opt);
  }

  const question = [...new Set(questionTexts)].join(' ');
  const options = [...new Set(optionLabels)];
  const suffix = options.length ? ` (options: ${options.join(', ')})` : '';
  return slicePrefix(redactSensitive(`${question}${suffix}`.trim()), USER_INPUT_SUMMARY_MAX_CHARS);
}

function summarizePermissionRequest(params) {
  const toolName = normalizeSingleLine(params?.toolName) || 'unknown';
  const input = params?.input && typeof params.input === 'object' ? params.input : params?.input ?? {};
  const targetPath =
    typeof input === 'object' && input !== null
      ? input.file_path || input.path || input.filePath || null
      : null;
  const rawDetail =
    typeof input === 'string'
      ? input
      : input?.command || input?.cmd || targetPath || (input && Object.keys(input).length ? JSON.stringify(input) : '');
  const reason = normalizeSingleLine(params?.reason);
  const combined =
    reason && rawDetail && !String(rawDetail).includes(reason)
      ? `${rawDetail} [${reason}]`
      : rawDetail || reason || '';

  return {
    toolName,
    targetPath: typeof targetPath === 'string' ? targetPath : null,
    summary: slicePrefix(redactSensitive(normalizeSingleLine(combined)), 200),
  };
}

/**
 * Fail-closed permission policy:
 *  - `guarded` and `plan`: deny every escalated permission request.
 *  - `yolo`: allow every escalated permission request.
 * Any other mode throws immediately.
 */
function evaluatePermission(params, mode) {
  if (!ALLOWED_MODES.has(mode)) {
    throw new Error(`Invalid permission mode "${mode}". Allowed modes: ${[...ALLOWED_MODES].join(', ')}.`);
  }

  const { toolName, summary } = summarizePermissionRequest(params);

  if (mode === 'yolo') {
    return { decision: 'allow', toolName, summary };
  }

  return {
    decision: 'deny',
    reason: `Escalated permission for "${toolName}" denied under "${mode}" policy; returning to planner for explicit review.`,
    toolName,
    summary,
  };
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 client
// ---------------------------------------------------------------------------

class ZCodeRpcClient {
  constructor(spec, opts = {}) {
    this.spec = spec;
    this.verbose = Boolean(opts.verbose);
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.sessionPermissionHandlers = new Map();
    this.sessionUserInputHandlers = new Map();
    this.stderrRing = '';
    this.closed = false;
    this._exited = false;
    ensureExitHook();
    this._start();
  }

  _start() {
    const args = [...(this.spec.baseArgs || []), 'app-server', '--stdio'];
    this.child = spawn(this.spec.command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: this.spec.env,
    });
    liveChildren.add(this.child);

    const guardStream = (stream, label) => {
      if (!stream || typeof stream.on !== 'function') return;
      stream.on('error', (err) => {
        if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
          killProcessTree(this.child);
          this._handleTermination(`ZCode app-server ${label} pipe closed (${err.code})`);
          return;
        }
        if (this.verbose) {
          try {
            process.stderr.write(`[zcode:${label}-error] ${err?.message || String(err)}\n`);
          } catch {
            // never throw from an error listener
          }
        }
      });
    };
    guardStream(this.child.stdin, 'stdin');
    guardStream(this.child.stdout, 'stdout');
    guardStream(this.child.stderr, 'stderr');

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderrRing += chunk;
      if (this.stderrRing.length > STDERR_RING_MAX_CHARS) {
        this.stderrRing = sliceSuffix(this.stderrRing, STDERR_RING_MAX_CHARS);
      }
      if (this.verbose) process.stderr.write(`[zcode:stderr] ${chunk}`);
    });

    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) this._handleJsonLine(trimmed);
    });

    this.child.on('error', (err) => {
      this._exited = true;
      this._handleTermination(`ZCode app-server spawn error: ${err.message}`);
    });

    this.child.on('exit', () => {
      this._exited = true;
    });

    // Wait for `close` so buffered stdout frames and crash stderr stack traces finish draining.
    this.child.on('close', (code, signal) => {
      this._exited = true;
      const tail = sliceSuffix(this.stderrRing.trim(), 600);
      this._handleTermination(
        `ZCode app-server exited (code=${code}, signal=${signal})${tail ? `\n${tail}` : ''}`,
      );
    });
  }

  _handleTermination(reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.child) liveChildren.delete(this.child);
    try {
      this.rl?.close();
    } catch {
      // ignore
    }

    const err = new Error(typeof reason === 'string' ? redactSensitive(reason) : String(reason));
    for (const [, entry] of this.pending) {
      try {
        entry.reject(err);
      } catch {
        // ignore
      }
    }
    this.pending.clear();

    for (const fn of this.eventListeners) {
      try {
        fn({ __bridgeError: err });
      } catch {
        // ignore
      }
    }
  }

  _handleJsonLine(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      if (this.verbose) process.stderr.write(`[zcode:non-json] ${slicePrefix(text, 200)}\n`);
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    // Reverse request: server -> host (requires non-null id + string method).
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      this._onServerRequest(msg);
      return;
    }

    // Response to one of our requests.
    if (msg.id !== undefined && msg.id !== null && ('result' in msg || 'error' in msg)) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        if (msg.error) {
          entry.reject(
            Object.assign(new Error(msg.error.message || 'ZCode RPC error'), {
              rpc: msg.error,
              code: msg.error.code,
            }),
          );
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // Notification.
    if (msg.id === undefined && typeof msg.method === 'string') {
      for (const fn of this.eventListeners) {
        try {
          fn(msg);
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  _onServerRequest(msg) {
    let result;
    try {
      switch (msg.method) {
        case 'session/requestRuntimePreferences':
          result = RUNTIME_PREFS;
          break;
        case 'interaction/requestPermission': {
          const sid = msg.params?.sessionId;
          const handler = sid ? this.sessionPermissionHandlers.get(sid) : null;
          result = handler
            ? handler(msg.params)
            : { decision: 'deny', reason: 'No active host permission policy registered for this session.' };
          break;
        }
        case 'interaction/requestUserInput': {
          const sid = msg.params?.sessionId;
          const handler = sid ? this.sessionUserInputHandlers.get(sid) : null;
          if (handler) {
            try {
              handler(msg.params || {});
            } catch {
              // ignore handler errors
            }
          }
          result = { action: 'decline' };
          break;
        }
        case 'interaction/requestProviderRuntimeHeaders':
          result = { headersApplied: false };
          break;
        case 'interaction/requestOfficialMcpAuthHeaders':
          result = { ok: false, reason: 'official_auth_unavailable' };
          break;
        case 'interaction/requestCredentialCipher':
          result = {
            requestId: msg.params?.requestId,
            result: {
              ok: false,
              error: { code: 'unsupported', message: 'no host cipher' },
            },
          };
          break;
        default:
          try {
            this._write({
              id: msg.id,
              error: { code: -32601, message: `Unsupported host interaction: ${msg.method}` },
            });
          } catch {
            // Broken pipe: never crash on a best-effort error reply.
          }
          return;
      }
    } catch (e) {
      try {
        this._write({ id: msg.id, error: { code: -32603, message: String(e?.message || e) } });
      } catch {
        // Broken pipe: never crash on a best-effort error reply.
      }
      return;
    }

    try {
      this._write({ id: msg.id, result });
    } catch {
      // Broken pipe: never crash while answering a reverse request.
    }
  }

  _write(obj) {
    if (
      this.closed ||
      this._exited ||
      !this.child ||
      !this.child.stdin ||
      this.child.stdin.destroyed ||
      !this.child.stdin.writable
    ) {
      throw new Error('ZCode app-server stdin is closed');
    }
    // ZCode Protocol validates message envelopes with strict schemas:
    // `{ id, method, params }` / `{ id, result }` / `{ id, error }` with no `jsonrpc` key.
    this.child.stdin.write(`${sanitizeWellFormed(JSON.stringify(obj))}\n`);
  }

  isAlive() {
    return (
      !this.closed &&
      !this._exited &&
      Boolean(this.child) &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  setSessionPermissionHandler(sessionId, handler) {
    this.sessionPermissionHandlers.set(sessionId, handler);
    return () => {
      if (this.sessionPermissionHandlers.get(sessionId) === handler) {
        this.sessionPermissionHandlers.delete(sessionId);
      }
    };
  }

  setSessionUserInputHandler(sessionId, handler) {
    this.sessionUserInputHandlers.set(sessionId, handler);
    return () => {
      if (this.sessionUserInputHandlers.get(sessionId) === handler) {
        this.sessionUserInputHandlers.delete(sessionId);
      }
    };
  }

  call(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(method));
    }
    if (!this.isAlive()) {
      return Promise.reject(new Error('ZCode app-server is not running'));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let onAbort = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // ignore
          }
        }
        this.pending.delete(id);
      };

      const entry = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };

      timer = setTimeout(() => {
        entry.reject(new Error(`ZCode RPC timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => entry.reject(createAbortError(method));
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, entry);
      try {
        this._write({ id, method, params });
      } catch (e) {
        entry.reject(e);
      }
    });
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._exited = true;
    if (this.child) liveChildren.delete(this.child);
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    for (const [, entry] of this.pending) {
      try {
        entry.reject(new Error('ZCode RPC client closed'));
      } catch {
        // ignore
      }
    }
    this.pending.clear();
    this.sessionPermissionHandlers.clear();
    this.sessionUserInputHandlers.clear();
    killProcessTree(this.child);
    this.child = null;
  }
}

// ---------------------------------------------------------------------------
// Stateful controller
// ---------------------------------------------------------------------------

class ZCodeController {
  constructor(opts = {}) {
    this.overrides = opts;
    this.verbose = Boolean(opts.verbose);
    this.idleReapMs = opts.idleReapMs ?? IDLE_REAP_MS;
    this.stopWaitMs = opts.stopWaitMs ?? STOP_WAIT_MS;
    this.finishedTurnTtlMs = opts.finishedTurnTtlMs ?? FINISHED_TURN_TTL_MS;
    // 0 disables a watchdog, matching the idleReapMs convention.
    this.turnIdleTimeoutMs = opts.turnIdleTimeoutMs ?? TURN_IDLE_TIMEOUT_MS;
    this.turnMaxDurationMs = opts.turnMaxDurationMs ?? TURN_MAX_DURATION_MS;
    this.dataDir = resolvePluginDataDir(opts.dataDir);
    this.settingsPath = pluginSettingsPath(this.dataDir);
    this._injectedSpec = Boolean(opts.spec);
    this._spec = opts.spec || null;
    this._rpc = opts.rpcClient || null;
    this._versionCache = null;
    this._versionPromise = null;
    this._activeTurns = new Map();
    this._pendingTurns = new Set();
    this._finishedTurns = new Map();
    this._inFlightOps = 0;
    this._idleTimer = null;
    this._disposed = false;
  }

  getSpec() {
    if (!this._spec) {
      this._spec = discoverZCode(this.overrides);
      return this._spec;
    }
    if (!this._injectedSpec) {
      const refreshedPersonal = resolvePersonalProviderConfig();
      this._spec.personalConfigFile = refreshedPersonal;
      if (this._spec.env) {
        if (refreshedPersonal && !isFile(this._spec.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)) {
          this._spec.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = refreshedPersonal;
        } else if (!refreshedPersonal && !isFile(this._spec.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)) {
          delete this._spec.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
        }
      }
    }
    return this._spec;
  }

  getRpcClient() {
    this._touchIdleTimer();
    if (this._rpc && this._rpc.isAlive()) return this._rpc;
    this._rpc = new ZCodeRpcClient(this.getSpec(), { verbose: this.verbose });
    return this._rpc;
  }

  _beginOp() {
    this._inFlightOps++;
    this._touchIdleTimer();
  }

  _endOp() {
    this._inFlightOps = Math.max(0, this._inFlightOps - 1);
    this._touchIdleTimer();
  }

  _touchIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._disposed) return;
    if (!this.idleReapMs || this.idleReapMs <= 0) return;

    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._disposed) return;
      if (this._inFlightOps === 0 && this._activeTurns.size === 0 && this._pendingTurns.size === 0) {
        if (this._rpc) {
          try {
            this._rpc.close();
          } catch {
            // ignore
          }
          this._rpc = null;
        }
      } else {
        this._touchIdleTimer();
      }
    }, this.idleReapMs);
    this._idleTimer.unref?.();
  }

  /**
   * Start the unref'd per-turn watchdogs. A turn that goes silent (idle) or exceeds the
   * hard max duration sends `session/stop` and finalizes as failed so `_activeTurns` is
   * released and the idle process reaper can reclaim the RPC child.
   */
  _startTurnWatchdogs(turn) {
    if (!turn) return;
    turn.lastEventAt = Date.now();
    this._resetTurnIdleTimer(turn);

    if (!this.turnMaxDurationMs || this.turnMaxDurationMs <= 0) return;
    turn.maxTimer = setTimeout(() => {
      turn.maxTimer = null;
      this._timeoutTurn(
        turn,
        `Turn exceeded maximum duration of ${formatDurationMs(this.turnMaxDurationMs)}; session/stop was sent.`,
      );
    }, this.turnMaxDurationMs);
    turn.maxTimer.unref?.();
  }

  _resetTurnIdleTimer(turn) {
    if (!turn || turn.status !== 'running') return;
    if (!this.turnIdleTimeoutMs || this.turnIdleTimeoutMs <= 0) return;
    if (turn.idleTimer) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    turn.idleTimer = setTimeout(() => {
      turn.idleTimer = null;
      const idleMs = Date.now() - (turn.lastEventAt || turn.startedAt);
      this._timeoutTurn(
        turn,
        `Turn timed out after ${formatDurationMs(idleMs)} without activity; session/stop was sent.`,
      );
    }, this.turnIdleTimeoutMs);
    turn.idleTimer.unref?.();
  }

  _timeoutTurn(turn, message) {
    if (!turn || turn.status !== 'running') return;
    const rpc = this._rpc;
    if (rpc && typeof rpc.isAlive === 'function' && rpc.isAlive()) {
      try {
        const p = rpc.call('session/stop', { sessionId: turn.sessionId }, SETUP_OP_TIMEOUT_MS);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // best-effort stop only
      }
    }
    this._finalizeTurn(turn, 'failed', null, new Error(message));
  }

  async detectVersion({ signal } = {}) {
    this._beginOp();
    try {
      if (this._versionCache !== null) return this._versionCache;
      if (signal?.aborted) throw createAbortError('version');

      if (!this._versionPromise) {
        this._versionPromise = (async () => {
          const spec = this.getSpec();
          try {
            const { stdout } = await execFileAsync(spec.command, [...spec.baseArgs, 'version'], {
              encoding: 'utf8',
              timeout: 15000,
              windowsHide: true,
              env: spec.env,
            });
            const parsed = (stdout || '').trim().split(/\r?\n/).pop() || 'unknown';
            if (parsed !== 'unknown') this._versionCache = parsed;
            return parsed;
          } catch {
            return 'unknown';
          } finally {
            if (this._versionCache === null) this._versionPromise = null;
          }
        })();
      }

      if (!signal) return await this._versionPromise;

      return await new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(createAbortError('version'));
          return;
        }
        const onAbort = () => reject(createAbortError('version'));
        signal.addEventListener('abort', onAbort, { once: true });
        this._versionPromise.then(
          (val) => {
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    } finally {
      this._endOp();
    }
  }

  async health({ signal } = {}) {
    this._beginOp();
    try {
      let spec;
      try {
        spec = this.getSpec();
      } catch (e) {
        return {
          ok: false,
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          error: redactSensitive(e.message),
        };
      }

      const version = await this.detectVersion({ signal });
      const configuredModels = loadOfflineModelCatalog(spec);
      let rpcAvailable = false;
      let capabilities = null;
      let rpcError = null;

      try {
        const rpc = this.getRpcClient();
        capabilities = await rpc.call('runtime/capabilities', {}, 15000, signal);
        rpcAvailable = true;
      } catch (e) {
        if (isAbortError(e) || signal?.aborted) throw e;
        rpcError = redactSensitive(e.message);
      }

      return {
        ok: rpcAvailable,
        platform: spec.platform,
        arch: spec.arch,
        nodeVersion: spec.nodeVersion,
        zcodeVersion: version,
        discoverySource: spec.source,
        entrypoint: spec.entrypoint,
        builtinConfigFile: spec.builtinConfigFile,
        personalConfigFile: spec.personalConfigFile,
        rpcAvailable,
        rpcError,
        capabilities,
        configuredModels,
        pluginSelection: readPluginSettings(this.dataDir),
        dataDir: this.dataDir,
      };
    } finally {
      this._endOp();
    }
  }

  /**
   * Discover every model ZCode itself considers available (built-in plans with active
   * entitlements plus configured custom providers). Uses `session/resume` on an existing
   * session or an ephemeral `persistence: "deferred"` session + `session/close` when empty,
   * falling back to the merged offline provider config only when the runtime is unreachable.
   */
  async listModels({ signal } = {}) {
    this._beginOp();
    try {
      const spec = this.getSpec();
      let source = 'personal-config-fallback';
      let models = [];
      let zcodeCurrent = null;
      let zcodeLastUsed = null;

      try {
        const rpc = this.getRpcClient();
        const listRes = await rpc.call('session/list', { limit: 1 }, 30000, signal);
        const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
        const sessionId = sessions[0]?.sessionId || null;
        let snap = null;

        if (sessionId) {
          snap = await rpc.call('session/resume', { sessionId }, SETUP_LONG_TIMEOUT_MS, signal);
        } else {
          fs.mkdirSync(this.dataDir, { recursive: true });
          const workspace = { workspacePath: this.dataDir, workspaceKey: this.dataDir };
          let tempSessionId = null;
          try {
            const created = await rpc.call(
              'session/create',
              { workspace, mode: 'plan', persistence: 'deferred' },
              SETUP_LONG_TIMEOUT_MS,
              signal,
            );
            tempSessionId = created?.session?.sessionId || null;
            snap = created;
          } finally {
            if (tempSessionId) {
              // Do not forward an aborted signal: the ephemeral in-memory session must always close.
              await rpc
                .call(
                  'session/close',
                  { sessionId: tempSessionId, expectedPersistence: 'deferred' },
                  SETUP_OP_TIMEOUT_MS,
                )
                .catch(() => {});
            }
          }
        }

        const extracted = extractModelsFromSnapshot(snap);
        zcodeCurrent = extracted.current;
        zcodeLastUsed = extracted.lastUsed;
        if (extracted.available.length > 0) {
          models = extracted.available;
          source = 'zcode-runtime';
        }
      } catch (e) {
        if (isAbortError(e) || signal?.aborted) throw e;
        // Fall back to the merged offline provider config below.
      }

      if (source !== 'zcode-runtime') {
        models = loadOfflineModelCatalog(spec);
        source = 'personal-config-fallback';
      }

      const pluginSelection = readPluginSettings(this.dataDir);
      return buildModelsCatalogView({ source, models, zcodeCurrent, zcodeLastUsed, pluginSelection });
    } finally {
      this._endOp();
    }
  }

  /**
   * Validate and persist a plugin-level default model selection. Throws on invalid input
   * or unknown models/reasoning levels.
   */
  async selectModel({ model, thoughtLevel, catalog: prefetchedCatalog, signal } = {}) {
    this._beginOp();
    try {
      if (model === undefined || model === null || toTrimmedString(model) === '') {
        throw new Error('model is required (use "providerId/modelId" or a modelId from listModels)');
      }
      const catalog = prefetchedCatalog || (await this.listModels({ signal }));
      const models = Array.isArray(catalog?.models) ? catalog.models : [];
      if (models.length === 0) {
        throw new Error('No models are currently available in ZCode; configure a provider/model in ZCode first.');
      }
      const spec = resolveModelSpec(model, thoughtLevel, models, { strictCatalog: true });
      const settings = {
        model: { providerId: spec.providerId, modelId: spec.modelId },
        thoughtLevel: spec.options?.reasoningLevel || null,
        updatedAt: new Date().toISOString(),
      };
      const settingsPath = writePluginSettings(this.dataDir, settings);

      const catalogEntry = models.find(
        (m) => m.providerId === spec.providerId && m.modelId === spec.modelId,
      );
      const warning =
        settings.thoughtLevel &&
        (!Array.isArray(catalogEntry?.reasoningLevels) || catalogEntry.reasoningLevels.length === 0)
          ? UNVERIFIED_THOUGHT_WARNING
          : null;

      return {
        ok: true,
        selected: {
          key: `${spec.providerId}/${spec.modelId}`,
          providerId: spec.providerId,
          modelId: spec.modelId,
          thoughtLevel: settings.thoughtLevel,
        },
        settingsPath,
        ...(warning ? { warning } : {}),
      };
    } finally {
      this._endOp();
    }
  }

  /** Forget the persisted plugin-level model selection. */
  clearSelectedModel() {
    const settingsPath = pluginSettingsPath(this.dataDir);
    clearPluginSettings(this.dataDir);
    return { ok: true, cleared: true, settingsPath };
  }

  _resolveModelIntent(options = {}) {
    return resolveEffectiveSelection({
      options,
      settings: readPluginSettings(this.dataDir),
    });
  }

  async listSessions({ cwd, limit = 15, signal } = {}) {
    this._beginOp();
    try {
      const resolvedCwd = resolveOptionalWorkspaceCwd(cwd);
      const rpc = this.getRpcClient();
      const params = { limit: clampInt(limit, 1, 50, 15) };
      if (resolvedCwd) {
        params.workspace = { workspacePath: resolvedCwd, workspaceKey: resolvedCwd };
      }
      const res = await rpc.call('session/list', params, 30000, signal);
      const sessions = (res?.sessions || []).map((s) => ({
        sessionId: s.sessionId,
        title: s.title || '',
        mode: s.mode || null,
        status: s.status || null,
        workspacePath: s.workspace?.workspacePath || null,
        updatedAt: s.updatedAt || null,
      }));
      return { sessions, count: sessions.length };
    } finally {
      this._endOp();
    }
  }

  async readSession({ sessionId, cwd, messageLimit = 15, signal } = {}) {
    this._beginOp();
    try {
      const sid = toTrimmedString(sessionId);
      if (!sid) throw new Error('sessionId is required');
      const resolvedCwd = resolveOptionalWorkspaceCwd(cwd);
      const limit = clampInt(messageLimit, 1, 50, 15);
      const rpc = this.getRpcClient();

      const ensureParams = { sessionId: sid };
      if (resolvedCwd) {
        ensureParams.workspace = { workspacePath: resolvedCwd, workspaceKey: resolvedCwd };
      }
      await rpc.call('session/lifecycle/ensureReady', ensureParams, SETUP_LONG_TIMEOUT_MS, signal);

      const snap = await rpc.call('session/read', { sessionId: sid, messageLimit: limit }, 30000, signal);
      const messages = (snap?.messages || []).slice(-limit).map((m) => {
        const info = m?.info || {};
        let text;
        if (m?.text !== undefined && m?.text !== null) {
          text = normalizeResponseText(m.text);
        } else if (Array.isArray(m?.parts)) {
          text = m.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
        } else {
          text = '';
        }
        return {
          messageId: info.messageId || info.id || null,
          role: info.role || null,
          text: truncateHeadTail(
            redactSensitive(text),
            READ_SESSION_MESSAGE_MAX_CHARS,
            READ_SESSION_MESSAGE_HEAD_CHARS,
          ),
        };
      });

      const proj = snap?.projection || null;
      return {
        sessionId: sid,
        status: proj?.status || snap?.session?.status || null,
        mode: snap?.session?.mode || null,
        workspacePath: snap?.session?.workspace?.workspacePath || null,
        turnCount: proj?.turnCount ?? null,
        contextUsed: proj?.contextUsed ?? null,
        contextWindow: proj?.contextWindow ?? null,
        returnedMessages: messages.length,
        messages,
      };
    } finally {
      this._endOp();
    }
  }

  async forkSession({ sessionId, messageId, checkpointId, signal } = {}) {
    this._beginOp();
    try {
      const sid = toTrimmedString(sessionId);
      if (!sid) throw new Error('sessionId is required');
      const mid = toTrimmedString(messageId) || null;
      const cid = toTrimmedString(checkpointId) || null;
      if (mid && cid) {
        throw new Error('Pass at most one of messageId or checkpointId, not both.');
      }
      if (this._activeTurns.has(sid) || this._pendingTurns.has(sid)) {
        throw new Error(
          `Session ${sid} has a turn in progress; wait for it to finish or stop it before forking.`,
        );
      }
      const rpc = this.getRpcClient();
      await rpc.call('session/lifecycle/ensureReady', { sessionId: sid }, SETUP_LONG_TIMEOUT_MS, signal);
      const target = mid
        ? { kind: 'message', messageId: mid }
        : cid
          ? { kind: 'checkpoint', checkpointId: cid }
          : { kind: 'latestCheckpoint' };
      const res = await rpc.call('session/fork', { sessionId: sid, target }, 60000, signal);
      return {
        forkedSessionId: res?.forkedSessionId || res?.snapshot?.session?.sessionId || null,
        parentSessionId: res?.parentSessionId || sid,
        targetMessageId: res?.targetMessageId || null,
        targetCheckpointId: res?.targetCheckpointId || null,
      };
    } finally {
      this._endOp();
    }
  }

  /**
   * Run one turn. Returns when the turn settles, when `waitMs` expires (`status: "running"`,
   * process kept alive for `waitForTurn`), or when `signal` cancels the turn.
   */
  async runTask(options = {}) {
    this._beginOp();
    const startMs = Date.now();
    const warnings = [];
    const deniedPermissions = [];
    const toolMap = new Map();
    const toolHead = [];
    const seenToolIds = new Set();
    const cleanupFns = [];

    let cwd = null;
    let mode = options.mode ?? 'guarded';
    let sessionId = toTrimmedString(options.sessionId) || null;
    let rpc = null;
    let turn = null;
    let reservedSessionId = null;
    let sessionSnapshot = null;
    let selectedModel = null;

    const cleanupAll = () => {
      for (const fn of cleanupFns.splice(0)) {
        try {
          fn();
        } catch {
          // ignore cleanup errors
        }
      }
    };

    try {
      if (sessionId) {
        if (this._activeTurns.has(sessionId) || this._pendingTurns.has(sessionId)) {
          throw new Error(
            `Session ${sessionId} already has a turn in progress. Wait for it with waitForTurn or use a different session.`,
          );
        }
        this._clearFinishedTurn(sessionId);
        this._pendingTurns.add(sessionId);
        reservedSessionId = sessionId;
      }

      const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
      if (!prompt) throw new Error('prompt is required and must be non-empty');

      mode = options.mode ?? 'guarded';
      if (!ALLOWED_MODES.has(mode)) {
        throw new Error(`Invalid permission mode "${mode}". Allowed modes: ${[...ALLOWED_MODES].join(', ')}.`);
      }

      cwd = validateCwd(options.cwd);
      const signal = options.signal;
      const waitMs = normalizeWaitMs(options.waitMs);

      if (signal?.aborted) {
        return {
          ok: false,
          status: 'cancelled',
          sessionId: sessionId || null,
          cwd,
          mode,
          response: '',
          toolsUsedTotal: 0,
          toolsUsed: [],
          deniedPermissions,
          warnings,
          durationMs: 0,
          error: 'Cancelled before starting.',
        };
      }

      const modelIntent = this._resolveModelIntent(options);
      rpc = this.getRpcClient();

      const registerGuards = (sid) => {
        const clearPermission = rpc.setSessionPermissionHandler(sid, (params) => {
          const decision = evaluatePermission(params, mode);
          if (decision.decision === 'deny') {
            deniedPermissions.push({
              tool: decision.toolName,
              summary: decision.summary,
              reason: decision.reason,
            });
            if (turn && !turn.permissionLoopTriggered && deniedPermissions.length >= MAX_DENIES_PER_TURN) {
              this._triggerPermissionLoop(rpc, turn);
            } else if (!turn && deniedPermissions.length === MAX_DENIES_PER_TURN) {
              try {
                const p = rpc.call('session/stop', { sessionId: sid }, SETUP_OP_TIMEOUT_MS);
                if (p && typeof p.catch === 'function') p.catch(() => {});
              } catch {
                // ignore
              }
            }
            return { decision: 'deny', reason: decision.reason };
          }
          return { decision: 'allow' };
        });
        cleanupFns.push(clearPermission);

        if (typeof rpc.setSessionUserInputHandler === 'function') {
          const clearUserInput = rpc.setSessionUserInputHandler(sid, (params) => {
            const summary = summarizeUserInputRequest(params);
            warnings.push(
              summary
                ? `ZCode worker requested user input (auto-declined): ${summary}`
                : 'ZCode worker requested user input; automatically declined because no interactive host is attached.',
            );
          });
          cleanupFns.push(clearUserInput);
        }
      };

      const workspace = { workspacePath: cwd, workspaceKey: cwd };

      if (sessionId) {
        registerGuards(sessionId);
        sessionSnapshot = await rpc.call('session/resume', { sessionId, workspace }, SETUP_LONG_TIMEOUT_MS, signal);
        await rpc.call('session/setMode', { sessionId, mode }, SETUP_OP_TIMEOUT_MS, signal);
      } else {
        const created = await rpc.call('session/create', { workspace, mode }, SETUP_LONG_TIMEOUT_MS, signal);
        sessionSnapshot = created || null;
        sessionId = created?.session?.sessionId || null;
        if (!sessionId) {
          throw new Error(`session/create did not return a sessionId: ${slicePrefix(JSON.stringify(created), 300)}`);
        }
        this._pendingTurns.add(sessionId);
        reservedSessionId = sessionId;
        registerGuards(sessionId);
      }

      const snapExtracted = sessionSnapshot
        ? extractModelsFromSnapshot(sessionSnapshot)
        : { available: [], current: null, lastUsed: null };

      if (modelIntent.modelInput) {
        let catalog = snapExtracted.available;
        if (catalog.length === 0) {
          try {
            const live = await this.listModels({ signal });
            catalog = live.models;
          } catch (e) {
            if (isAbortError(e) || signal?.aborted) throw e;
            warnings.push(
              `Live model catalog unavailable; falling back to configured models: ${redactSensitive(e.message)}`,
            );
            catalog = loadOfflineModelCatalog(this.getSpec());
          }
        }
        const modelSpec = resolveModelSpec(modelIntent.modelInput, modelIntent.thoughtLevel, catalog, {
          strictCatalog: catalog.length > 0,
        });
        selectedModel = `${modelSpec.providerId}/${modelSpec.modelId}`;
        await rpc.call('session/setModel', { sessionId, model: modelSpec }, SETUP_OP_TIMEOUT_MS, signal);
      } else {
        selectedModel = normalizeModelKey(snapExtracted.current) || normalizeModelKey(snapExtracted.lastUsed);
        if (modelIntent.thoughtLevel) {
          if (selectedModel && snapExtracted.available.length > 0) {
            const activeEntry = snapExtracted.available.find((m) => modelIdentity(m) === selectedModel);
            validateThoughtLevelForEntry(
              modelIntent.thoughtLevel,
              activeEntry?.providerId || null,
              activeEntry?.modelId || selectedModel,
              activeEntry,
            );
          }
          await rpc.call(
            'session/setThoughtLevel',
            { sessionId, thoughtLevel: modelIntent.thoughtLevel },
            SETUP_OP_TIMEOUT_MS,
            signal,
          );
        }
      }

      await rpc.call(
        'session/subscribe',
        { sessionId, deliveryKind: 'desktop-continuous', includeSnapshot: false },
        SETUP_OP_TIMEOUT_MS,
        signal,
      );

      const inputId = crypto.randomUUID();
      const deferred = makeDeferred();
      const t = {
        sessionId,
        inputId,
        turnId: null,
        sendCompleted: false,
        cwd,
        mode,
        model: selectedModel,
        status: 'running',
        permissionLoop: false,
        permissionLoopTriggered: false,
        stoppingByHost: false,
        streamedText: '',
        tools: toolMap,
        toolHead,
        seenToolIds,
        toolsTotal: 0,
        deniedPermissions,
        warnings,
        terminalEvent: null,
        startedAt: startMs,
        finishedAt: null,
        lastEventAt: startMs,
        error: null,
        done: deferred,
        cleanupFns,
        idleTimer: null,
        maxTimer: null,
        cleaned: false,
      };
      turn = t;

      const unsubscribe = rpc.onEvent((msg) => {
        if (msg?.__bridgeError) {
          this._finalizeTurn(t, 'failed', null, msg.__bridgeError);
          return;
        }
        if (msg?.method !== 'session/event') return;
        const ev = msg.params;
        if (!ev || ev.sessionId !== sessionId) return;
        if (ev.payload?.inputId && ev.payload.inputId !== t.inputId) return;
        if (ev.type === 'turn.started') {
          if (ev.turnId != null) t.turnId = String(ev.turnId);
          t.lastEventAt = Date.now();
          this._resetTurnIdleTimer(t);
          return;
        }
        if (t.turnId && ev.turnId != null && String(ev.turnId) !== t.turnId) return;
        this._handleTurnEvent(t, ev);
      });
      cleanupFns.push(unsubscribe);

      this._activeTurns.set(sessionId, t);
      if (reservedSessionId === sessionId) {
        this._pendingTurns.delete(sessionId);
        reservedSessionId = null;
      }
      this._startTurnWatchdogs(t);

      await rpc.call('session/send', { sessionId, content: prompt, inputId }, SETUP_OP_TIMEOUT_MS, signal);
      t.sendCompleted = true;

      return await this.waitForTurn(sessionId, { waitMs, signal });
    } catch (e) {
      const aborted = isAbortError(e) || Boolean(options.signal?.aborted);

      if (turn) {
        if (aborted) {
          let stopped = null;
          try {
            stopped = await this.stopSession({
              sessionId: turn.sessionId,
              skipWait: !turn.sendCompleted,
            });
          } catch {
            // ignore
          }
          this._cleanupTurn(turn);
          return {
            ...(stopped && typeof stopped === 'object' ? stopped : this._buildTurnResult(turn)),
            ok: false,
            status: 'cancelled',
            sessionId: turn.sessionId,
            cwd,
            mode,
            ...(selectedModel ? { model: selectedModel } : {}),
            error: 'Turn was cancelled by host and session/stop was sent.',
          };
        }
        if (turn.status === 'running' && rpc && turn.sessionId) {
          try {
            const p = rpc.call('session/stop', { sessionId: turn.sessionId }, SETUP_OP_TIMEOUT_MS);
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {
            // ignore
          }
        }
        this._cleanupTurn(turn);
      } else {
        cleanupAll();
        if (aborted && rpc && sessionId) {
          try {
            const p = rpc.call('session/stop', { sessionId }, SETUP_OP_TIMEOUT_MS);
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {
            // ignore
          }
        }
      }

      if (aborted) {
        return {
          ok: false,
          status: 'cancelled',
          sessionId: sessionId || null,
          cwd,
          mode,
          ...(selectedModel ? { model: selectedModel } : {}),
          response: '',
          toolsUsedTotal: 0,
          toolsUsed: [],
          deniedPermissions,
          warnings,
          durationMs: Date.now() - startMs,
          error: 'Turn was cancelled by host and session/stop was sent.',
        };
      }

      throw e;
    } finally {
      if (reservedSessionId) this._pendingTurns.delete(reservedSessionId);
      this._endOp();
    }
  }

  _handleTurnEvent(turn, ev) {
    turn.lastEventAt = Date.now();
    this._resetTurnIdleTimer(turn);

    if (ev.type === 'model.streaming' && ev.payload?.kind === 'text_delta') {
      if (turn.streamedText.length < MAX_STREAMED_TEXT_CHARS) {
        turn.streamedText += normalizeResponseText(ev.payload.delta);
        if (turn.streamedText.length > MAX_STREAMED_TEXT_CHARS) {
          turn.streamedText = slicePrefix(turn.streamedText, MAX_STREAMED_TEXT_CHARS);
        }
      }
      return;
    }

    if (ev.type === 'tool.updated' || (ev.type === 'model.streaming' && ev.payload?.kind === 'tool_call')) {
      const p = ev.payload || {};
      if (ev.type === 'tool.updated' && p.kind === 'batch') return;

      const toolName = normalizeSingleLine(p.toolName) || 'tool';
      const toolId = p.toolCallId || `${toolName}:${turn.toolsTotal}`;
      const status = ev.type === 'model.streaming' ? 'called' : normalizeSingleLine(p.kind) || 'updated';
      const rawDetail =
        p.description || p.input?.file_path || p.input?.path || p.input?.command || '';
      const redactedDetail = rawDetail
        ? slicePrefix(redactSensitive(normalizeSingleLine(rawDetail)), 160)
        : '';

      const prev = turn.tools.get(toolId);
      const entry = {
        tool: toolName !== 'tool' ? toolName : prev?.tool || 'tool',
        status,
        ...(redactedDetail ? { detail: redactedDetail } : prev?.detail ? { detail: prev.detail } : {}),
      };

      if (!turn.seenToolIds.has(toolId)) {
        turn.seenToolIds.add(toolId);
        turn.toolsTotal += 1;
      }

      const headIndex = turn.toolHead.findIndex((h) => h.id === toolId);
      if (headIndex !== -1) turn.toolHead[headIndex].entry = entry;
      else if (turn.toolHead.length < MAX_TOOL_TRACE_HEAD_ITEMS) turn.toolHead.push({ id: toolId, entry });

      turn.tools.delete(toolId);
      turn.tools.set(toolId, entry);
      while (turn.tools.size > MAX_TOOL_TRACE_ITEMS) {
        turn.tools.delete(turn.tools.keys().next().value);
      }
      return;
    }

    if (ev.type === 'turn.failed') {
      this._finalizeTurn(turn, turn.stoppingByHost ? 'stopped' : 'failed', ev);
      return;
    }

    if (ev.type === 'turn.completed') {
      if (turn.stoppingByHost) {
        this._finalizeTurn(turn, 'stopped', ev);
        return;
      }
      const resultType = ev.payload?.resultType;
      if (resultType === 'cancelled') {
        this._finalizeTurn(turn, 'cancelled', ev);
        return;
      }
      if (typeof resultType === 'string' && resultType !== 'success') {
        this._finalizeTurn(turn, 'failed', ev, new Error(`Turn ended with ${resultType}.`));
        return;
      }
      this._finalizeTurn(turn, 'completed', ev);
    }
  }

  _finalizeTurn(turn, status, terminalEvent, err) {
    if (!turn || turn.status !== 'running') return;
    turn.terminalEvent = terminalEvent || null;
    if (turn.permissionLoop) turn.status = 'permission_loop';
    else if (turn.stoppingByHost) turn.status = 'stopped';
    else if (err) turn.status = 'failed';
    else turn.status = status;
    if (err && !turn.stoppingByHost) turn.error = String(err.message || err);
    turn.finishedAt = Date.now();

    const result = this._buildTurnResult(turn);
    this._cleanupTurn(turn);
    if (!turn.stoppingByHost) {
      this._cacheFinishedTurn(turn.sessionId, result);
    }

    try {
      turn.done.resolve(turn);
    } catch {
      // ignore
    }
  }

  _cacheFinishedTurn(sessionId, result) {
    this._clearFinishedTurn(sessionId);
    const entry = { result, timer: null };
    if (this.finishedTurnTtlMs > 0) {
      entry.timer = setTimeout(() => {
        const current = this._finishedTurns.get(sessionId);
        if (current === entry) this._finishedTurns.delete(sessionId);
      }, this.finishedTurnTtlMs);
      entry.timer.unref?.();
    }
    this._finishedTurns.set(sessionId, entry);
  }

  _clearFinishedTurn(sessionId) {
    const entry = this._finishedTurns.get(sessionId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this._finishedTurns.delete(sessionId);
  }

  _triggerPermissionLoop(rpc, turn) {
    if (!turn || turn.permissionLoopTriggered) return;
    turn.permissionLoopTriggered = true;
    turn.permissionLoop = true;
    try {
      const p = rpc.call('session/stop', { sessionId: turn.sessionId }, SETUP_OP_TIMEOUT_MS);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // ignore
    }
    this._finalizeTurn(turn, 'permission_loop', null);
  }

  _cleanupTurn(turn) {
    if (!turn || turn.cleaned) return;
    turn.cleaned = true;
    if (turn.idleTimer) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    if (turn.maxTimer) {
      clearTimeout(turn.maxTimer);
      turn.maxTimer = null;
    }
    for (const fn of turn.cleanupFns || []) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    turn.cleanupFns = [];
    if (this._activeTurns.get(turn.sessionId) === turn) this._activeTurns.delete(turn.sessionId);
    this._touchIdleTimer();
  }

  _buildRunningResult(turn) {
    const streamed = turn.streamedText || '';
    const response =
      streamed.length > RUNNING_RESPONSE_TAIL_CHARS
        ? `... ${sliceSuffix(streamed, RUNNING_RESPONSE_TAIL_CHARS)}`
        : streamed;
    return {
      ok: true,
      status: 'running',
      sessionId: turn.sessionId,
      cwd: turn.cwd,
      mode: turn.mode,
      ...(turn.model ? { model: turn.model } : {}),
      response,
      toolsUsedTotal: turn.toolsTotal,
      toolsUsed: Array.from(turn.tools.values()).slice(-RUNNING_TOOLS_LIMIT),
      deniedPermissions: turn.deniedPermissions,
      warnings: turn.warnings,
      durationMs: Date.now() - turn.startedAt,
    };
  }

  _collectToolsUsed(turn) {
    if (!turn) return [];
    if (turn.toolsTotal <= MAX_TOOL_TRACE_ITEMS) {
      return Array.from(turn.tools.values());
    }
    const headIds = new Set(turn.toolHead.map((h) => h.id));
    const latestTail = Array.from(turn.tools.entries())
      .filter(([id]) => !headIds.has(id))
      .slice(-MAX_TOOL_TRACE_TAIL_ITEMS)
      .map(([, entry]) => entry);
    return [...turn.toolHead.map((h) => h.entry), ...latestTail];
  }

  _buildTurnResult(turn) {
    const payload = turn.terminalEvent?.payload || {};
    let response = turn.streamedText;
    const finalText = normalizeResponseText(payload.response);
    if (finalText) response = finalText;

    const result = {
      ok: turn.status === 'completed' || turn.status === 'stopped',
      status: turn.status,
      sessionId: turn.sessionId,
      cwd: turn.cwd,
      mode: turn.mode,
      ...(turn.model ? { model: turn.model } : {}),
      response,
      toolsUsedTotal: turn.toolsTotal,
      toolsUsed: this._collectToolsUsed(turn),
      deniedPermissions: turn.deniedPermissions,
      warnings: turn.warnings,
      durationMs: (turn.finishedAt || Date.now()) - turn.startedAt,
    };

    if (payload.usage !== undefined) {
      result.usage = payload.usage;
    } else if (turn.status === 'completed') {
      result.usage = null;
    }

    if (turn.status === 'failed') {
      const primary = payload.error?.message || payload.message || turn.error || '';
      const underlying = payload.error?.underlyingErrorMessage || payload.error?.detail || '';
      const combinedError =
        primary && underlying && !primary.includes(underlying)
          ? `${primary} (${underlying})`
          : primary || underlying || slicePrefix(JSON.stringify(payload.error || payload), 500);
      result.error = redactSensitive(combinedError);
    } else if (turn.status === 'permission_loop') {
      result.error = redactSensitive(
        turn.error ||
          `Aborted after ${turn.deniedPermissions.length} denied permission escalations in a single turn (permission loop guard).`,
      );
    } else if (turn.status === 'cancelled') {
      result.error = redactSensitive(turn.error || 'Turn ended as cancelled.');
    } else if (turn.status === 'stopped' && turn.error) {
      result.error = redactSensitive(turn.error);
    }

    return result;
  }

  /**
   * Wait for an active turn. On timeout the turn keeps running and a `"running"` snapshot
   * is returned; on `signal` abort, `session/stop` is sent and `{ ok: false, status: "cancelled" }`
   * is returned.
   */
  async waitForTurn(sessionId, options = {}) {
    this._beginOp();
    try {
      const sid = toTrimmedString(sessionId);
      if (!sid) throw new Error('sessionId is required');
      const turn = this._activeTurns.get(sid);
      if (!turn) {
        const finished = this._finishedTurns.get(sid);
        if (finished) {
          this._clearFinishedTurn(sid);
          return finished.result;
        }
        throw new Error(
          `No active turn found for session ${sid}. It may have already finished; use readSession({ sessionId }) to inspect the stored messages.`,
        );
      }

      if (turn.status !== 'running') {
        const result = this._buildTurnResult(turn);
        this._clearFinishedTurn(sid);
        this._cleanupTurn(turn);
        return result;
      }

      const waitMs = normalizeWaitMs(options.waitMs);
      const signal = options.signal;

      const outcome = await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let onAbort = null;

        const finish = (value) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal && onAbort) {
            try {
              signal.removeEventListener('abort', onAbort);
            } catch {
              // ignore
            }
          }
          resolve(value);
        };

        turn.done.promise.then(
          () => finish('done'),
          () => finish('done'),
        );
        timer = setTimeout(() => finish('timeout'), waitMs);

        if (signal) {
          if (signal.aborted) {
            finish('abort');
            return;
          }
          onAbort = () => finish('abort');
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });

      if (outcome === 'abort') {
        const stopped = await this.stopSession({ sessionId: sid });
        return {
          ...stopped,
          ok: false,
          status: 'cancelled',
          error: 'Turn was cancelled by host and session/stop was sent.',
        };
      }

      if (turn.status !== 'running') {
        const result = this._buildTurnResult(turn);
        this._clearFinishedTurn(sid);
        this._cleanupTurn(turn);
        return result;
      }

      return this._buildRunningResult(turn);
    } finally {
      this._endOp();
    }
  }

  /**
   * Send `session/stop`, wait up to `stopWaitMs` for the active turn to unwind, and return
   * `{ ok: !stopError, status: "stopped", ... }` with no bogus `error` field on clean stops.
   */
  async stopSession({ sessionId, signal, skipWait = false } = {}) {
    this._beginOp();
    try {
      const sid = toTrimmedString(sessionId);
      if (!sid) throw new Error('sessionId is required');
      this._clearFinishedTurn(sid);
      const turn = this._activeTurns.get(sid);
      const rpc = this._rpc;

      if (turn) turn.stoppingByHost = true;

      const forceStop = (t, errText = null) => {
        if (t.status === 'running') {
          t.status = 'stopped';
          t.finishedAt = Date.now();
        }
        if (errText) t.error = errText;
        try {
          t.done.resolve(t);
        } catch {
          // ignore
        }
      };

      if (!rpc || !rpc.isAlive()) {
        if (turn) {
          forceStop(turn);
          const result = this._buildTurnResult(turn);
          result.ok = true;
          result.status = 'stopped';
          delete result.error;
          this._cleanupTurn(turn);
          return result;
        }
        return { ok: true, status: 'stopped', sessionId: sid, durationMs: 0 };
      }

      let stopError = null;
      try {
        await rpc.call('session/stop', { sessionId: sid }, SETUP_OP_TIMEOUT_MS, signal);
      } catch (e) {
        stopError = redactSensitive(e.message);
      }

      const waitBudget = skipWait ? 0 : Math.max(0, Number(this.stopWaitMs) || 0);
      if (turn && turn.status === 'running' && waitBudget > 0) {
        await new Promise((resolve) => {
          let settled = false;
          let onAbort = null;
          const timer = setTimeout(finish, waitBudget);
          function finish() {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (signal && onAbort) {
              try {
                signal.removeEventListener('abort', onAbort);
              } catch {
                // ignore
              }
            }
            resolve();
          }
          turn.done.promise.then(finish, finish);
          if (signal) {
            if (signal.aborted) {
              finish();
              return;
            }
            onAbort = finish;
            signal.addEventListener('abort', onAbort, { once: true });
          }
        });
      }

      if (turn) {
        forceStop(turn, stopError);
        const result = this._buildTurnResult(turn);
        result.ok = !stopError;
        result.status = 'stopped';
        if (stopError) result.error = stopError;
        else delete result.error;
        this._clearFinishedTurn(sid);
        this._cleanupTurn(turn);
        return result;
      }

      return {
        ok: !stopError,
        status: 'stopped',
        sessionId: sid,
        durationMs: 0,
        ...(stopError ? { error: stopError } : {}),
      };
    } finally {
      this._endOp();
    }
  }

  dispose() {
    this._disposed = true;
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    for (const turn of [...this._activeTurns.values()]) {
      this._cleanupTurn(turn);
    }
    for (const entry of this._finishedTurns.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this._finishedTurns.clear();
    this._pendingTurns.clear();
    if (this._rpc) {
      try {
        this._rpc.close();
      } catch {
        // ignore
      }
      this._rpc = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Exports + built-in diagnostic
// ---------------------------------------------------------------------------

module.exports = {
  ZCodeController,
  ZCodeRpcClient,
  discoverZCode,
  inspectConfiguredModels,
  loadOfflineModelCatalog,
  normalizeReasoningLevels,
  resolveEffectiveSelection,
  buildModelsCatalogView,
  extractModelsFromSnapshot,
  resolvePluginDataDir,
  readPluginSettings,
  writePluginSettings,
  clearPluginSettings,
  resolveModelSpec,
  evaluatePermission,
  summarizeUserInputRequest,
  validateCwd,
  isPathInside,
  redactSensitive,
  truncateHeadTail,
  normalizeResponseText,
  clampInt,
  slicePrefix,
  sliceSuffix,
  sanitizeWellFormed,
  ALLOWED_MODES,
  TURN_IDLE_TIMEOUT_MS,
  TURN_MAX_DURATION_MS,
};

if (require.main === module) {
  const controller = new ZCodeController({ idleReapMs: 0 });
  controller
    .health()
    .then((res) => {
      console.log(sanitizeWellFormed(JSON.stringify(res, null, 2)));
      process.exitCode = res.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error(`[zcode-bridge] ${redactSensitive(err.message)}`);
      process.exitCode = 1;
    })
    .finally(() => controller.dispose());
}
