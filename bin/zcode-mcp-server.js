#!/usr/bin/env node
/**
 * zcode-mcp-server.js - Zero-dependency MCP stdio server (pure NDJSON) for ZCode.
 *
 * Exposes 8 tools:
 *  - zcode_health, zcode_models, zcode_code, zcode_wait,
 *  - zcode_stop, zcode_sessions, zcode_read, zcode_fork
 *
 * Design:
 *  - One JSON-RPC 2.0 message per line on stdio (readline, no Content-Length framing).
 *  - Strict JSON-RPC 2.0 envelope validation and MCP protocol version negotiation.
 *  - Every tool result is normalized, surrogate-safe, and capped at MAX_OUTPUT_CHARS.
 *  - notifications/cancelled aborts the matching in-flight request via AbortSignal.
 *  - Graceful shutdown: stop reading, let in-flight handlers flush within the grace window,
 *    reclaim the controller and signal/stream listeners, then close output cleanly.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {
  ZCodeController,
  buildModelsCatalogView,
  normalizeResponseText,
  redactSensitive,
  truncateHeadTail,
  clampInt,
  slicePrefix,
  sanitizeWellFormed,
} = require('./zcode-bridge.js');

const SERVER_INFO = {
  name: 'zcode-coder',
  version: '1.0.0',
};

const MODELS_APP_URI = 'ui://zcode-coder/models.html';
const MODELS_APP_MIME = 'text/html;profile=mcp-app';
const DEFAULT_MODELS_APP_HTML_PATH = path.resolve(__dirname, '..', 'ui', 'models-app.html');

const RESOURCES = [
  {
    uri: MODELS_APP_URI,
    name: 'ZCode Models',
    description: 'Interactive model switcher for ZCode',
    mimeType: MODELS_APP_MIME,
  },
];

function readModelsAppHtml(htmlPath = DEFAULT_MODELS_APP_HTML_PATH) {
  try {
    return fs.readFileSync(htmlPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`MCP App bundle missing at ${htmlPath}`);
    }
    throw err;
  }
}

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_PROTOCOL_VERSION = '2025-11-25';

const MAX_OUTPUT_CHARS = 16000;
const MIN_WAIT_SECONDS = 5;
const MAX_WAIT_SECONDS = 150;
const DEFAULT_WAIT_SECONDS = 120;
const ALLOWED_MODES = new Set(['guarded', 'plan', 'yolo']);
const SHUTDOWN_GRACE_MS = 2000;
const SHUTDOWN_FLUSH_MS = 500;

const DEBUG = process.env.ZCODE_MCP_DEBUG === '1' || process.env.ZCODE_MCP_DEBUG === 'true';

function logDebug(...args) {
  if (!DEBUG) return;
  const text = args
    .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a)))
    .join(' ');
  process.stderr.write(`[zcode-mcp] ${text}\n`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidRequestId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function negotiateProtocolVersion(clientVersion) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion) ? clientVersion : FALLBACK_PROTOCOL_VERSION;
}

/**
 * Parse `--data-dir=<path>` and `--data-dir <path>` from argv.
 * Empty values and flag-like tokens are skipped; when repeated, the last usable value wins.
 * Unexpanded `${...}` placeholders are normalized in `zcode-bridge.js` (`resolvePluginDataDir`).
 */
function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let dataDir = null;
  for (let i = 0; i < args.length; i++) {
    const token = typeof args[i] === 'string' ? args[i].trim() : '';
    if (!token) continue;

    let value = null;
    if (token === '--data-dir') {
      const next = typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
      if (next && !next.startsWith('--')) {
        value = next;
        i++;
      }
    } else if (token.startsWith('--data-dir=')) {
      value = token.slice('--data-dir='.length).trim();
    }

    if (value) dataDir = value;
  }
  return { dataDir };
}

/**
 * Validate a required sessionId tool argument (non-empty string after trimming).
 */
function requireSessionId(args) {
  const raw = args?.sessionId;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('sessionId is required and must be a non-empty string');
  }
  return raw.trim();
}

/**
 * Validate an optional string tool argument. `undefined` and `null` mean "omitted";
 * any non-string value or whitespace-only string throws explicitly instead of silently dropping.
 */
function optionalString(args, field) {
  const raw = args?.[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${field} must be a string when provided`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${field} must be a non-empty string when provided`);
  }
  return trimmed;
}

function cleanSingleLineRedacted(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : String(value);
  return redactSensitive(text).replace(/\s+/g, ' ').trim();
}

/**
 * Normalize any value to well-formed UTF-16 text, then enforce a strict character budget
 * without splitting surrogate pairs across the cut boundary.
 */
