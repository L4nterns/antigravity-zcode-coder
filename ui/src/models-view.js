/**
 * Pure view & state helpers for the ZCode Models MCP App.
 *
 * CommonJS with `module.exports`: bundlers inline this module into `models-app.js` with
 * zero config, and `node --test` requires it directly. No imports, no DOM access.
 */
'use strict';

function toTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Human-readable context window. Input may be a positive number or numeric string; anything
 * unusable renders nothing (null) instead of a bogus "0K ctx".
 */
function formatContext(tokens) {
  if (tokens === null || tokens === undefined || typeof tokens === 'boolean' || tokens === '') {
    return null;
  }
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1000000) {
    const rounded = Number((n / 1000000).toFixed(1));
    return `${rounded}M ctx`;
  }
  if (n < 1000) return `${Math.round(n)} ctx`;
  return `${Math.round(n / 1000)}K ctx`;
}

function firstTextContent(result) {
  if (!Array.isArray(result?.content)) return null;
  const item = result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
  const text = toTrimmed(item?.text);
  return text || null;
}

/**
 * Extract the structured catalog payload from an MCP `CallToolResult`.
 *
 * `zcode_models` always returns catalog state in `structuredContent` and human-readable
 * text in `content[0].text`. Plain text is only read as an error message when
 * `result.isError === true`; non-error results without `structuredContent` return `null`.
 */
function parsePayload(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const sc =
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
      ? result.structuredContent
      : null;

  if (result.isError === true) {
    const scError = toTrimmed(sc?.error) || null;
    return {
      error: scError || firstTextContent(result) || 'Failed to update ZCode models.',
    };
  }
  return sc;
}

function sourceLabel(src) {
  switch (src) {
    case 'plugin_selection':
      return { text: 'PLUGIN DEFAULT', tone: 'info' };
    case 'zcode_default':
      return { text: 'ZCODE DEFAULT', tone: 'neutral' };
    default:
      return { text: String(src || 'UNKNOWN').toUpperCase(), tone: 'neutral' };
  }
}

function catalogSourceLabel(src) {
  return src === 'zcode-runtime' ? 'Live Runtime' : 'Offline Config';
}

function getEffectiveModelKey(data) {
  return toTrimmed(data?.effectiveDefault?.model) || null;
}

/** Plugin selection key, or null when settings are missing/partial (`{ model: {} }`). */
function getPluginSelectedKey(data) {
  const m = data?.pluginSelection?.model;
  const providerId = toTrimmed(m?.providerId);
  const modelId = toTrimmed(m?.modelId);
  return providerId && modelId ? `${providerId}/${modelId}` : null;
}

/**
 * True when any plugin selection is persisted. Corrupt/partial settings still count, so
 * the UI offers "Use ZCode Default" to clear a broken `settings.json`.
 */
function hasPluginSelection(data) {
  return Boolean(getPluginSelectedKey(data)) || Boolean(data?.pluginSelection);
}

/**
 * Reasoning level currently in effect: the saved plugin level, or (for ZCode's own
 * default) the live runtime's reasoning level. Null means "the model's own default".
 */
function getEffectiveThoughtLevel(data) {
  if (!data) return null;
  const explicit = toTrimmed(data.effectiveDefault?.thoughtLevel);
  if (explicit) return explicit;
  if (data.effectiveDefault?.source === 'zcode_default') {
    return toTrimmed(data.zcodeCurrent?.options?.reasoningLevel) || null;
  }
  return null;
}

/**
 * Normalize a ZCode model reference into `providerId/modelId`. Matches `normalizeModelKey`
 * in `zcode-bridge.js` (`string`, `{ providerId, modelId }`, `{ ref: { providerId, modelId } }`,
 * or `{ key }`).
 */
function snapshotModelKey(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const providerId = toTrimmed(value.providerId) || toTrimmed(value.ref?.providerId);
    const modelId = toTrimmed(value.modelId) || toTrimmed(value.ref?.modelId);
    if (providerId && modelId) return `${providerId}/${modelId}`;
    const key = toTrimmed(value.key);
    if (key) return key;
  }
  return null;
}

const UNVERIFIED_THOUGHT_LEVEL_WARNING =
  'thoughtLevel could not be verified because the model catalog did not advertise reasoningLevels.';

