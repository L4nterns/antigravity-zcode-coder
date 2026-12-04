import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import modelsView from './models-view.js';

const {
  escapeHtml,
  formatContext,
  parsePayload,
  catalogSourceLabel,
  hasPluginSelection,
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
} = modelsView;

const INIT_NO_INPUT_FALLBACK_MS = 400;
const INIT_INPUT_ONLY_FALLBACK_MS = 4000;

const app = new App({ name: 'ZCode Models', version: '1.0.0' }, {});

const state = {
  data: null,
  loading: true,
  busyKey: null,
  requestToken: 0,
  query: '',
  toast: null,
  warning: null,
  error: null,
  connected: false,
};

let toastTimer = null;
let receivedToolInput = false;
let receivedTerminalHostEvent = false;
let initFallbackTimer = null;
let initRunning = false;
let isComposingSearch = false;
let appliedHostVarKeys = [];

function clearInitFallback() {
  if (initFallbackTimer) {
    clearTimeout(initFallbackTimer);
    initFallbackTimer = null;
  }
}

function scheduleInitFallback(delayMs) {
  clearInitFallback();
  initFallbackTimer = setTimeout(() => {
    initFallbackTimer = null;
    if (!receivedTerminalHostEvent && !state.data) {
      callModelsTool({ action: 'list' }, 'init');
    }
  }, delayMs);
}

function syncHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables && typeof ctx.styles.variables === 'object') {
    const diff = diffHostStyleVariables(appliedHostVarKeys, ctx.styles.variables);
    const rootStyle = document.documentElement?.style;
    if (rootStyle && typeof rootStyle.removeProperty === 'function') {
      for (const removedKey of diff.toRemove) {
        rootStyle.removeProperty(removedKey);
      }
    }
    appliedHostVarKeys = diff.nextKeys;
    applyHostStyleVariables(diff.toSet);
  }
  if (typeof ctx.styles?.css?.fonts === 'string' && ctx.styles.css.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

function toastHtml() {
  if (!state.toast) return '';
  const kind = state.toast.kind === 'warning' || state.toast.kind === 'danger' ? state.toast.kind : 'success';
  return `<div class="banner banner-${kind}">${escapeHtml(state.toast.text)}</div>`;
}

/** Update only the fixed toast slot so transient confirmation never replaces #app or steals focus. */
function renderToast() {
  const slot = document.getElementById('toast-slot');
  if (!slot) return;
  slot.innerHTML = toastHtml();
}

function showToast(text, kind = 'success') {
  state.toast = { text, kind };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    state.toast = null;
    renderToast();
  }, 3200);
  renderToast();
}

function scrollAlertIntoViewIfNeeded(hadError, hadWarning) {
  const errorAdded = Boolean(state.error) && state.error !== hadError;
  const warningAdded = Boolean(state.warning) && state.warning !== hadWarning;
  if (!errorAdded && !warningAdded) return;
  const slot = document.getElementById('alerts-slot');
  slot?.scrollIntoView?.({ block: 'nearest' });
}

function captureFocusDescriptor() {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  if (el.id === 'search-input') {
    return {
      kind: 'search',
      start: typeof el.selectionStart === 'number' ? el.selectionStart : null,
      end: typeof el.selectionEnd === 'number' ? el.selectionEnd : null,
    };
  }
  const action = el.dataset?.action;
  if (action) {
    return {
      kind: 'action',
      action,
      model: el.dataset.model || '',
      level: el.dataset.level ?? '',
    };
  }
  return null;
}

function findEnabledButton(root, predicate) {
  if (typeof root?.querySelectorAll !== 'function') return null;
  const buttons = root.querySelectorAll('button[data-action]');
  for (const btn of buttons) {
    if (!btn.disabled && predicate(btn)) return btn;
  }
  return null;
}