function capText(text, maxChars = MAX_OUTPUT_CHARS) {
  const raw = typeof text === 'string' ? text : normalizeResponseText(text);
  const normalized = sanitizeWellFormed(raw);
  const parsedLimit = Number(maxChars);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.trunc(parsedLimit) : MAX_OUTPUT_CHARS;

  if (!normalized) return '(empty response)';
  if (normalized.length <= limit) return normalized;

  let keep = limit;
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    const prefix = slicePrefix(normalized, keep);
    const omitted = normalized.length - prefix.length;
    suffix = `\n\n[Truncated ${omitted} chars to protect planner context; inspect workspace files or git diff directly for full details.]`;
    if (suffix.length >= limit) return slicePrefix(normalized, limit);
    const nextKeep = Math.max(0, limit - suffix.length);
    if (nextKeep === keep) {
      const capped = prefix + suffix;
      return capped.length <= limit ? capped : slicePrefix(normalized, limit);
    }
    keep = nextKeep;
  }

  const prefix = slicePrefix(normalized, keep);
  const omitted = normalized.length - prefix.length;
  suffix = `\n\n[Truncated ${omitted} chars to protect planner context; inspect workspace files or git diff directly for full details.]`;
  const capped = prefix + suffix;
  return capped.length <= limit ? capped : slicePrefix(normalized, limit);
}

/**
 * Head+tail truncation: preserve both the opening metadata and the trailing conclusion/messages.
 */
function capHeadTail(text, maxChars = MAX_OUTPUT_CHARS, headChars = 2000) {
  const raw = typeof text === 'string' ? text : normalizeResponseText(text);
  const normalized = sanitizeWellFormed(raw);
  if (!normalized) return '(empty response)';
  return truncateHeadTail(
    normalized,
    maxChars,
    headChars,
    (omitted) => `\n\n[... truncated ${omitted} chars ...]\n\n`,
  );
}

function formatCompactNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  const abs = Math.abs(n);
  const trim = (s) => s.replace(/\.0([A-Za-z])$/, '$1');
  if (abs >= 1e9) return trim(`${(n / 1e9).toFixed(1)}B`);
  if (abs >= 1e6) return trim(`${(n / 1e6).toFixed(1)}M`);
  if (abs >= 1e3) return trim(`${(n / 1e3).toFixed(1)}k`);
  return String(n);
}