/**
 * Deterministically derive any non-fatal selection warning from the catalog state itself,
 * so an unverified `thoughtLevel` warning survives `Refresh` (`list`) and view reopens.
 */
function deriveCatalogWarning(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const explicit = toTrimmed(data.warning);
  if (explicit) return explicit;
  if (data.effectiveDefault?.valid === false) return null;

  const pluginKey = getPluginSelectedKey(data);
  const savedLevel = toTrimmed(data.pluginSelection?.thoughtLevel);
  if (!pluginKey || !savedLevel || !Array.isArray(data.models)) return null;

  const entry = data.models.find((m) => snapshotModelKey(m) === pluginKey);
  if (!entry) return null;
  const levels = Array.isArray(entry.reasoningLevels) ? entry.reasoningLevels : [];
  if (levels.length === 0) return UNVERIFIED_THOUGHT_LEVEL_WARNING;
  return null;
}

/**
 * Per-card derived state, including reasoning pill state and recovery affordances when a
 * saved `thoughtLevel` is unverified (`reasoningLevels: []`) or invalid (`valid: false`).
 */
function computeCardState(data, model) {
  const key = snapshotModelKey(model);
  const effectiveKey = getEffectiveModelKey(data);
  const pluginKey = getPluginSelectedKey(data);
  const effectiveValid = data?.effectiveDefault?.valid !== false;
  const effectiveLevel = getEffectiveThoughtLevel(data);
  const isEffective = Boolean(key) && effectiveKey === key && effectiveValid;
  const isPluginSelected = Boolean(key) && pluginKey === key;
  const isInvalidSelection = isPluginSelected && !effectiveValid;
  const savedPluginLevel = isPluginSelected ? toTrimmed(data?.pluginSelection?.thoughtLevel) || null : null;
  const levels = Array.isArray(model?.reasoningLevels) ? model.reasoningLevels : [];
  const unlistedSelectedLevel =
    savedPluginLevel && !levels.includes(savedPluginLevel) ? savedPluginLevel : null;
  const activeLevelForCard = isPluginSelected
    ? savedPluginLevel
    : isEffective
      ? effectiveLevel
      : null;
  const defaultPillActive =
    (isPluginSelected && !savedPluginLevel && effectiveValid) ||
    (isEffective && !isPluginSelected && !activeLevelForCard);

  return {
    key,
    isEffective,
    isPluginSelected,
    isInvalidSelection,
    hasPluginSelection: hasPluginSelection(data),
    activeLevelForCard,
    unlistedSelectedLevel,
    showLevelsRow: levels.length > 0 || Boolean(unlistedSelectedLevel),
    defaultPillActive,
    selectedDisabled: isPluginSelected,
  };
}

/**
 * True when clicking a model or reasoning level would write the exact plugin selection
 * already persisted on disk. Clicking a ZCode-default card is NOT a no-op because it
 * promotes that model/level to an explicit plugin selection.
 */
function isNoOpSelection(data, modelKey, thoughtLevel) {
  const key = toTrimmed(modelKey);
  if (!key || key !== getPluginSelectedKey(data)) return false;
  if (thoughtLevel === undefined) return true;
  const nextLevel = toTrimmed(thoughtLevel) || null;
  const currentLevel = toTrimmed(data?.pluginSelection?.thoughtLevel) || null;
  return nextLevel === currentLevel;
}

/**
 * Filter the catalog by key/label/provider/modelId. The search box disappears at <= 4 models,
 * so a leftover query is reset there to prevent a hidden filter from trapping the user.
 */
function filterModels(models, query) {
  const list = Array.isArray(models) ? models : [];
  const effectiveQuery = list.length <= 4 ? '' : String(query ?? '');
  const q = effectiveQuery.trim().toLowerCase();
  if (!q) return { models: list, query: effectiveQuery };
  const filtered = list.filter(
    (m) =>
      (m?.key || '').toLowerCase().includes(q) ||
      (m?.label || '').toLowerCase().includes(q) ||
      (m?.modelId || '').toLowerCase().includes(q) ||
      (m?.providerName || '').toLowerCase().includes(q) ||
      (m?.providerId || '').toLowerCase().includes(q),
  );
  return { models: filtered, query: effectiveQuery };
}