function restoreFocusDescriptor(root, desc) {
  if (!desc || !root) return;
  if (desc.kind === 'search') {
    const input = document.getElementById('search-input');
    if (!input) return;
    input.focus?.({ preventScroll: true });
    if (desc.start !== null && desc.end !== null) {
      try {
        input.setSelectionRange?.(desc.start, desc.end);
      } catch {
        // ignore unsupported input types
      }
    }
    return;
  }

  if (desc.kind === 'action') {
    let target = findEnabledButton(
      root,
      (btn) =>
        btn.dataset.action === desc.action &&
        (btn.dataset.model || '') === desc.model &&
        (btn.dataset.level ?? '') === desc.level,
    );
    if (!target && desc.action === 'select-model' && desc.model) {
      target = findEnabledButton(
        root,
        (btn) => btn.dataset.action === 'select-level' && (btn.dataset.model || '') === desc.model,
      );
    }
    if (!target) {
      target = findEnabledButton(root, (btn) => btn.dataset.action === 'refresh');
    }
    target?.focus?.({ preventScroll: true });
  }
}

function buildView(data, query) {
  const models = Array.isArray(data?.models) ? data.models : [];
  const { models: filtered, query: effectiveQuery } = filterModels(models, query);
  return { models, filtered, query: effectiveQuery };
}

function buildHeaderHtml(data) {
  const busyAll = Boolean(state.busyKey);
  const busyWrite = isWriteBusyKey(state.busyKey);
  const pluginSelectionPresent = hasPluginSelection(data);
  return `
    <div class="title-wrap">
      <span class="logo-dot"></span>
      <h1 class="title">ZCode Models</h1>
      ${data?.source ? `<span class="badge badge-neutral">${escapeHtml(catalogSourceLabel(data.source))}</span>` : ''}
    </div>
    <div class="header-actions">
      ${
        pluginSelectionPresent
          ? `<button type="button" class="btn btn-ghost btn-sm" data-action="clear" ${busyWrite ? 'disabled' : ''}>${
              state.busyKey === 'clear' ? 'Clearing…' : 'Use ZCode Default'
            }</button>`
          : ''
      }
      <button type="button" class="btn btn-secondary btn-sm" data-action="refresh" ${busyAll ? 'disabled' : ''}>
        ${isReadBusyKey(state.busyKey) ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  `;
}

function buildHeroInnerHtml(data) {
  const hero = buildHeroSummary(data);
  return {
    effectiveInvalid: hero.effectiveInvalid,
    html: `
      <div class="hero-row">
        <span class="hero-label">Effective Coding Model</span>
        <span class="badge badge-${hero.sourceBadge.tone}">${escapeHtml(hero.sourceBadge.text)}</span>
      </div>
      <div class="hero-model">${escapeHtml(hero.effectiveDisplay)}</div>
      <div class="hero-meta">
        ${
          hero.effectiveLevel
            ? `<span>Reasoning: <strong>${escapeHtml(hero.effectiveLevel)}</strong></span>`
            : '<span>Reasoning: <strong>Model default</strong></span>'
        }
        <span class="sep">·</span>
        <span>${hero.modelCount} model${hero.modelCount === 1 ? '' : 's'} available</span>
      </div>
      ${
        hero.effectiveInvalid
          ? `<div class="banner banner-danger" role="alert">${escapeHtml(hero.invalidWarning)}</div>`
          : ''
      }
    `,
  };
}

function buildAlertsHtml() {
  return `
    ${state.error ? `<div class="banner banner-danger" role="alert">${escapeHtml(state.error)}</div>` : ''}
    ${
      state.warning
        ? `<div class="banner banner-warning" role="status" aria-live="polite">${escapeHtml(state.warning)}</div>`
        : ''
    }
  `;
}