function pickUsageNumber(usage, keys) {
  for (const key of keys) {
    if (usage[key] === undefined || usage[key] === null) continue;
    const n = Number(usage[key]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** Render a provider usage object as one compact line; unknown shapes fall back to JSON. */
function formatUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    try {
      return JSON.stringify(usage);
    } catch {
      return String(usage);
    }
  }

  const input = pickUsageNumber(usage, ['inputTokens', 'promptTokens', 'input_tokens']);
  const output = pickUsageNumber(usage, ['outputTokens', 'completionTokens', 'output_tokens']);
  const cached = pickUsageNumber(usage, [
    'cachedInputTokens',
    'cacheReadInputTokens',
    'cacheReadTokens',
    'cached_tokens',
  ]);
  const reasoning = pickUsageNumber(usage, ['reasoningTokens', 'reasoning_tokens']);
  const requests = pickUsageNumber(usage, [
    'modelRequestCount',
    'requests',
    'requestCount',
    'request_count',
    'numRequests',
  ]);
  const total = pickUsageNumber(usage, ['totalTokens', 'total_tokens']);

  const parts = [];
  const hasInput = input !== null && input > 0;
  const hasOutput = output !== null && output > 0;
  if (hasInput) {
    const cachePart = cached !== null && cached > 0 ? ` (cached ${formatCompactNumber(cached)})` : '';
    parts.push(`in=${formatCompactNumber(input)}${cachePart}`);
  }
  if (hasOutput) parts.push(`out=${formatCompactNumber(output)}`);
  if (reasoning !== null && reasoning > 0) parts.push(`reasoning=${formatCompactNumber(reasoning)}`);
  if (requests !== null && requests > 0) parts.push(`reqs=${formatCompactNumber(requests)}`);
  if (total !== null && total > 0 && !hasInput && !hasOutput) parts.push(`total=${formatCompactNumber(total)}`);

  if (!parts.length) {
    try {
      return JSON.stringify(usage);
    } catch {
      return String(usage);
    }
  }
  return parts.join(' ');
}

function toolLine(t) {
  const cleanDetail = t.detail ? cleanSingleLineRedacted(t.detail) : '';
  const detail = cleanDetail ? `: ${cleanDetail}` : '';
  const state = t.status ? ` [${t.status}]` : '';
  return `- ${t.tool || 'tool'}${detail}${state}`;
}

/**
 * Render a turn/stop result for the planner. A still-running turn is flagged at the
 * very top so the planner continues with zcode_wait instead of resending the prompt.
 * Budgets header + response within MAX_OUTPUT_CHARS using head+tail truncation so
 * diagnostics (Status/Error) and the final conclusion both survive.
 */
function formatTurnResult(res) {
  const r = res && typeof res === 'object' ? res : {};
  const status = typeof r.status === 'string' ? r.status : 'unknown';
  const durationMs = Number.isFinite(Number(r.durationMs)) ? Number(r.durationMs) : 0;
  const lines = [];

  if (status === 'running') {
    lines.push(
      'Turn is still running; call zcode_wait({ sessionId }) to continue waiting or zcode_stop({ sessionId }) to cancel.',
    );
    lines.push('');
  }

  lines.push(`Status: ${status} (duration: ${(durationMs / 1000).toFixed(1)}s)`);
  if (r.sessionId) lines.push(`SessionId: ${r.sessionId}`);
  if (r.mode) lines.push(`Mode: ${r.mode}`);
  if (r.model) lines.push(`Model: ${r.model}`);
  if (r.usage !== undefined && r.usage !== null) lines.push(`Usage: ${formatUsage(r.usage)}`);
  if (typeof r.note === 'string' && r.note.trim()) lines.push(`Note: ${cleanSingleLineRedacted(r.note)}`);

  const toolsUsed = Array.isArray(r.toolsUsed) ? r.toolsUsed : [];
  if (toolsUsed.length) {
    const reportedTotal = Number.isFinite(Number(r.toolsUsedTotal)) ? Number(r.toolsUsedTotal) : toolsUsed.length;
    lines.push('');
    if (status === 'running' && reportedTotal > toolsUsed.length) {
      lines.push(`Tools used (${reportedTotal}, showing latest ${toolsUsed.length}):`);
    } else {
      lines.push(`Tools used (${reportedTotal}):`);
    }
    if (status !== 'running' && (reportedTotal > 30 || toolsUsed.length > 30)) {
      const head = toolsUsed.slice(0, 5);
      const tail = toolsUsed.slice(5).slice(-25);
      const omitted = Math.max(0, reportedTotal - (head.length + tail.length));
      for (const t of head) {
        if (t && typeof t === 'object') lines.push(toolLine(t));
      }
      if (omitted > 0) lines.push(`- ... (${omitted} tool calls omitted) ...`);
      for (const t of tail) {
        if (t && typeof t === 'object') lines.push(toolLine(t));
      }
    } else {
      for (const t of toolsUsed.slice(0, 30)) {
        if (t && typeof t === 'object') lines.push(toolLine(t));
      }
    }
  }

  if (Array.isArray(r.deniedPermissions) && r.deniedPermissions.length) {
    lines.push('');
    lines.push('Denied permission escalations (review, narrow the brief, or ask the user):');
    for (const d of r.deniedPermissions.slice(0, 20)) {
      const cleanSummary = d && d.summary ? cleanSingleLineRedacted(d.summary) : '';
      const summary = cleanSummary ? ` (${cleanSummary})` : '';
      const reason = d && d.reason ? cleanSingleLineRedacted(d.reason) : 'denied';
      lines.push(`- ${(d && d.tool) || 'tool'}: ${reason}${summary}`);
    }
  }

  if (Array.isArray(r.warnings) && r.warnings.length) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of r.warnings.slice(0, 20)) {
      const cleanWarning = cleanSingleLineRedacted(w);
      if (cleanWarning) lines.push(`- ${cleanWarning}`);
    }
  }

  if (r.error) {
    lines.push('');
    lines.push(`Error: ${redactSensitive(r.error)}`);
  }

  lines.push('');
  const headerBody = lines.join('\n');
  const responseMarker = '--- ZCode Response ---';
  const rawResponse = sanitizeWellFormed(normalizeResponseText(r.response));
  const MIN_RESPONSE_CHARS = 2000;

  // Reserve only what the response actually needs (up to MIN_RESPONSE_CHARS), and
  // head+tail-cap an oversized header so Status at the top and Error/Warnings at the
  // bottom survive alongside the response tail without triggering a blind outer cap.
  const markerOverhead = responseMarker.length + (rawResponse ? 2 : 1); // '\n' + marker (+ '\n')
  const reserved = rawResponse ? Math.min(MIN_RESPONSE_CHARS, rawResponse.length) : 0;
  const maxHeaderChars = Math.max(1, MAX_OUTPUT_CHARS - markerOverhead - reserved);
  let finalHeaderBody = headerBody;
  if (headerBody.length > maxHeaderChars) {
    finalHeaderBody = capHeadTail(headerBody, maxHeaderChars, Math.floor(maxHeaderChars * 0.5));
  }

  const headerText = `${finalHeaderBody}\n${responseMarker}`;
  const remaining = MAX_OUTPUT_CHARS - headerText.length - 1;
  if (remaining <= 0 || !rawResponse) return headerText;
  // On tight budgets, shrink the head so most of the space still preserves the tail.
  const headChars = Math.min(2000, Math.floor(remaining * 0.25));
  const body = capHeadTail(rawResponse, remaining, headChars);
  return `${headerText}\n${body}`;
}