/** Group models by provider display name while preserving ZCode's catalog order. */
function groupModelsByProvider(models) {
  const list = Array.isArray(models) ? models : [];
  const groups = new Map();
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const providerName = toTrimmed(m.providerName) || toTrimmed(m.providerId) || 'Other';
    if (!groups.has(providerName)) groups.set(providerName, []);
    groups.get(providerName).push(m);
  }
  return [...groups.entries()].map(([providerName, items]) => ({
    providerName,
    models: items,
  }));
}

/** Pure summary model for the hero banner. */
function buildHeroSummary(data) {
  const models = Array.isArray(data?.models) ? data.models : [];
  const modelCount = models.length;
  const effectiveKey = getEffectiveModelKey(data);
  const effectiveLevel = getEffectiveThoughtLevel(data);
  const sourceBadge = sourceLabel(data?.effectiveDefault?.source);
  const effectiveInvalid = data?.effectiveDefault?.valid === false;
  const invalidWarning = effectiveInvalid
    ? toTrimmed(data?.effectiveDefault?.warning) || 'Saved model is no longer available in ZCode.'
    : null;

  let effectiveDisplay = effectiveKey;
  if (!effectiveDisplay) {
    if (modelCount === 0) {
      effectiveDisplay = 'No models configured';
    } else if (data?.effectiveDefault?.source === 'zcode_default') {
      effectiveDisplay = 'ZCode default (auto)';
    } else {
      effectiveDisplay = 'Not configured';
    }
  }

  return {
    effectiveKey,
    effectiveDisplay,
    effectiveLevel,
    sourceBadge,
    effectiveInvalid,
    invalidWarning,
    modelCount,
  };
}

/**
 * Compute which previously-applied host CSS variables were omitted in a new `hostContext`
 * update (so stale inline custom properties are removed on theme switches) alongside the
 * next active key list and `{ [key]: value }` map.
 */
function diffHostStyleVariables(previousKeys, nextVariables) {
  const prev =
    previousKeys instanceof Set
      ? [...previousKeys]
      : Array.isArray(previousKeys)
        ? previousKeys
        : [];
  if (!nextVariables || typeof nextVariables !== 'object' || Array.isArray(nextVariables)) {
    return { toRemove: [], toSet: {}, nextKeys: prev };
  }
  const toSet = {};
  const nextKeys = [];
  for (const [key, value] of Object.entries(nextVariables)) {
    if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
      toSet[key] = value;
      nextKeys.push(key);
    }
  }
  const nextKeySet = new Set(nextKeys);
  const toRemove = prev.filter((key) => !nextKeySet.has(key));
  return { toRemove, toSet, nextKeys };
}

// ---------------------------------------------------------------------------
// Request / connection / concurrency state transitions
// ---------------------------------------------------------------------------

function isWriteBusyKey(busyKey) {
  return typeof busyKey === 'string' && (busyKey === 'clear' || busyKey.startsWith('select:'));
}

function isReadBusyKey(busyKey) {
  return busyKey === 'init' || busyKey === 'refresh';
}

/**
 * Writes (`select:*`, `clear`) are mutually exclusive with everything else, while an
 * in-flight read (`init`, `refresh`) may be superseded by a user write so a slow catalog
 * refresh never locks out model selection.
 */
function canStartRequest(state, nextBusyKey) {
  const current = state?.busyKey || null;
  if (!current) return true;
  if (isWriteBusyKey(current)) return false;
  return isWriteBusyKey(nextBusyKey);
}

/**
 * Begin a tool request. Increments `requestToken` so any superseded read cannot overwrite
 * state when it later settles. `loading` is only true when there is no catalog yet.
 */
function beginRequestState(state, busyKey) {
  return {
    ...state,
    requestToken: (state?.requestToken || 0) + 1,
    busyKey,
    error: null,
    loading: !state?.data,
  };
}

/**
 * Host cancellation (`ontoolcancelled`). Clears an in-flight `init` read so the Retry
 * button is immediately interactive, and preserves any explicit error already recorded.
 */
function cancelState(state) {
  const clearingInit = state?.busyKey === 'init';
  const next = {
    ...state,
    loading: false,
    ...(clearingInit
      ? {
          busyKey: null,
          requestToken: (state?.requestToken || 0) + 1,
        }
      : {}),
  };
  if (!state?.data && !state?.error) {
    next.error = 'The host cancelled the model request before a catalog arrived.';
  }
  return next;
}