function buildGroupsHtml(data, view, writeBusy) {
  const { models, filtered } = view;

  if (filtered.length === 0) {
    return `
      <div class="empty-card">
        <p class="empty-title">${models.length === 0 ? 'No models found in ZCode' : 'No matching models'}</p>
        <p class="muted">${
          models.length === 0
            ? 'Configure a provider or sign in inside ZCode Desktop, then click Refresh.'
            : 'Try clearing the search filter.'
        }</p>
      </div>
    `;
  }

  const groups = groupModelsByProvider(filtered);
  return groups
    .map(({ providerName, models: items }) => {
      const cards = items
        .map((m) => {
          const card = computeCardState(data, m);
          const modelKey = card.key || m.key || '';
          const label = m.label || m.modelId || modelKey;
          const isSaving = state.busyKey === `select:${modelKey}`;
          const ctxText = formatContext(m.contextWindow);
          const levels = Array.isArray(m.reasoningLevels) ? m.reasoningLevels : [];

          const defaultTitle = m.defaultReasoningLevel
            ? `Select ${label} with default reasoning (${m.defaultReasoningLevel})`
            : `Select ${label} with default reasoning`;

          const unlistedPill = card.unlistedSelectedLevel
            ? `<button
                type="button"
                class="pill ${card.isInvalidSelection ? 'pill-danger' : 'pill-warning'}"
                disabled
                title="${escapeHtml(
                  card.isInvalidSelection
                    ? `Saved reasoning level "${card.unlistedSelectedLevel}" is unsupported; click Default to reset`
                    : `Saved reasoning level "${card.unlistedSelectedLevel}" is unverified; click Default to reset`,
                )}"
              >${escapeHtml(card.unlistedSelectedLevel)} (${card.isInvalidSelection ? 'invalid' : 'unverified'})</button>`
            : '';

          const levelPills = card.showLevelsRow
            ? `
              <div class="levels-row" role="group" aria-label="Reasoning level for ${escapeHtml(label)}">
                <span class="levels-label">Reasoning</span>
                <button
                  type="button"
                  class="pill ${card.defaultPillActive ? 'pill-active' : ''}"
                  data-action="select-level"
                  data-model="${escapeHtml(modelKey)}"
                  data-level=""
                  title="${escapeHtml(defaultTitle)}"
                  aria-pressed="${card.defaultPillActive ? 'true' : 'false'}"
                  ${writeBusy ? 'disabled' : ''}
                >Default</button>
                ${levels
                  .map((lvl) => {
                    const active =
                      card.activeLevelForCard === lvl && (card.isPluginSelected || card.isEffective);
                    return `<button
                      type="button"
                      class="pill ${active ? 'pill-active' : ''}"
                      data-action="select-level"
                      data-model="${escapeHtml(modelKey)}"
                      data-level="${escapeHtml(lvl)}"
                      title="${escapeHtml(`Select ${label} with ${lvl} reasoning`)}"
                      aria-pressed="${active ? 'true' : 'false'}"
                      ${writeBusy ? 'disabled' : ''}
                    >${escapeHtml(lvl)}</button>`;
                  })
                  .join('')}
                ${unlistedPill}
              </div>
            `
            : '';

          const cardClass = card.isInvalidSelection
            ? 'card-invalid'
            : card.isEffective
              ? 'card-active'
              : '';
          const buttonAriaLabel = isSaving
            ? `Saving ${label}`
            : card.isPluginSelected
              ? `${label} selected`
              : `Use ${label}`;

          return `
            <div class="model-card ${cardClass}">
              <div class="card-top">
                <div class="card-info">
                  <div class="card-name-row">
                    <span class="card-name">${escapeHtml(label)}</span>
                    ${card.isEffective ? '<span class="badge badge-success">Active</span>' : ''}
                    ${card.isInvalidSelection ? '<span class="badge badge-danger">Invalid</span>' : ''}
                    ${ctxText ? `<span class="badge badge-neutral">${escapeHtml(ctxText)}</span>` : ''}
                  </div>
                  <div class="card-key">${escapeHtml(modelKey)}</div>
                </div>
                <button
                  type="button"
                  class="btn ${card.isPluginSelected ? 'btn-secondary' : 'btn-primary'} btn-sm"
                  data-action="select-model"
                  data-model="${escapeHtml(modelKey)}"
                  aria-label="${escapeHtml(buttonAriaLabel)}"
                  ${writeBusy || card.selectedDisabled ? 'disabled' : ''}
                >${isSaving ? 'Saving…' : card.isPluginSelected ? 'Selected' : 'Use Model'}</button>
              </div>
              ${levelPills}
            </div>
          `;
        })
        .join('');

      return `
        <section class="group">
          <div class="group-header">
            <span class="group-title">${escapeHtml(providerName)}</span>
            <span class="group-count">${items.length}</span>
          </div>
          <div class="card-list">${cards}</div>
        </section>
      `;
    })
    .join('');
}