/** Compact list view for the LLM; the full catalog lives in structuredContent. */
function formatModelsListText(view) {
  const v = view && typeof view === 'object' ? view : {};
  const eff = v.effectiveDefault && typeof v.effectiveDefault === 'object' ? v.effectiveDefault : {};
  const source = eff.source || 'unknown';
  const model = eff.model || '(none)';
  const level = eff.thoughtLevel ? `, thoughtLevel: ${eff.thoughtLevel}` : '';
  const lines = [`Effective default: ${model} (source: ${source}${level})`];
  if (eff.valid === false && eff.warning) lines.push(`Warning: ${eff.warning}`);
  else if (v.warning) lines.push(`Warning: ${v.warning}`);

  const models = Array.isArray(v.models) ? v.models : [];
  if (models.length === 0) {
    lines.push('No models configured in ZCode.');
  } else {
    for (const m of models) {
      if (!m || typeof m !== 'object') continue;
      const key =
        m.key || (m.providerId && m.modelId ? `${m.providerId}/${m.modelId}` : m.modelId || 'unknown');
      const provider = m.providerName || m.providerId || 'unknown';
      const details = [];
      const ctx = Number(m.contextWindow);
      if (Number.isFinite(ctx) && ctx > 0) {
        if (ctx >= 1e6) details.push(`${Number((ctx / 1e6).toFixed(1))}M ctx`);
        else if (ctx >= 1e3) details.push(`${Math.round(ctx / 1e3)}K ctx`);
        else details.push(`${Math.round(ctx)} ctx`);
      }
      const levels = Array.isArray(m.reasoningLevels) ? m.reasoningLevels : [];
      if (levels.length) details.push(`levels: ${levels.join(', ')}`);
      lines.push(`- ${key} [${provider}]${details.length ? ` (${details.join(', ')})` : ''}`);
    }
  }
  return lines.join('\n');
}

function formatModelSelectionText(res, fallbackModel) {
  const r = res && typeof res === 'object' ? res : {};
  const selected = r.selected && typeof r.selected === 'object' ? r.selected : {};
  const key =
    selected.key ||
    (selected.providerId && selected.modelId ? `${selected.providerId}/${selected.modelId}` : null) ||
    (typeof fallbackModel === 'string' && fallbackModel.trim()) ||
    'unknown';
  const level = selected.thoughtLevel || 'default';
  const lines = [`Selected ${key} (thoughtLevel: ${level}).`];
  if (r.warning) lines.push(`Warning: ${r.warning}`);
  return lines.join('\n');
}

const TOOLS = [
  {
    name: 'zcode_health',
    description:
      'Inspect the ZCode installation on this machine: OS, Node version, discovered ZCode entrypoint, ZCode version, app-server RPC readiness, and configured models (secrets redacted).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_models',
    title: 'ZCode Models',
    description:
      'List the models configured in ZCode (built-ins plus custom providers) with each model\'s reasoning levels, or persist/clear a plugin-level default selection. Use action "list" to discover what this machine can run, "select" to make a model the plugin default (requires "model"), and "clear" to remove the override so ZCode\'s own default applies again. Full precedence and session-reuse rules live in the zcode-coder skill.',
    _meta: {
      ui: { resourceUri: MODELS_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'ZCode Models' },
          { type: 'global', title: 'ZCode Models' },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'select', 'clear'],
          default: 'list',
          description:
            '"list" (default) shows models and the effective default; "select" persists a plugin default (requires "model"); "clear" removes the persisted selection.',
        },
        model: {
          type: 'string',
          description:
            'Required for action "select": a "modelId" or "providerId/modelId" from action "list".',
        },
        thoughtLevel: {
          type: 'string',
          description:
            'Optional for action "select": a reasoning level supported by that model (validated by the bridge). Omit to use the model\'s default.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_code',
    description:
      'Delegate a concrete coding task (implement, refactor, debug, fix tests) to ZCode. Returns sessionId (reuse it for follow-up turns), tools used, denied permission escalations, and a bounded response summary. If the result says the turn is still running, continue with zcode_wait instead of resending the prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'Clear, self-contained implementation brief: goal, exact target files/symbols, constraints, edge cases, and the verification command to run.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the project/workspace directory where ZCode should work.',
        },
        sessionId: {
          type: 'string',
          description: 'Optional existing ZCode sessionId (sess_...) to continue a multi-turn conversation.',
        },
        mode: {
          type: 'string',
          enum: ['guarded', 'plan', 'yolo'],
          default: 'guarded',
          description:
            'Permission mode. "guarded" (default): normal workspace work is allowed, any escalated risky action is denied and surfaced to the planner. "plan": read-only analysis. "yolo": allows escalated actions; never use unless the user explicitly asks for it.',
        },
        model: {
          type: 'string',
          description:
            'Optional per-call model override ("modelId" or "providerId/modelId"). While a plugin selection is saved it overrides only this turn; otherwise it changes the reused session\'s model. It does not inherit the plugin\'s saved thoughtLevel.',
        },
        thoughtLevel: {
          type: 'string',
          description:
            'Optional per-call reasoning effort, validated against the effective model\'s real levels (call zcode_models to list them). Omit to use the model\'s default.',
        },
        waitSeconds: {
          type: 'number',
          minimum: MIN_WAIT_SECONDS,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description:
            'How long to wait for this turn before returning status "running" (5-150 seconds, default 120). On "running", call zcode_wait with the same sessionId.',
        },
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_wait',
    description:
      'Continue waiting on a turn that zcode_code (or a previous zcode_wait) reported as status "running". Returns the final result once the turn settles, or another "running" snapshot if the wait window expires again. Never resend the prompt to make it finish.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'ZCode sessionId (sess_...) whose turn is still running.',
        },
        waitSeconds: {
          type: 'number',
          minimum: MIN_WAIT_SECONDS,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: 'Wait window in seconds (5-150, default 120).',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_stop',
    description:
      'Cancel the active turn of a ZCode session (sends session/stop) and return whatever partial response and tool trace were produced so far. Use it when a running turn is no longer needed.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'ZCode sessionId (sess_...) whose turn should be stopped.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_sessions',
    description:
      'List recent ZCode sessions (shared with ZCode Desktop), optionally filtered by workspace directory.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path to filter sessions.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: 'Maximum number of sessions to return (1-50, default 15).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_read',
    description: 'Inspect a ZCode session status, context usage, and recent messages.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'ZCode sessionId (sess_...) to inspect.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path.',
        },
        messageLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: 'Maximum recent messages to include (1-50, default 15).',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_fork',
    description:
      'Fork an existing ZCode session from its latest checkpoint (or a specific messageId or checkpointId, mutually exclusive) to try an alternative approach without mutating the parent session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Parent ZCode sessionId (sess_...).',
        },
        messageId: {
          type: 'string',
          description: 'Optional messageId to fork from (mutually exclusive with checkpointId).',
        },
        checkpointId: {
          type: 'string',
          description: 'Optional checkpointId to fork from (mutually exclusive with messageId).',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
];