/** Retry must reconnect first when `app.connect()` never succeeded. */
function shouldReconnectOnRetry(state) {
  return !state?.connected;
}

/**
 * Next persistent-warning value. A fresh warning wins; a full catalog or minimal clear
 * fallback recomputes deterministically from `nextData` (preserving unverified-thoughtLevel
 * warnings across `Refresh` while clearing resolved ones); unrelated partial payloads keep
 * the previous warning.
 */
function resolveWarning(previousWarning, payload, mergedWarning, nextData = undefined) {
  if (mergedWarning) return mergedWarning;
  if (payload && ((payload.action === 'clear' && payload.ok === true) || Array.isArray(payload.models))) {
    return deriveCatalogWarning(nextData !== undefined ? nextData : payload);
  }
  return previousWarning || deriveCatalogWarning(nextData) || null;
}

/**
 * Merge a tool payload into the current view state.
 *
 * Only a payload carrying a `models` array replaces the catalog. Error payloads and partial
 * payloads keep the last good catalog and surface their error/warning instead. A minimal
 * `{ action: 'clear', ok: true }` fallback updates the existing catalog locally.
 */
function mergePayload(previousData, payload) {
  const next = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  if (!next) {
    return { data: previousData || null, error: 'Failed to load ZCode models.', warning: null };
  }
  if (Array.isArray(next.models)) {
    return {
      data: next,
      error: toTrimmed(next.error) || null,
      warning: deriveCatalogWarning(next),
    };
  }

  const error = toTrimmed(next.error) || null;
  const warning = toTrimmed(next.warning) || null;

  if (
    next.action === 'clear' &&
    next.ok === true &&
    previousData &&
    typeof previousData === 'object' &&
    !Array.isArray(previousData)
  ) {
    const defaultModel =
      snapshotModelKey(previousData.zcodeCurrent) || snapshotModelKey(previousData.zcodeLastUsed);
    const defaultThought = toTrimmed(previousData.zcodeCurrent?.options?.reasoningLevel) || null;
    const { warning: _clearedWarning, ...restPrevious } = previousData;
    return {
      data: {
        ...restPrevious,
        pluginSelection: null,
        effectiveDefault: {
          source: 'zcode_default',
          model: defaultModel,
          thoughtLevel: defaultThought,
        },
      },
      error,
      warning,
    };
  }

  return { data: previousData || null, error, warning };
}

/**
 * Apply an unsolicited host `ontoolresult` notification.
 *
 * When a local write (`select:*` or `clear`) is still in flight, keep the write's `busyKey`
 * and `requestToken` so an earlier host push cannot unlock controls mid-write or let a stale
 * result win; otherwise bump `requestToken` and clear any read `busyKey` (`init`/`refresh`)
 * so the stale read cannot overwrite this fresh host payload later.
 */
function settleHostResultState(state, result) {
  if (isWriteBusyKey(state?.busyKey)) {
    return state;
  }
  const payload = parsePayload(result);
  const merged = mergePayload(state?.data || null, payload);
  let error = merged.error;
  if (result?.isError && !error) error = 'Failed to update ZCode models.';
  const warning = resolveWarning(state?.warning || null, payload, merged.warning, merged.data);
  return {
    ...state,
    requestToken: (state?.requestToken || 0) + 1,
    busyKey: null,
    loading: false,
    data: merged.data,
    error,
    warning,
  };
}

module.exports = {
  UNVERIFIED_THOUGHT_LEVEL_WARNING,
  escapeHtml,
  formatContext,
  parsePayload,
  sourceLabel,
  catalogSourceLabel,
  getEffectiveModelKey,
  getPluginSelectedKey,
  hasPluginSelection,
  getEffectiveThoughtLevel,
  snapshotModelKey,
  deriveCatalogWarning,
  computeCardState,
  isNoOpSelection,
  filterModels,
  groupModelsByProvider,
  buildHeroSummary,
  diffHostStyleVariables,
  mergePayload,
  isWriteBusyKey,
  isReadBusyKey,
  canStartRequest,
  beginRequestState,
  cancelState,
  shouldReconnectOnRetry,
  resolveWarning,
  settleHostResultState,
};