function bindSearchListeners(searchInput) {
  if (!searchInput) return;
  searchInput.addEventListener('input', onSearchInput);
  searchInput.addEventListener('compositionstart', () => {
    isComposingSearch = true;
  });
  searchInput.addEventListener('compositionend', (event) => {
    isComposingSearch = false;
    onSearchInput(event);
  });
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const data = state.data;
  const busyAll = Boolean(state.busyKey);
  const writeBusy = isWriteBusyKey(state.busyKey);

  if (!data) {
    isComposingSearch = false;
    if (state.loading) {
      root.innerHTML = `
        <div class="shell" aria-busy="true">
          <header class="header">
            <div class="title-wrap">
              <span class="logo-dot"></span>
              <h1 class="title">ZCode Models</h1>
            </div>
          </header>
          <div class="empty-card" role="status" aria-live="polite">
            <div class="spinner"></div>
            <p class="muted">Loading configured models from ZCode…</p>
          </div>
        </div>
      `;
      return;
    }

    const message =
      state.error || 'The host cancelled the model request before a catalog arrived.';
    root.innerHTML = `
      <div class="shell">
        <header class="header">
          <div class="title-wrap">
            <span class="logo-dot"></span>
            <h1 class="title">ZCode Models</h1>
          </div>
        </header>
        <div class="empty-card" role="alert">
          <p class="empty-title">Could not load ZCode models</p>
          <p class="muted">${escapeHtml(message)}</p>
          <button type="button" class="btn btn-primary btn-sm" data-action="refresh" ${busyAll ? 'disabled' : ''}>
            ${isReadBusyKey(state.busyKey) ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      </div>
    `;
    return;
  }

  const view = buildView(data, state.query);
  if (state.query !== view.query) state.query = view.query;
  const hero = buildHeroInnerHtml(data);
  const showSearch = view.models.length > 4;

  // Keep an active search input mounted in place when possible so host pushes or
  // background refreshes never break IME composition, caret position, or scroll offset.
  const existingSearch = document.getElementById('search-input');
  const headerSlot = document.getElementById('header-slot');
  const heroSlot = document.getElementById('hero-slot');
  const alertsSlot = document.getElementById('alerts-slot');
  const groupsSlot = document.getElementById('groups-container');

  if (
    showSearch &&
    existingSearch &&
    (document.activeElement === existingSearch || isComposingSearch) &&
    headerSlot &&
    heroSlot &&
    alertsSlot &&
    groupsSlot
  ) {
    headerSlot.innerHTML = buildHeaderHtml(data);
    heroSlot.className = `hero ${hero.effectiveInvalid ? 'hero-danger' : ''}`;
    heroSlot.innerHTML = hero.html;
    alertsSlot.innerHTML = buildAlertsHtml();
    groupsSlot.innerHTML = buildGroupsHtml(data, view, writeBusy);
    renderToast();
    return;
  }

  const focusDesc = captureFocusDescriptor();
  isComposingSearch = false;

  root.innerHTML = `
    <div class="shell" aria-busy="${busyAll ? 'true' : 'false'}">
      <header class="header" id="header-slot">${buildHeaderHtml(data)}</header>

      <section class="hero ${hero.effectiveInvalid ? 'hero-danger' : ''}" id="hero-slot">
        ${hero.html}
      </section>

      <div class="alerts-stack" id="alerts-slot">${buildAlertsHtml()}</div>

      ${
        showSearch
          ? `<div class="search-wrap">
              <input
                id="search-input"
                type="search"
                class="search-input"
                aria-label="Filter models or providers"
                placeholder="Filter models or providers…"
                value="${escapeHtml(state.query)}"
              />
            </div>`
          : ''
      }

      <main class="groups" id="groups-container">${buildGroupsHtml(data, view, writeBusy)}</main>
      <div id="toast-slot" class="toast-slot" role="status" aria-live="polite">${toastHtml()}</div>
    </div>
  `;

  bindSearchListeners(document.getElementById('search-input'));
  restoreFocusDescriptor(root, focusDesc);
}

/**
 * Typing updates only `#groups-container` so focus, caret, scroll, and CJK IME composition
 * remain untouched.
 */
function onSearchInput(event) {
  state.query = event.target.value;
  if (isComposingSearch || !state.data) return;
  const view = buildView(state.data, state.query);
  state.query = view.query;
  const container = document.getElementById('groups-container');
  if (!container) {
    render();
    return;
  }
  container.innerHTML = buildGroupsHtml(state.data, view, isWriteBusyKey(state.busyKey));
}