const STDERR_GUARD = Symbol('zcodeMcpStderrGuard');

function ensureStderrGuard() {
  const stream = process.stderr;
  if (!stream || typeof stream.on !== 'function' || stream[STDERR_GUARD]) return;
  stream[STDERR_GUARD] = true;
  stream.on('error', () => {
    // Ignore broken stderr pipes so debug logging can never crash the server.
  });
}

function sanitizeJsonReplacer(_key, value) {
  return typeof value === 'string' ? sanitizeWellFormed(value) : value;
}

class McpStdioServer {
  constructor(options = {}) {
    this.controller =
      options.controller || new ZCodeController({ verbose: DEBUG, dataDir: options.dataDir });
    this.output = options.output || process.stdout;
    this.input = options.input || process.stdin;
    this.modelsAppHtmlPath = options.modelsAppHtmlPath || DEFAULT_MODELS_APP_HTML_PATH;
    this.inFlight = new Map(); // RequestId (string | number) -> AbortController
    this.pendingHandlers = new Set();
    this.rl = null;
    this.shuttingDown = false;
    this.closed = false;
    this.shutdownPromise = null;
    this._signalCleanup = null;
    this._streamCleanups = [];
  }

  send(msg) {
    if (this.closed) return false;
    const out = this.output;
    if (!out || typeof out.write !== 'function' || out.writable === false) return false;
    try {
      const payload = JSON.stringify(msg, sanitizeJsonReplacer);
      out.write(`${payload}\n`);
      return true;
    } catch (err) {
      logDebug('stdout write failed:', err && err.message);
      this.closed = true;
      return false;
    }
  }

  sendResult(id, result) {
    return this.send({ jsonrpc: '2.0', id, result });
  }

  sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return this.send({ jsonrpc: '2.0', id, error });
  }

  _attachStreamGuard(stream, label) {
    if (!stream || typeof stream.on !== 'function') return;
    const onError = (err) => {
      if (label === 'output' && err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
        this.closed = true;
        logDebug(`output closed (${err.code}); suppressing further writes`);
        return;
      }
      logDebug(`${label} error:`, err && err.message);
    };
    stream.on('error', onError);
    this._streamCleanups.push(() => {
      const detach = stream.off || stream.removeListener;
      if (typeof detach === 'function') {
        try {
          detach.call(stream, 'error', onError);
        } catch {
          // ignore
        }
      }
    });
  }

  async handleMessage(msg) {
    if (!isPlainObject(msg)) {
      this.sendError(null, -32600, 'Invalid Request');
      return null;
    }

    // Ignore stray JSON-RPC responses (JSON-RPC 2.0 forbids replying to responses).
    if (msg.jsonrpc === '2.0' && !('method' in msg) && ('result' in msg || 'error' in msg)) {
      return null;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const isNotification = !hasId;
    const id = msg.id;

    if (!isNotification && !isValidRequestId(id)) {
      this.sendError(null, -32600, 'Invalid Request: id must be a string or number');
      return null;
    }

    const { method, params } = msg;
    if (msg.jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      this.sendError(isNotification ? null : id, -32600, 'Invalid Request');
      return null;
    }

    if (params !== undefined && !isPlainObject(params)) {
      if (!isNotification) this.sendError(id, -32602, 'Invalid params: expected an object');
      return null;
    }

    if (!isNotification && this.inFlight.has(id)) {
      this.sendError(id, -32600, `Invalid Request: request id ${JSON.stringify(id)} is already in flight`);
      return null;
    }

    logDebug('recv:', method, isNotification ? '(notification)' : `id=${id}`);

    try {
      switch (method) {
        case 'initialize': {
          if (isNotification) return null;
          const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : null;
          this.sendResult(id, {
            protocolVersion: negotiateProtocolVersion(clientVersion),
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            serverInfo: { ...SERVER_INFO },
            instructions:
              'Delegate non-trivial local coding work to zcode_code. If it returns status "running", continue with zcode_wait; never resend the prompt. Call zcode_models to view or switch to any model configured in ZCode; this plugin works with whatever coding model the user has set up. Default mode is "guarded"; "plan" is read-only; never use "yolo" unless the user explicitly asks.',
          });
          return null;
        }

        case 'notifications/initialized': {
          if (!isNotification) this.sendError(id, -32601, `Method not found: ${method}`);
          return null;
        }

        case 'notifications/cancelled': {
          if (!isNotification) {
            this.sendError(id, -32601, `Method not found: ${method}`);
            return null;
          }
          const requestId = params?.requestId;
          if (!isValidRequestId(requestId)) return null;
          const ac = this.inFlight.get(requestId);
          if (ac) {
            logDebug('cancelling in-flight request:', requestId);
            try {
              ac.abort();
            } catch {
              // ignore
            }
          }
          return null;
        }

        case 'ping': {
          if (!isNotification) this.sendResult(id, {});
          return null;
        }

        case 'resources/list': {
          if (!isNotification) this.sendResult(id, { resources: RESOURCES });
          return null;
        }

        case 'resources/templates/list': {
          if (!isNotification) this.sendResult(id, { resourceTemplates: [] });
          return null;
        }

        case 'resources/read': {
          if (isNotification) return null;
          const uri = typeof params?.uri === 'string' ? params.uri : '';
          if (uri !== MODELS_APP_URI) {
            this.sendError(id, -32002, `Resource not found: ${uri}`);
            return null;
          }
          const html = readModelsAppHtml(this.modelsAppHtmlPath);
          this.sendResult(id, {
            contents: [
              {
                uri: MODELS_APP_URI,
                mimeType: MODELS_APP_MIME,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          });
          return null;
        }

        case 'tools/list': {
          if (!isNotification) this.sendResult(id, { tools: TOOLS });
          return null;
        }

        case 'tools/call': {
          if (isNotification) return null;
          const rawArgs = params?.arguments;
          if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
            const badResult = this.textResult('Tool arguments must be a JSON object when provided.', true);
            this.sendResult(id, badResult);
            return badResult;
          }
          const args = rawArgs === undefined ? {} : rawArgs;
          const ac = new AbortController();
          this.inFlight.set(id, ac);
          try {
            const toolResult = await this.dispatchTool(params?.name, args, ac.signal);
            // A cancelled request must not answer (MCP cancellation contract).
            if (!ac.signal.aborted) this.sendResult(id, toolResult);
            return toolResult;
          } finally {
            if (this.inFlight.get(id) === ac) {
              this.inFlight.delete(id);
            }
          }
        }

        default: {
          if (!isNotification) this.sendError(id, -32601, `Method not found: ${method}`);
          return null;
        }
      }
    } catch (err) {
      logDebug('error:', err?.stack || err);
      if (!isNotification) this.sendError(id, -32603, redactSensitive(err?.message || String(err)));
      return null;
    }
  }

  textResult(text, isError = false, structuredContent = undefined) {
    const result = {
      content: [{ type: 'text', text: capText(normalizeResponseText(text), MAX_OUTPUT_CHARS) }],
    };
    if (isPlainObject(structuredContent)) {
      result.structuredContent = structuredContent;
    }
    if (isError) result.isError = true;
    return result;
  }

  /**
   * Build the MCP App `structuredContent` from a `listModels()` catalog plus action metadata.
   */
  _modelsStructuredContent(catalog, action, { pluginSelection, warning } = {}) {
    const base = catalog && typeof catalog === 'object' ? catalog : {};
    const view = buildModelsCatalogView({
      source: base.source ?? null,
      models: Array.isArray(base.models) ? base.models : [],
      zcodeCurrent: base.zcodeCurrent ?? null,
      zcodeLastUsed: base.zcodeLastUsed ?? null,
      pluginSelection: pluginSelection !== undefined ? pluginSelection : base.pluginSelection ?? null,
    });
    const resolvedWarning = warning || view.warning || undefined;
    return { ...view, action, ...(resolvedWarning ? { warning: resolvedWarning } : {}) };
  }

  async dispatchTool(name, args, signal) {
    if (typeof name !== 'string' || !TOOLS.some((tool) => tool.name === name)) {
      return this.textResult(
        `Unknown tool: ${String(name)}. Available tools: ${TOOLS.map((t) => t.name).join(', ')}.`,
        true,
      );
    }

    try {
      switch (name) {
        case 'zcode_health': {
          const res = await this.controller.health({ signal });
          return this.textResult(redactSensitive(JSON.stringify(res, null, 2)), res?.ok === false);
        }

        case 'zcode_models': {
          const action = args.action === undefined || args.action === null ? 'list' : args.action;
          if (action === 'list') {
            if (
              (args.model !== undefined && args.model !== null) ||
              (args.thoughtLevel !== undefined && args.thoughtLevel !== null)
            ) {
              return this.textResult(
                'Unexpected "model" or "thoughtLevel" for zcode_models action "list". Pass action: "select" to save a plugin default model.',
                true,
              );
            }
            const res = await this.controller.listModels({ signal });
            const structured = this._modelsStructuredContent(res, 'list');
            return this.textResult(formatModelsListText(structured), false, structured);
          }
          if (action === 'select') {
            if (typeof args.model !== 'string' || !args.model.trim()) {
              return this.textResult(
                'action "select" requires "model" (a "modelId" or "providerId/modelId" from zcode_models action "list").',
                true,
              );
            }
            if (
              args.thoughtLevel !== undefined &&
              args.thoughtLevel !== null &&
              typeof args.thoughtLevel !== 'string'
            ) {
              return this.textResult(
                'action "select" requires "thoughtLevel" to be a string when provided (omit it to keep the model default).',
                true,
              );
            }
            const trimmedModel = args.model.trim();
            const trimmedThought =
              typeof args.thoughtLevel === 'string' && args.thoughtLevel.trim()
                ? args.thoughtLevel.trim()
                : undefined;
            const catalog = await this.controller.listModels({ signal });
            const res = await this.controller.selectModel({
              model: trimmedModel,
              thoughtLevel: trimmedThought,
              catalog,
              signal,
            });
            const selected = res && typeof res.selected === 'object' ? res.selected : null;
            const pluginSelection =
              selected && selected.providerId && selected.modelId
                ? {
                    model: { providerId: selected.providerId, modelId: selected.modelId },
                    thoughtLevel: selected.thoughtLevel ?? null,
                  }
                : null;
            const structured = this._modelsStructuredContent(catalog, 'select', {
              pluginSelection,
              warning: res?.warning,
            });
            return this.textResult(formatModelSelectionText(res, trimmedModel), false, structured);
          }
          if (action === 'clear') {
            if (
              (args.model !== undefined && args.model !== null) ||
              (args.thoughtLevel !== undefined && args.thoughtLevel !== null)
            ) {
              return this.textResult(
                'Unexpected "model" or "thoughtLevel" for zcode_models action "clear".',
                true,
              );
            }
            this.controller.clearSelectedModel();
            let structured = { action: 'clear', ok: true };
            try {
              const refreshed = await this.controller.listModels({ signal });
              if (refreshed && typeof refreshed === 'object') {
                structured = this._modelsStructuredContent(refreshed, 'clear', { pluginSelection: null });
              }
            } catch {
              // Never blank the UI's existing catalog when post-clear refresh fails.
            }
            return this.textResult(
              "Cleared plugin model selection; new sessions will use ZCode's default.",
              false,
              structured,
            );
          }
          return this.textResult(
            `Invalid action "${String(action)}" for zcode_models. Use "list", "select", or "clear".`,
            true,
          );
        }

        case 'zcode_code': {
          if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
            throw new Error('prompt is required and must be a non-empty string');
          }
          if (typeof args.cwd !== 'string' || !args.cwd.trim()) {
            throw new Error('cwd is required and must be a non-empty string');
          }
          const sessionId = optionalString(args, 'sessionId');
          const model = optionalString(args, 'model');
          const thoughtLevel = optionalString(args, 'thoughtLevel');
          const mode = args.mode === undefined || args.mode === null ? 'guarded' : args.mode;
          if (typeof mode !== 'string' || !ALLOWED_MODES.has(mode)) {
            throw new Error(`Invalid permission mode "${String(mode)}". Allowed modes: guarded, plan, yolo.`);
          }
          const waitSeconds = clampInt(args.waitSeconds, MIN_WAIT_SECONDS, MAX_WAIT_SECONDS, DEFAULT_WAIT_SECONDS);
          const res = await this.controller.runTask({
            prompt: args.prompt,
            cwd: args.cwd,
            sessionId,
            mode,
            model,
            thoughtLevel,
            waitMs: waitSeconds * 1000,
            signal,
          });
          return this.textResult(formatTurnResult(res), res?.ok === false);
        }

        case 'zcode_wait': {
          const sessionId = requireSessionId(args);
          const waitSeconds = clampInt(args.waitSeconds, MIN_WAIT_SECONDS, MAX_WAIT_SECONDS, DEFAULT_WAIT_SECONDS);
          const res = await this.controller.waitForTurn(sessionId, { waitMs: waitSeconds * 1000, signal });
          return this.textResult(formatTurnResult(res), res?.ok === false);
        }

        case 'zcode_stop': {
          const sessionId = requireSessionId(args);
          const res = await this.controller.stopSession({ sessionId, signal });
          return this.textResult(formatTurnResult(res), res?.ok === false);
        }

        case 'zcode_sessions': {
          const cwd = optionalString(args, 'cwd');
          const limit = clampInt(args.limit, 1, 50, 15);
          const res = await this.controller.listSessions({
            cwd,
            limit,
            signal,
          });
          return this.textResult(JSON.stringify(res, null, 2));
        }

        case 'zcode_read': {
          const sessionId = requireSessionId(args);
          const cwd = optionalString(args, 'cwd');
          const messageLimit = clampInt(args.messageLimit, 1, 50, 15);
          const res = await this.controller.readSession({
            sessionId,
            cwd,
            messageLimit,
            signal,
          });
          return this.textResult(capHeadTail(JSON.stringify(res, null, 2), MAX_OUTPUT_CHARS, 2000));
        }

        case 'zcode_fork': {
          const sessionId = requireSessionId(args);
          const messageId = optionalString(args, 'messageId');
          const checkpointId = optionalString(args, 'checkpointId');
          if (messageId && checkpointId) {
            throw new Error('Pass at most one of messageId or checkpointId to zcode_fork, not both.');
          }
          const res = await this.controller.forkSession({
            sessionId,
            messageId,
            checkpointId,
            signal,
          });
          return this.textResult(JSON.stringify(res, null, 2));
        }

        default:
          return this.textResult(`Unknown tool: ${name}`, true);
      }
    } catch (err) {
      return this.textResult(`Tool "${name}" failed: ${redactSensitive(err?.message || String(err))}`, true);
    }
  }

  start() {
    if (this.rl || this.shuttingDown || this.closed) return this;
    ensureStderrGuard();
    this._attachStreamGuard(this.output, 'output');
    this._attachStreamGuard(this.input, 'input');

    this.rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });

    this.rl.on('line', (line) => {
      if (this.shuttingDown) return;
      const trimmed = typeof line === 'string' ? line.trim() : '';
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        logDebug('invalid JSON:', err?.message);
        this.sendError(null, -32700, 'Parse error');
        return;
      }
      this._track(this.handleMessage(msg));
    });

    // stdin closed: let already-received requests finish within the grace window, then shut down.
    this.rl.on('close', () => {
      if (this.shuttingDown) return;
      this.shutdown({ abortInFlight: false }).catch((err) => logDebug('shutdown failed:', err?.message));
    });

    const onSignal = () => {
      this.shutdown({ abortInFlight: true }).catch((err) => logDebug('shutdown failed:', err?.message));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    this._signalCleanup = () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };

    return this;
  }

  _track(promise) {
    if (!promise || typeof promise.then !== 'function') return promise;
    this.pendingHandlers.add(promise);
    const drop = () => this.pendingHandlers.delete(promise);
    promise.then(drop, drop);
    return promise;
  }

  async shutdown({ abortInFlight = true } = {}) {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;

    if (this._signalCleanup) {
      this._signalCleanup();
      this._signalCleanup = null;
    }

    const abortAllInFlight = () => {
      for (const [, ac] of this.inFlight.entries()) {
        try {
          ac.abort();
        } catch {
          // ignore
        }
      }
    };

    this.shutdownPromise = (async () => {
      // 1. Stop accepting new lines first: the last buffered message may still be running.
      try {
        this.rl?.close();
      } catch {
        // ignore
      }
      this.rl = null;

      // 2. On signal shutdown, abort in-flight calls immediately; on normal stdin EOF,
      //    give already-received requests the grace window to reply before aborting stragglers.
      if (abortInFlight) abortAllInFlight();

      // 3. Give in-flight handlers a bounded window to complete (and write) their replies.
      if (this.pendingHandlers.size > 0) {
        const pending = [...this.pendingHandlers];
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => {
            const timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
            timer.unref?.();
          }),
        ]);
      }
      if (!abortInFlight && this.inFlight.size > 0) {
        abortAllInFlight();
      }
      this.inFlight.clear();

      // 4. Reclaim the controller and its child process tree.
      try {
        this.controller.dispose();
      } catch (err) {
        logDebug('controller dispose failed:', err?.message);
      }

      // 5. Flush buffered stdout, then detach stream guards and close the door.
      await this.flushOutput();
      this.closed = true;
      for (const cleanup of this._streamCleanups.splice(0)) {
        cleanup();
      }
      try {
        this.input?.pause?.();
        this.input?.unref?.();
      } catch {
        // ignore
      }
    })();

    return this.shutdownPromise;
  }

  flushOutput() {
    const out = this.output;
    if (!out || typeof out.write !== 'function') return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(finish, SHUTDOWN_FLUSH_MS);
      timer.unref?.();
      try {
        if (out.writableLength === 0) {
          clearTimeout(timer);
          finish();
          return;
        }
        out.write('', () => {
          clearTimeout(timer);
          finish();
        });
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  }
}

module.exports = {
  McpStdioServer,
  TOOLS,
  RESOURCES,
  MODELS_APP_URI,
  MODELS_APP_MIME,
  readModelsAppHtml,
  capText,
  capHeadTail,
  formatUsage,
  formatModelsListText,
  negotiateProtocolVersion,
  parseCliArgs,
  formatTurnResult,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  FALLBACK_PROTOCOL_VERSION,
  MAX_OUTPUT_CHARS,
};

if (require.main === module) {
  const { dataDir } = parseCliArgs(process.argv.slice(2));
  new McpStdioServer({ dataDir }).start();
}
