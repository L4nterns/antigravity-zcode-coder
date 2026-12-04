'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
} = require('../ui/src/models-view.js');

const {
  escapeInlineStyle,
  escapeInlineScript,
  assembleHtml,
  nodePathsFromEnv,
} = require('../ui/build.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const HTML_BUNDLE_PATH = path.join(REPO_ROOT, 'ui', 'models-app.html');
const CSS_SOURCE_PATH = path.join(REPO_ROOT, 'ui', 'src', 'models-app.css');

// ---------------------------------------------------------------------------
// escapeHtml & formatContext
// ---------------------------------------------------------------------------

test('escapeHtml escapes all five HTML metacharacters and coerces nullish values', () => {
  assert.equal(
    escapeHtml(`<script src="x" data-a='1'>&</script>`),
    '&lt;script src=&quot;x&quot; data-a=&#39;1&#39;&gt;&amp;&lt;/script&gt;',
  );
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
  assert.equal(escapeHtml('plain-model_1/v2'), 'plain-model_1/v2');
});

test('formatContext formats numbers and numeric strings', () => {
  assert.equal(formatContext(128000), '128K ctx');
  assert.equal(formatContext('200000'), '200K ctx');
  assert.equal(formatContext(1000), '1K ctx');
  assert.equal(formatContext(1000000), '1M ctx');
  assert.equal(formatContext(1048576), '1M ctx');
  assert.equal(formatContext('1048576'), '1M ctx');
  assert.equal(formatContext(1500000), '1.5M ctx');
  assert.equal(formatContext(2000000), '2M ctx');
  assert.equal(formatContext(2097152), '2.1M ctx');
});

test('formatContext renders sub-1K values directly and rejects unusable input', () => {
  assert.equal(formatContext(999), '999 ctx');
  assert.equal(formatContext('500'), '500 ctx');
  assert.equal(formatContext(0), null);
  assert.equal(formatContext(-5), null);
  assert.equal(formatContext(''), null);
  assert.equal(formatContext(true), null);
  assert.equal(formatContext(false), null);
  assert.equal(formatContext('not-a-number'), null);
  assert.equal(formatContext(null), null);
  assert.equal(formatContext(undefined), null);
});

// ---------------------------------------------------------------------------
// parsePayload (structuredContent-only contract; no legacy JSON.parse shim)
// ---------------------------------------------------------------------------

test('parsePayload returns structuredContent for non-error results and rejects missing structuredContent', () => {
  const catalog = { source: 'zcode-runtime', models: [{ key: 'p/m1' }] };
  assert.equal(
    parsePayload({
      content: [{ type: 'text', text: 'Effective default: p/m1 (source: zcode_default)' }],
      structuredContent: catalog,
    }),
    catalog,
  );

  // A non-error result without structuredContent (e.g. >1 MiB trajectory truncation)
  // must return null rather than turning LLM summary text into a fake error banner.
  assert.equal(
    parsePayload({
      content: [{ type: 'text', text: 'Effective default: p/m1 (source: zcode_default)' }],
    }),
    null,
  );
  assert.equal(parsePayload({ structuredContent: ['not-a-plain-object'] }), null);
  assert.equal(parsePayload(null), null);
  assert.equal(parsePayload('bad'), null);
  assert.equal(parsePayload([]), null);
});

test('parsePayload extracts error text verbatim on isError:true without JSON.parse coercion', () => {
  assert.deepEqual(
    parsePayload({
      isError: true,
      content: [{ type: 'text', text: 'Unsupported thoughtLevel "turbo" for model "p/m1".' }],
    }),
    { error: 'Unsupported thoughtLevel "turbo" for model "p/m1".' },
  );

  // Even JSON-shaped strings stay literal error messages instead of being parsed away.
  for (const literal of ['null', '123', '[1, 2]', '{"unrelated":true}']) {
    assert.deepEqual(
      parsePayload({ isError: true, content: [{ type: 'text', text: literal }] }),
      { error: literal },
    );
  }

  assert.deepEqual(
    parsePayload({
      isError: true,
      structuredContent: { error: 'Structured failure' },
      content: [{ type: 'text', text: 'Fallback text' }],
    }),
    { error: 'Structured failure' },
  );

  assert.deepEqual(parsePayload({ isError: true, content: [] }), {
    error: 'Failed to update ZCode models.',
  });
});

// ---------------------------------------------------------------------------
// Labels, keys, snapshot normalization & thoughtLevel resolution
// ---------------------------------------------------------------------------

test('sourceLabel and catalogSourceLabel map server enums to display badges', () => {
  assert.deepEqual(sourceLabel('plugin_selection'), { text: 'PLUGIN DEFAULT', tone: 'info' });
  assert.deepEqual(sourceLabel('zcode_default'), { text: 'ZCODE DEFAULT', tone: 'neutral' });
  assert.deepEqual(sourceLabel(''), { text: 'UNKNOWN', tone: 'neutral' });
  assert.deepEqual(sourceLabel('custom_src'), { text: 'CUSTOM_SRC', tone: 'neutral' });

  assert.equal(catalogSourceLabel('zcode-runtime'), 'Live Runtime');
  assert.equal(catalogSourceLabel('personal-config-fallback'), 'Offline Config');
  assert.equal(catalogSourceLabel(null), 'Offline Config');
});

test('getEffectiveModelKey and snapshotModelKey normalize string, flat, ref, and key shapes', () => {
  assert.equal(getEffectiveModelKey({ effectiveDefault: { model: '  zai/glm-4.6  ' } }), 'zai/glm-4.6');
  assert.equal(getEffectiveModelKey({ effectiveDefault: { model: '' } }), null);
  assert.equal(getEffectiveModelKey(null), null);

  assert.equal(snapshotModelKey('  p/m1  '), 'p/m1');
  assert.equal(snapshotModelKey('   '), null);
  assert.equal(snapshotModelKey({ providerId: 'p', modelId: 'm2' }), 'p/m2');
  assert.equal(snapshotModelKey({ ref: { providerId: 'zai', modelId: 'glm-4.6' }, options: {} }), 'zai/glm-4.6');
  assert.equal(snapshotModelKey({ key: 'custom/deepseek-r1' }), 'custom/deepseek-r1');
  assert.equal(snapshotModelKey({ options: { reasoningLevel: 'enabled' } }), null);
  assert.equal(snapshotModelKey(null), null);
  assert.equal(snapshotModelKey(['p/m1']), null);
});

test('getEffectiveThoughtLevel prefers the plugin level, else the live ZCode default level', () => {
  assert.equal(getEffectiveThoughtLevel(null), null);
  assert.equal(
    getEffectiveThoughtLevel({ effectiveDefault: { source: 'plugin_selection', thoughtLevel: 'high' } }),
    'high',
  );
  assert.equal(
    getEffectiveThoughtLevel({
      effectiveDefault: { source: 'zcode_default' },
      zcodeCurrent: { options: { reasoningLevel: 'enabled' } },
    }),
    'enabled',
  );
  assert.equal(getEffectiveThoughtLevel({ effectiveDefault: { source: 'zcode_default' } }), null);
  assert.equal(
    getEffectiveThoughtLevel({
      effectiveDefault: { source: 'plugin_selection' },
      zcodeCurrent: { options: { reasoningLevel: 'enabled' } },
    }),
    null,
    "a live runtime level only applies to ZCode's own default",
  );
});

// ---------------------------------------------------------------------------
// Filtering, grouping, hero summary & host style variable diffing
// ---------------------------------------------------------------------------

const CATALOG = [
  {
    key: 'deepseek/deepseek-chat',
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    modelId: 'deepseek-chat',
    label: 'DeepSeek Chat',
  },
  {
    key: 'zai/glm-4.6',
    providerId: 'zai',
    providerName: 'Z.AI',
    modelId: 'glm-4.6',
    label: 'GLM-4.6',
  },
  { key: 'p/m1', providerId: 'prov-alpha', providerName: 'P', modelId: 'alpha-v1', label: 'Model 1' },
  { key: 'p/m2', providerId: 'p', providerName: 'P', modelId: 'm2', label: 'Model 2' },
  { key: 'p/m3', providerId: 'p', providerName: 'P', modelId: 'm3', label: 'Model 3' },
];

test('filterModels matches key, label, modelId, providerName, and providerId case-insensitively', () => {
  assert.deepEqual(
    filterModels(CATALOG, 'glm').models.map((m) => m.key),
    ['zai/glm-4.6'],
  );
  assert.deepEqual(
    filterModels(CATALOG, 'DEEP').models.map((m) => m.key),
    ['deepseek/deepseek-chat'],
  );
  assert.deepEqual(
    filterModels(CATALOG, 'z.a').models.map((m) => m.key),
    ['zai/glm-4.6'],
  );
  assert.deepEqual(
    filterModels(CATALOG, 'prov-alpha').models.map((m) => m.key),
    ['p/m1'],
  );
  assert.deepEqual(
    filterModels(CATALOG, 'alpha-v1').models.map((m) => m.key),
    ['p/m1'],
  );
  assert.equal(filterModels(CATALOG, '   ').models.length, 5);
  assert.equal(filterModels(undefined, 'x').models.length, 0);
});

test('filterModels resets the query when the catalog shrinks to 4 or fewer models', () => {
  const result = filterModels(CATALOG.slice(0, 4), 'glm');
  assert.equal(result.query, '', 'a hidden search filter must not trap the user');
  assert.equal(result.models.length, 4);

  const boundary = filterModels(CATALOG.slice(0, 4), 'no-match');
  assert.equal(boundary.query, '');
  assert.equal(boundary.models.length, 4);

  assert.equal(filterModels(CATALOG, 'glm').query, 'glm');
});

test('groupModelsByProvider preserves ZCode order and falls back to providerId then Other', () => {
  const groups = groupModelsByProvider([
    { key: 'a/1', providerName: 'Alpha' },
    { key: 'b/1', providerId: 'beta-id' },
    { key: 'a/2', providerName: 'Alpha' },
    { key: 'c/1' },
  ]);
  assert.deepEqual(
    groups.map((g) => ({ name: g.providerName, keys: g.models.map((m) => m.key) })),
    [
      { name: 'Alpha', keys: ['a/1', 'a/2'] },
      { name: 'beta-id', keys: ['b/1'] },
      { name: 'Other', keys: ['c/1'] },
    ],
  );
});

test('buildHeroSummary avoids claiming ZCode default (auto) when 0 models exist', () => {
  const empty = buildHeroSummary({
    effectiveDefault: { source: 'zcode_default', model: null, thoughtLevel: null },
    models: [],
  });
  assert.equal(empty.effectiveDisplay, 'No models configured');
  assert.equal(empty.modelCount, 0);

  const autoWithModels = buildHeroSummary({
    effectiveDefault: { source: 'zcode_default', model: null, thoughtLevel: null },
    models: [{ key: 'p/m1' }],
  });
  assert.equal(autoWithModels.effectiveDisplay, 'ZCode default (auto)');
  assert.equal(autoWithModels.modelCount, 1);

  const invalid = buildHeroSummary({
    effectiveDefault: {
      source: 'plugin_selection',
      model: 'p/gone',
      valid: false,
      warning: 'Unknown model "p/gone".',
    },
    models: [{ key: 'p/m1' }],
  });
  assert.equal(invalid.effectiveInvalid, true);
  assert.equal(invalid.invalidWarning, 'Unknown model "p/gone".');
});

test('diffHostStyleVariables removes omitted tokens on theme switches and ignores partial updates', () => {
  const first = diffHostStyleVariables([], {
    '--color-background-primary': '#16181d',
    '--color-border-danger': '#f85149',
    ignoredKey: 'nope',
    '--omitted': undefined,
  });
  assert.deepEqual(first.toRemove, []);
  assert.deepEqual(first.toSet, {
    '--color-background-primary': '#16181d',
    '--color-border-danger': '#f85149',
  });
  assert.deepEqual(first.nextKeys, ['--color-background-primary', '--color-border-danger']);

  // Switching to a light theme that omits `--color-border-danger` removes the stale dark value.
  const switched = diffHostStyleVariables(first.nextKeys, {
    '--color-background-primary': '#ffffff',
  });
  assert.deepEqual(switched.toRemove, ['--color-border-danger']);
  assert.deepEqual(switched.toSet, { '--color-background-primary': '#ffffff' });
  assert.deepEqual(switched.nextKeys, ['--color-background-primary']);

  // A host notification without `styles.variables` leaves previously applied keys intact.
  const unchanged = diffHostStyleVariables(switched.nextKeys, undefined);
  assert.deepEqual(unchanged.toRemove, []);
  assert.deepEqual(unchanged.toSet, {});
  assert.deepEqual(unchanged.nextKeys, ['--color-background-primary']);
});

// ---------------------------------------------------------------------------
// mergePayload & deterministic warnings
// ---------------------------------------------------------------------------

test('mergePayload preserves the last good catalog on error or partial payloads', () => {
  const previous = { models: [{ key: 'p/m1' }], source: 'zcode-runtime' };

  const errored = mergePayload(previous, { error: 'boom' });
  assert.equal(errored.data, previous);
  assert.equal(errored.error, 'boom');
  assert.equal(errored.warning, null);

  const partial = mergePayload(previous, { warning: 'stale selection' });
  assert.equal(partial.data, previous);
  assert.equal(partial.error, null);
  assert.equal(partial.warning, 'stale selection');

  const fresh = { models: [{ key: 'p/m2' }], source: 'zcode-runtime' };
  const replaced = mergePayload(previous, fresh);
  assert.equal(replaced.data, fresh);
  assert.equal(replaced.error, null);
  assert.equal(replaced.warning, null);

  const missing = mergePayload(previous, null);
  assert.equal(missing.data, previous);
  assert.match(missing.error, /Failed to load ZCode models/);
});

test('mergePayload does not blank the catalog for a payload whose models is not an array', () => {
  const previous = { models: [{ key: 'p/m1' }] };
  const corrupt = mergePayload(previous, { models: 'not-an-array', error: 'corrupt' });
  assert.equal(corrupt.data, previous);
  assert.equal(corrupt.error, 'corrupt');
});

test('mergePayload applies minimal clear fallback across flat, ref, and options-only zcodeCurrent shapes', () => {
  const previous = {
    source: 'zcode-runtime',
    warning: UNVERIFIED_THOUGHT_LEVEL_WARNING,
    effectiveDefault: { source: 'plugin_selection', model: 'p/m1', thoughtLevel: 'high' },
    pluginSelection: { model: { providerId: 'p', modelId: 'm1' }, thoughtLevel: 'high' },
    zcodeCurrent: { providerId: 'p', modelId: 'm2' },
    zcodeLastUsed: 'p/m3',
    models: [{ key: 'p/m1' }, { key: 'p/m2' }],
  };

  const merged = mergePayload(previous, { action: 'clear', ok: true });
  assert.notEqual(merged.data, previous, 'the previous object must not be mutated');
  assert.equal(merged.data.pluginSelection, null);
  assert.equal('warning' in merged.data, false, 'stale selection warning must be removed on clear');
  assert.deepEqual(merged.data.effectiveDefault, {
    source: 'zcode_default',
    model: 'p/m2',
    thoughtLevel: null,
  });
  assert.equal(merged.data.models.length, 2);

  // Real ZCode session snapshot shape `{ ref: { providerId, modelId }, options: { reasoningLevel } }`.
  const nestedRef = mergePayload(
    {
      ...previous,
      zcodeCurrent: { ref: { providerId: 'zai', modelId: 'glm-4.6' }, options: { reasoningLevel: 'medium' } },
    },
    { action: 'clear', ok: true },
  );
  assert.deepEqual(nestedRef.data.effectiveDefault, {
    source: 'zcode_default',
    model: 'zai/glm-4.6',
    thoughtLevel: 'medium',
  });

  // Options-only zcodeCurrent must fall back via `||` to zcodeLastUsed instead of short-circuiting to null.
  const optionsOnlyCurrent = mergePayload(
    {
      ...previous,
      zcodeCurrent: { options: { reasoningLevel: 'enabled' } },
      zcodeLastUsed: { ref: { providerId: 'p', modelId: 'm3' } },
    },
    { action: 'clear', ok: true },
  );
  assert.deepEqual(optionsOnlyCurrent.data.effectiveDefault, {
    source: 'zcode_default',
    model: 'p/m3',
    thoughtLevel: 'enabled',
  });

  const noPrevious = mergePayload(null, { action: 'clear', ok: true });
  assert.equal(noPrevious.data, null);
});

test('deriveCatalogWarning and resolveWarning persist unverified thoughtLevel warnings across Refresh', () => {
  const unverifiedCatalog = {
    source: 'personal-config-fallback',
    effectiveDefault: { source: 'plugin_selection', model: 'custom/r1', thoughtLevel: 'high', valid: true },
    pluginSelection: { model: { providerId: 'custom', modelId: 'r1' }, thoughtLevel: 'high' },
    models: [{ key: 'custom/r1', providerId: 'custom', modelId: 'r1', reasoningLevels: [] }],
  };

  // Even when `list` omits top-level `warning`, deriveCatalogWarning computes it from state.
  assert.equal(deriveCatalogWarning(unverifiedCatalog), UNVERIFIED_THOUGHT_LEVEL_WARNING);
  assert.equal(
    resolveWarning(UNVERIFIED_THOUGHT_LEVEL_WARNING, unverifiedCatalog, null, unverifiedCatalog),
    UNVERIFIED_THOUGHT_LEVEL_WARNING,
    'Refresh must not wipe out an active unverified-thoughtLevel warning',
  );

  const verifiedCatalog = {
    ...unverifiedCatalog,
    models: [{ key: 'custom/r1', providerId: 'custom', modelId: 'r1', reasoningLevels: ['low', 'high'] }],
  };
  assert.equal(deriveCatalogWarning(verifiedCatalog), null);
  assert.equal(resolveWarning(UNVERIFIED_THOUGHT_LEVEL_WARNING, verifiedCatalog, null, verifiedCatalog), null);
  assert.equal(resolveWarning('stale warning', { action: 'clear', ok: true }, null, null), null);
  assert.equal(
    resolveWarning('stale warning', { ok: true }, null, null),
    'stale warning',
    'unrelated partial payloads keep the previous warning',
  );
});

// ---------------------------------------------------------------------------
// computeCardState & isNoOpSelection
// ---------------------------------------------------------------------------

test('computeCardState disables Selected for the plugin-selected model and activates matching pills', () => {
  const data = {
    effectiveDefault: { source: 'plugin_selection', model: 'p/m1', thoughtLevel: 'high', valid: true },
    pluginSelection: { model: { providerId: 'p', modelId: 'm1' }, thoughtLevel: 'high' },
  };
  const card = computeCardState(data, { key: 'p/m1', reasoningLevels: ['low', 'high'] });
  assert.equal(card.isEffective, true);
  assert.equal(card.isPluginSelected, true);
  assert.equal(card.isInvalidSelection, false);
  assert.equal(card.selectedDisabled, true);
  assert.equal(card.activeLevelForCard, 'high');
  assert.equal(card.unlistedSelectedLevel, null);
  assert.equal(card.showLevelsRow, true);
  assert.equal(card.defaultPillActive, false);
});

test('computeCardState activates Default for a level-less plugin selection or ZCode default', () => {
  const pluginNoLevel = computeCardState(
    {
      effectiveDefault: { source: 'plugin_selection', model: 'p/m1', thoughtLevel: null },
      pluginSelection: { model: { providerId: 'p', modelId: 'm1' }, thoughtLevel: null },
    },
    { key: 'p/m1', reasoningLevels: ['low', 'high'] },
  );
  assert.equal(pluginNoLevel.defaultPillActive, true);
  assert.equal(pluginNoLevel.activeLevelForCard, null);
  assert.equal(pluginNoLevel.selectedDisabled, true);

  const zcodeDefault = computeCardState(
    { effectiveDefault: { source: 'zcode_default', model: 'p/m1' }, zcodeCurrent: null },
    { key: 'p/m1', reasoningLevels: ['low', 'high'] },
  );
  assert.equal(zcodeDefault.isEffective, true);
  assert.equal(zcodeDefault.isPluginSelected, false);
  assert.equal(zcodeDefault.defaultPillActive, true);
  assert.equal(zcodeDefault.selectedDisabled, false);

  const zcodeDefaultWithLevel = computeCardState(
    {
      effectiveDefault: { source: 'zcode_default', model: 'p/m1' },
      zcodeCurrent: { options: { reasoningLevel: 'low' } },
    },
    { key: 'p/m1', reasoningLevels: ['low', 'high'] },
  );
  assert.equal(zcodeDefaultWithLevel.defaultPillActive, false);
  assert.equal(zcodeDefaultWithLevel.activeLevelForCard, 'low');
});

test('computeCardState exposes Default reset row on unverified or invalid saved thoughtLevel and suppresses false Active', () => {
  // Unverified saved thoughtLevel on a model with empty reasoningLevels (`[]`):
  const unverified = computeCardState(
    {
      effectiveDefault: { source: 'plugin_selection', model: 'custom/r1', thoughtLevel: 'high', valid: true },
      pluginSelection: { model: { providerId: 'custom', modelId: 'r1' }, thoughtLevel: 'high' },
    },
    { key: 'custom/r1', reasoningLevels: [] },
  );
  assert.equal(unverified.isEffective, true);
  assert.equal(unverified.isInvalidSelection, false);
  assert.equal(unverified.unlistedSelectedLevel, 'high');
  assert.equal(unverified.showLevelsRow, true, 'must render Default pill so user is not trapped');
  assert.equal(unverified.defaultPillActive, false);

  // Invalid saved thoughtLevel (`valid: false`) on an existing model:
  const invalid = computeCardState(
    {
      effectiveDefault: {
        source: 'plugin_selection',
        model: 'p/m1',
        thoughtLevel: 'turbo',
        valid: false,
        warning: 'Unsupported thoughtLevel "turbo".',
      },
      pluginSelection: { model: { providerId: 'p', modelId: 'm1' }, thoughtLevel: 'turbo' },
    },
    { key: 'p/m1', reasoningLevels: ['low', 'high'] },
  );
  assert.equal(invalid.isEffective, false, 'an invalid selection must not show a green Active badge');
  assert.equal(invalid.isPluginSelected, true);
  assert.equal(invalid.isInvalidSelection, true);
  assert.equal(invalid.unlistedSelectedLevel, 'turbo');
  assert.equal(invalid.showLevelsRow, true);
  assert.equal(invalid.defaultPillActive, false);
});

test('hasPluginSelection and isNoOpSelection handle partial settings and level idempotency', () => {
  assert.equal(hasPluginSelection(null), false);
  assert.equal(hasPluginSelection({ pluginSelection: null }), false);
  assert.equal(hasPluginSelection({ pluginSelection: { model: { providerId: 'p' } } }), true);
  assert.equal(getPluginSelectedKey({ pluginSelection: { model: { providerId: 'p' } } }), null);

  const pluginData = {
    effectiveDefault: { source: 'plugin_selection', model: 'p/m1', thoughtLevel: 'high' },
    pluginSelection: { model: { providerId: 'p', modelId: 'm1' }, thoughtLevel: 'high' },
  };
  assert.equal(isNoOpSelection(pluginData, 'p/m1', undefined), true);
  assert.equal(isNoOpSelection(pluginData, 'p/m1', 'high'), true);
  assert.equal(isNoOpSelection(pluginData, 'p/m1', 'low'), false);
  assert.equal(isNoOpSelection(pluginData, 'p/m1', ''), false, 'resetting to Default is a real change');
  assert.equal(isNoOpSelection(pluginData, 'p/m2', 'high'), false);

  const zcodeDefaultData = {
    effectiveDefault: { source: 'zcode_default', model: 'p/m1', thoughtLevel: null },
    pluginSelection: null,
  };
  assert.equal(
    isNoOpSelection(zcodeDefaultData, 'p/m1', ''),
    false,
    'clicking Default on a ZCode-default card promotes it to an explicit plugin selection',
  );
});

// ---------------------------------------------------------------------------
// Concurrency, host push, and cancellation transitions
// ---------------------------------------------------------------------------

test('canStartRequest allows user writes to supersede slow reads while serializing writes', () => {
  assert.equal(isReadBusyKey('init'), true);
  assert.equal(isReadBusyKey('refresh'), true);
  assert.equal(isWriteBusyKey('clear'), true);
  assert.equal(isWriteBusyKey('select:p/m1'), true);

  assert.equal(canStartRequest({ busyKey: null }, 'refresh'), true);
  assert.equal(canStartRequest({ busyKey: 'refresh' }, 'refresh'), false);
  assert.equal(canStartRequest({ busyKey: 'init' }, 'select:p/m1'), true);
  assert.equal(canStartRequest({ busyKey: 'refresh' }, 'clear'), true);
  assert.equal(canStartRequest({ busyKey: 'select:p/m1' }, 'select:p/m2'), false);
  assert.equal(canStartRequest({ busyKey: 'clear' }, 'refresh'), false);
});

test('beginRequestState increments requestToken and shows loading only without a catalog', () => {
  const noData = { data: null, loading: false, busyKey: null, requestToken: 0, error: 'boom', connected: false };
  const started = beginRequestState(noData, 'refresh');
  assert.equal(started.busyKey, 'refresh');
  assert.equal(started.requestToken, 1);
  assert.equal(started.error, null);
  assert.equal(started.loading, true);
  assert.equal(noData.error, 'boom', 'input state is not mutated');

  const supersededByWrite = beginRequestState(
    { ...started, data: { models: [{ key: 'p/m1' }] } },
    'select:p/m1',
  );
  assert.equal(supersededByWrite.requestToken, 2, 'superseding a read invalidates its token');
  assert.equal(supersededByWrite.loading, false);
  assert.equal(supersededByWrite.busyKey, 'select:p/m1');
});

test('settleHostResultState supersedes in-flight reads while protecting in-flight writes', () => {
  const reading = {
    data: { models: [{ key: 'p/m1' }], pluginSelection: null },
    loading: false,
    busyKey: 'refresh',
    requestToken: 3,
    warning: null,
    error: null,
  };
  const pushedCatalog = {
    source: 'zcode-runtime',
    effectiveDefault: { source: 'plugin_selection', model: 'p/m1', thoughtLevel: 'high' },
    pluginSelection: { model: { providerId: 'p', modelId: 'm1' }, thoughtLevel: 'high' },
    models: [{ key: 'p/m1', reasoningLevels: ['low', 'high'] }],
  };

  const settled = settleHostResultState(reading, { structuredContent: pushedCatalog });
  assert.equal(settled.requestToken, 4, 'stale refresh token 3 can no longer overwrite host push');
  assert.equal(settled.busyKey, null);
  assert.equal(settled.data, pushedCatalog);

  const writing = { ...reading, busyKey: 'select:p/m1', requestToken: 5 };
  const duringWrite = settleHostResultState(writing, { structuredContent: pushedCatalog });
  assert.equal(duringWrite, writing, 'an unsolicited host push must not unlock an active write');
});

test('cancelState clears an in-flight init read so Retry is immediately enabled', () => {
  const initCancelled = cancelState({ data: null, loading: true, busyKey: 'init', requestToken: 1, error: null });
  assert.equal(initCancelled.loading, false);
  assert.equal(initCancelled.busyKey, null, 'Retry button must not stay disabled after cancellation');
  assert.equal(initCancelled.requestToken, 2);
  assert.match(initCancelled.error, /cancelled the model request/);

  const withError = cancelState({ data: null, loading: true, busyKey: null, error: 'connect failed' });
  assert.equal(withError.loading, false);
  assert.equal(withError.error, 'connect failed');

  const withData = cancelState({ data: { models: [] }, loading: true, busyKey: null, error: null });
  assert.equal(withData.loading, false);
  assert.equal(withData.error, null);

  assert.equal(shouldReconnectOnRetry({ connected: false }), true);
  assert.equal(shouldReconnectOnRetry({ connected: true }), false);
});

// ---------------------------------------------------------------------------
// Build helpers, CSS hygiene & bundled ui/models-app.html verification
// ---------------------------------------------------------------------------

test('ui/build.js helpers escape inline </script and </style sequences and parse NODE_PATH', () => {
  assert.equal(
    escapeInlineScript('const x = "</script><script>alert(1)</SCRIPT >";'),
    'const x = "<\\/script><script>alert(1)<\\/SCRIPT >";',
  );
  assert.equal(
    escapeInlineStyle('body::after { content: "</style><script>"; }'),
    'body::after { content: "<\\/style><script>"; }',
  );
  const assembled = assembleHtml('body { content: "</style>"; }', 'console.log("</script >");');
  const scriptStart = assembled.indexOf('<script>') + '<script>'.length;
  const scriptEnd = assembled.lastIndexOf('</script>');
  assert.equal(/<\/script/i.test(assembled.slice(scriptStart, scriptEnd)), false);

  assert.equal(nodePathsFromEnv(''), undefined);
  assert.deepEqual(
    nodePathsFromEnv(['  /a/node_modules ', '', '/b/node_modules  '].join(path.delimiter)),
    ['/a/node_modules', '/b/node_modules'],
  );
});

test('ui/src/models-app.css covers explicit dark theme, font-mono, focus-visible, reduced-motion, and zero dead selectors', () => {
  const css = fs.readFileSync(CSS_SOURCE_PATH, 'utf8');
  assert.match(css, /:root\[data-theme="dark"\]/);
  assert.match(css, /var\(--font-mono,/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /\.toast-slot\s*\{/);
  assert.doesNotMatch(css, /\.banner-info\b/);
  assert.doesNotMatch(css, /\.banner\s+code\b/);
  assert.doesNotMatch(css, /\.badge-warning\b/);
});

test('ui/models-app.html stays under 300 KB, omits Zod locale packs, and escapes inline script tags', () => {
  const html = fs.readFileSync(HTML_BUNDLE_PATH, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(bytes > 20 * 1024, `expected a real bundled app, got ${bytes} bytes`);
  assert.ok(bytes < 300 * 1024, `ui/models-app.html must stay < 300 KB, got ${bytes} bytes`);
  assert.equal(html.includes('\r\n'), false, 'ui/models-app.html must use LF line endings');

  const scriptOpen = html.indexOf('<script>');
  const scriptClose = html.lastIndexOf('</script>');
  assert.ok(scriptOpen > 0 && scriptClose > scriptOpen);
  const inlineJs = html.slice(scriptOpen + '<script>'.length, scriptClose);
  assert.equal(/<\/script/i.test(inlineJs), false, 'inline script body must not contain raw </script');

  // Verify the 62-language Zod locale bloat (~264 KB) is absent.
  for (const localeMarker of ['luottokortin', 'valyuta kodi', 'n\u1ECDmba kaadi gbese']) {
    assert.equal(
      inlineJs.includes(localeMarker),
      false,
      `unexpected Zod locale string "${localeMarker}" in bundle`,
    );
  }
});

test('ui/models-app.html boots in node:vm, sends ui/initialize, applies host theme, renders catalog, and calls zcode_models', async () => {
  const html = fs.readFileSync(HTML_BUNDLE_PATH, 'utf8');
  const scriptOpen = html.indexOf('<script>');
  const scriptClose = html.lastIndexOf('</script>');
  const inlineJs = html.slice(scriptOpen + '<script>'.length, scriptClose);

  function makeStyle() {
    const props = new Map();
    return {
      height: '',
      colorScheme: '',
      setProperty(k, v) {
        props.set(k, String(v));
      },
      removeProperty(k) {
        props.delete(k);
      },
      getPropertyValue(k) {
        return props.get(k) || '';
      },
      _props: props,
    };
  }

  function makeElement(tagName, id = '') {
    const attrs = new Map();
    const listeners = new Map();
    const classSet = new Set();
    return {
      tagName: tagName.toUpperCase(),
      id,
      className: '',
      textContent: '',
      innerHTML: '',
      disabled: false,
      value: '',
      dataset: {},
      style: makeStyle(),
      classList: {
        contains: (c) => classSet.has(c),
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(type, event) {
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
      appendChild() {},
      getBoundingClientRect: () => ({ width: 640, height: 320 }),
      scrollIntoView() {},
      focus() {},
      querySelectorAll: () => [],
      _attrs: attrs,
    };
  }

  const documentElement = makeElement('html');
  const head = makeElement('head');
  const body = makeElement('body');
  const appRoot = makeElement('div', 'app');
  const toastSlot = makeElement('div', 'toast-slot');
  const alertsSlot = makeElement('div', 'alerts-slot');
  const docListeners = new Map();
  const winListeners = new Map();
  const outboundMessages = [];
  const timers = new Set();

  const windowObj = {
    innerWidth: 640,
    innerHeight: 480,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    postMessage(msg) {
      outboundMessages.push(msg);
    },
  };
  windowObj.parent = windowObj;
  windowObj.self = windowObj;

  function deliverFromHost(data) {
    for (const fn of [...(winListeners.get('message') || [])]) {
      fn({ data, source: windowObj.parent });
    }
  }

  const documentObj = {
    documentElement,
    head,
    body,
    activeElement: body,
    getElementById(id) {
      if (id === 'app') return appRoot;
      if (id === 'toast-slot' && appRoot.innerHTML.includes('id="toast-slot"')) return toastSlot;
      if (id === 'alerts-slot' && appRoot.innerHTML.includes('id="alerts-slot"')) return alertsSlot;
      return null;
    },
    createElement: (tag) => makeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchClick(dataset) {
      const btn = {
        disabled: false,
        dataset,
        closest: (sel) => (sel === 'button[data-action]' ? btn : null),
      };
      for (const fn of [...(docListeners.get('click') || [])]) {
        fn({ target: btn });
      }
    },
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    parent: windowObj,
    document: documentObj,
    navigator: { userAgent: 'node-vm-test' },
    console: { log() {}, debug() {}, info() {}, warn() {}, error() {} },
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame() {},
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      timers.add(t);
      return t;
    },
    clearTimeout: (t) => {
      timers.delete(t);
      clearTimeout(t);
    },
    AbortController,
    AbortSignal,
    Event,
    CustomEvent,
    MessageEvent,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    structuredClone: globalThis.structuredClone,
  };
  sandbox.globalThis = sandbox;
  windowObj.document = documentObj;

  try {
    vm.runInNewContext(inlineJs, sandbox, { filename: 'models-app.bundle.js' });

    // 1. Initial synchronous render shows loading shell + ZCode Models title.
    assert.match(appRoot.innerHTML, /ZCode Models/);
    assert.match(appRoot.innerHTML, /Loading configured models/);

    // Allow async app.connect() microtasks to flush `ui/initialize`.
    await new Promise((r) => setImmediate(r));
    const initReq = outboundMessages.find((m) => m && m.method === 'ui/initialize');
    assert.ok(initReq, 'bundled app must send ui/initialize on startup');
    assert.equal(initReq.params?.appInfo?.name, 'ZCode Models');
    assert.equal(initReq.params?.appInfo?.version, '1.0.0');

    // 2. Host replies to ui/initialize with dark theme + host style variables.
    deliverFromHost({
      jsonrpc: '2.0',
      id: initReq.id,
      result: {
        protocolVersion: initReq.params.protocolVersion,
        hostInfo: { name: 'Antigravity', version: '2.0.0' },
        hostCapabilities: { serverTools: {} },
        hostContext: {
          theme: 'dark',
          displayMode: 'inline',
          styles: {
            variables: {
              '--color-background-primary': '#101216',
              '--color-border-danger': '#ff5555',
            },
          },
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.ok(
      outboundMessages.some((m) => m && m.method === 'ui/notifications/initialized'),
      'bundled app must send ui/notifications/initialized after handshake',
    );
    assert.equal(documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(documentElement.style.getPropertyValue('--color-background-primary'), '#101216');

    // 3. Host delivers initial tool result -> catalog renders cleanly.
    deliverFromHost({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        content: [{ type: 'text', text: 'Effective default: zai/glm-4.6' }],
        structuredContent: {
          action: 'list',
          source: 'zcode-runtime',
          effectiveDefault: { source: 'zcode_default', model: 'zai/glm-4.6', thoughtLevel: null },
          pluginSelection: null,
          zcodeCurrent: { ref: { providerId: 'zai', modelId: 'glm-4.6' } },
          zcodeLastUsed: null,
          models: [
            {
              key: 'zai/glm-4.6',
              providerId: 'zai',
              providerName: 'Z.AI',
              modelId: 'glm-4.6',
              label: 'GLM-4.6',
              contextWindow: 200000,
              reasoningLevels: ['low', 'high'],
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    assert.match(appRoot.innerHTML, /Effective Coding Model/);
    assert.match(appRoot.innerHTML, /GLM-4\.6/);
    assert.match(appRoot.innerHTML, /200K ctx/);

    // 4. Host theme switch removes omitted custom property `--color-border-danger`.
    deliverFromHost({
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: {
        theme: 'light',
        styles: {
          variables: {
            '--color-background-primary': '#ffffff',
          },
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(documentElement.getAttribute('data-theme'), 'light');
    assert.equal(documentElement.style.getPropertyValue('--color-background-primary'), '#ffffff');
    assert.equal(documentElement.style.getPropertyValue('--color-border-danger'), '');

    // 5. Clicking a reasoning pill calls tools/call (`zcode_models` select) and updates the UI.
    documentObj.dispatchClick({ action: 'select-level', model: 'zai/glm-4.6', level: 'high' });
    await new Promise((r) => setImmediate(r));

    const toolCallReq = outboundMessages.find((m) => m && m.method === 'tools/call');
    assert.ok(toolCallReq, 'clicking a reasoning pill must invoke tools/call');
    assert.equal(toolCallReq.params?.name, 'zcode_models');
    assert.deepEqual(
      { ...toolCallReq.params?.arguments },
      {
        action: 'select',
        model: 'zai/glm-4.6',
        thoughtLevel: 'high',
      },
    );

    deliverFromHost({
      jsonrpc: '2.0',
      id: toolCallReq.id,
      result: {
        content: [{ type: 'text', text: 'Selected zai/glm-4.6 (thoughtLevel: high).' }],
        structuredContent: {
          action: 'select',
          source: 'zcode-runtime',
          effectiveDefault: {
            source: 'plugin_selection',
            model: 'zai/glm-4.6',
            thoughtLevel: 'high',
            valid: true,
          },
          pluginSelection: {
            model: { providerId: 'zai', modelId: 'glm-4.6' },
            thoughtLevel: 'high',
          },
          zcodeCurrent: { ref: { providerId: 'zai', modelId: 'glm-4.6' } },
          zcodeLastUsed: null,
          models: [
            {
              key: 'zai/glm-4.6',
              providerId: 'zai',
              providerName: 'Z.AI',
              modelId: 'glm-4.6',
              label: 'GLM-4.6',
              contextWindow: 200000,
              reasoningLevels: ['low', 'high'],
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.match(appRoot.innerHTML, /PLUGIN DEFAULT/);
    assert.match(appRoot.innerHTML, /Use ZCode Default/);
    assert.match(toastSlot.innerHTML, /Selected zai\/glm-4\.6 \(high\)/);
  } finally {
    for (const t of timers) clearTimeout(t);
  }
});