function applyPayload(result) {
  const prevError = state.error;
  const prevWarning = state.warning;
  state.loading = false;
  const payload = parsePayload(result);
  const merged = mergePayload(state.data, payload);
  state.data = merged.data;
  state.error = merged.error;
  if (result?.isError && !state.error) state.error = 'Failed to update ZCode models.';
  state.warning = resolveWarning(state.warning, payload, merged.warning, merged.data);
  render();
  scrollAlertIntoViewIfNeeded(prevError, prevWarning);
  return Boolean(state.warning);
}

async function callModelsTool(args, busyKey, successMsg) {
  if (!canStartRequest(state, busyKey)) return;
  Object.assign(state, beginRequestState(state, busyKey));
  const token = state.requestToken;
  render();
  try {
    const result = await app.callServerTool({
      name: 'zcode_models',
      arguments: args,
    });
    if (token !== state.requestToken) return;
    state.busyKey = null;
    const hadWarning = applyPayload(result);
    if (!result?.isError && successMsg && !hadWarning) showToast(successMsg, 'success');
  } catch (err) {
    if (token === state.requestToken) {
      const prevError = state.error;
      state.busyKey = null;
      state.error = err?.message || String(err);
      state.loading = false;
      render();
      scrollAlertIntoViewIfNeeded(prevError, state.warning);
    }
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target?.closest?.('button[data-action]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;

  if (action === 'refresh') {
    if (shouldReconnectOnRetry(state)) {
      init();
      return;
    }
    callModelsTool({ action: 'list' }, 'refresh', 'Refreshed ZCode model catalog');
    return;
  }

  if (action === 'clear') {
    callModelsTool({ action: 'clear' }, 'clear', 'Reverted to ZCode default model');
    return;
  }

  if (action === 'select-model') {
    const model = btn.dataset.model;
    if (!model || isNoOpSelection(state.data, model, undefined)) return;
    callModelsTool(
      { action: 'select', model },
      `select:${model}`,
      `Switched plugin default to ${model}`,
    );
    return;
  }

  if (action === 'select-level') {
    const model = btn.dataset.model;
    const level = btn.dataset.level || '';
    if (!model || isNoOpSelection(state.data, model, level)) return;
    const args = level ? { action: 'select', model, thoughtLevel: level } : { action: 'select', model };
    callModelsTool(
      args,
      `select:${model}`,
      level ? `Selected ${model} (${level})` : `Selected ${model} (default reasoning)`,
    );
  }
});

// Register all handlers BEFORE connect() so no initial notification is missed.
app.ontoolinput = () => {
  receivedToolInput = true;
  if (!receivedTerminalHostEvent && !state.data) {
    state.loading = true;
    render();
    // If `CallToolResult` exceeds Antigravity's 1 MiB trajectory cap, only `ontoolinput`
    // arrives; recover automatically via a direct `list` call after a bounded wait.
    if (state.connected) {
      scheduleInitFallback(INIT_INPUT_ONLY_FALLBACK_MS);
    }
  }
};

app.ontoolresult = (result) => {
  receivedTerminalHostEvent = true;
  clearInitFallback();
  const prevError = state.error;
  const prevWarning = state.warning;
  Object.assign(state, settleHostResultState(state, result));
  render();
  scrollAlertIntoViewIfNeeded(prevError, prevWarning);
};

app.ontoolcancelled = () => {
  receivedTerminalHostEvent = true;
  clearInitFallback();
  Object.assign(state, cancelState(state));
  render();
};

app.onhostcontextchanged = (ctx) => {
  syncHostContext(ctx);
};

async function init() {
  if (initRunning) return;
  initRunning = true;
  state.loading = true;
  state.error = null;
  render();
  try {
    await app.connect();
    state.connected = true;
    syncHostContext(app.getHostContext());

    if (!receivedTerminalHostEvent && !state.data) {
      scheduleInitFallback(
        receivedToolInput ? INIT_INPUT_ONLY_FALLBACK_MS : INIT_NO_INPUT_FALLBACK_MS,
      );
    }
  } catch (err) {
    state.connected = false;
    state.loading = false;
    state.error = err?.message || String(err);
    render();
  } finally {
    initRunning = false;
  }
}

init();
