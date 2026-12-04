'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const {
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
} = require('../bin/zcode-mcp-server.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let nextRequestId = 1000;

function toolCall(name, args, id = nextRequestId++) {
  const params = args === undefined ? { name } : { name, arguments: args };
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params,
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function createOutput() {
  const listeners = new Map();
  return {
    lines: [],
    writable: true,
    writableLength: 0,
    write(chunk, cb) {
      if (chunk) this.lines.push(String(chunk));
      if (typeof cb === 'function') cb();
      return true;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    },
    pause() {},
  };
}

function completed(overrides = {}) {
  return {
    ok: true,
    status: 'completed',
    sessionId: 'sess_1',
    cwd: '/tmp',
    mode: 'guarded',
    response: 'done',
    toolsUsed: [],
    deniedPermissions: [],
    warnings: [],
    durationMs: 5,
    ...overrides,
  };
}

function running(overrides = {}) {
  return {
    ok: true,
    status: 'running',
    sessionId: 'sess_run',
    cwd: '/tmp',
    mode: 'guarded',
    response: 'partial output',
    toolsUsed: [],
    deniedPermissions: [],
    warnings: [],
    durationMs: 10,
    ...overrides,
  };
}

function cancelled(overrides = {}) {
  return {
    ok: false,
    status: 'cancelled',
    sessionId: 'sess_c',
    response: '',
    toolsUsed: [],
    deniedPermissions: [],
    warnings: [],
    durationMs: 3,
    error: 'Turn was cancelled by host and session/stop was sent.',
    ...overrides,
  };
}

function createMockController(impl = {}) {
  const calls = [];
  return {
    calls,
    disposed: false,
    disposeCount: 0,
    async health(options) {
      calls.push({ tool: 'health', options });
      return impl.health ? impl.health(options) : { ok: true, platform: 'test' };
    },
    async runTask(options) {
      calls.push({ tool: 'runTask', options });
      return impl.runTask ? impl.runTask(options) : completed();
    },
    async waitForTurn(sessionId, options) {
      calls.push({ tool: 'waitForTurn', sessionId, options });
      return impl.waitForTurn
        ? impl.waitForTurn(sessionId, options)
        : completed({ sessionId, response: 'final answer' });
    },
    async stopSession(options) {
      calls.push({ tool: 'stopSession', options });
      return impl.stopSession
        ? impl.stopSession(options)
        : {
            ok: true,
            status: 'stopped',
            sessionId: options.sessionId,
            response: 'stopped early',
            toolsUsedTotal: 0,
            toolsUsed: [],
            deniedPermissions: [],
            warnings: [],
            durationMs: 4,
          };
    },
    async listSessions(options) {
      calls.push({ tool: 'listSessions', options });
      return impl.listSessions ? impl.listSessions(options) : { sessions: [], count: 0 };
    },
    async readSession(options) {
      calls.push({ tool: 'readSession', options });
      return impl.readSession ? impl.readSession(options) : { sessionId: options.sessionId, messages: [] };
    },
    async forkSession(options) {
      calls.push({ tool: 'forkSession', options });
      return impl.forkSession
        ? impl.forkSession(options)
        : { forkedSessionId: 'sess_fork', parentSessionId: options.sessionId };
    },
    async listModels(options) {
      calls.push({ tool: 'listModels', options });
      return impl.listModels
        ? impl.listModels(options)
        : {
            source: 'zcode-runtime',
            effectiveDefault: {
              source: 'zcode_default',
              model: 'deepseek/deepseek-chat',
              thoughtLevel: null,
            },
            pluginSelection: null,
            zcodeCurrent: 'deepseek/deepseek-chat',
            zcodeLastUsed: null,
            models: [
              {
                key: 'deepseek/deepseek-chat',
                providerId: 'deepseek',
                modelId: 'deepseek-chat',
                label: 'DeepSeek Chat',
                reasoningLevels: ['low', 'high', 'max'],
              },
            ],
          };
    },
    async selectModel(options) {
      calls.push({ tool: 'selectModel', options });
      return impl.selectModel
        ? impl.selectModel(options)
        : {
            ok: true,
            selected: {
              key: 'deepseek/deepseek-chat',
              providerId: 'deepseek',
              modelId: 'deepseek-chat',
              thoughtLevel: options.thoughtLevel || null,
            },
            settingsPath: '/tmp/plugin_data/zcode-coder/settings.json',
          };
    },
    clearSelectedModel() {
      calls.push({ tool: 'clearSelectedModel' });
      return impl.clearSelectedModel ? impl.clearSelectedModel() : { ok: true, cleared: true };
    },
    dispose() {
      this.disposed = true;
      this.disposeCount += 1;
    },
  };
}

function makeServer(controller = createMockController(), extraOptions = {}) {
  const output = createOutput();
  const server = new McpStdioServer({ controller, output, ...extraOptions });
  return { server, output, controller };
}

function parseLines(output) {
  return output.lines.map((line) => JSON.parse(line.trim()));
}

function lastResponse(output) {
  const parsed = parseLines(output);
  assert.ok(parsed.length > 0, 'expected the server to have written a response');
  return parsed[parsed.length - 1];
}

function toolText(response) {
  assert.ok(response.result, `expected a result, got: ${JSON.stringify(response)}`);
  assert.ok(Array.isArray(response.result.content));
  return response.result.content[0].text;
}

// ---------------------------------------------------------------------------
// Protocol negotiation, lifecycle & JSON-RPC 2.0 envelope validation
// ---------------------------------------------------------------------------

test('negotiateProtocolVersion supports 2025-11-25 through 2024-11-05 and falls back to 2025-11-25', () => {
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
  ]);
  assert.equal(FALLBACK_PROTOCOL_VERSION, '2025-11-25');
  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    assert.equal(negotiateProtocolVersion(version), version);
  }
  assert.equal(negotiateProtocolVersion('1999-01-01'), '2025-11-25');
  assert.equal(negotiateProtocolVersion(undefined), '2025-11-25');
  assert.equal(negotiateProtocolVersion(''), '2025-11-25');
});

test('SERVER_INFO.version matches plugin.json 1.0.0 and initialize negotiates protocolVersion', async () => {
  const plugin = require('../plugin.json');
  assert.equal(SERVER_INFO.version, '1.0.0');
  assert.equal(plugin.version, SERVER_INFO.version);

  const { server, output } = makeServer();

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' },
  });
  const first = lastResponse(output);
  assert.equal(first.result.protocolVersion, '2025-11-25');
  assert.deepEqual(first.result.serverInfo, { name: 'zcode-coder', version: '1.0.0' });
  assert.deepEqual(first.result.capabilities, {
    tools: { listChanged: false },
    resources: { listChanged: false },
  });

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(lastResponse(output).result.protocolVersion, '2025-06-18');

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(lastResponse(output).result.protocolVersion, '2025-11-25');
});

test('ping, notifications/initialized, and unknown methods/notifications follow JSON-RPC 2.0', async () => {
  const { server, output } = makeServer();

  // Parameterless RPCs accept both omitted params and explicit {}.
  await server.handleMessage({ jsonrpc: '2.0', id: 10, method: 'ping' });
  assert.deepEqual(lastResponse(output), { jsonrpc: '2.0', id: 10, result: {} });

  await server.handleMessage({ jsonrpc: '2.0', id: 11, method: 'ping', params: {} });
  assert.deepEqual(lastResponse(output), { jsonrpc: '2.0', id: 11, result: {} });

  const countBeforeNotifs = output.lines.length;
  await server.handleMessage({ jsonrpc: '2.0', method: 'ping' });
  await server.handleMessage({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/roots/list_changed', params: {} });
  assert.equal(output.lines.length, countBeforeNotifs, 'notifications must never emit JSON-RPC replies');

  // Unknown request method returns -32601; notification-only methods called as requests also return -32601.
  await server.handleMessage({ jsonrpc: '2.0', id: 12, method: 'custom/unknown', params: {} });
  assert.equal(lastResponse(output).error.code, -32601);

  await server.handleMessage({ jsonrpc: '2.0', id: 13, method: 'notifications/initialized' });
  assert.equal(lastResponse(output).error.code, -32601);

  await server.handleMessage({ jsonrpc: '2.0', id: 14, method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(lastResponse(output).error.code, -32601);
});

test('handleMessage enforces strict JSON-RPC 2.0 envelopes (-32600 / -32602) and ignores stray responses', async () => {
  const { server, output } = makeServer();

  // Non-object payloads and batch arrays are rejected with -32600 (id: null).
  for (const invalid of [null, 42, 'hello', true, [], [{ jsonrpc: '2.0', id: 1, method: 'ping' }]]) {
    output.lines.length = 0;
    await server.handleMessage(invalid);
    const res = lastResponse(output);
    assert.equal(res.id, null);
    assert.equal(res.error.code, -32600);
  }

  // Explicit id: null, boolean, object, array, and NaN are invalid MCP RequestIds (never silent notifications).
  for (const badId of [null, true, false, {}, ['x'], Number.NaN]) {
    output.lines.length = 0;
    await server.handleMessage({ jsonrpc: '2.0', id: badId, method: 'ping' });
    const res = lastResponse(output);
    assert.equal(res.id, null);
    assert.equal(res.error.code, -32600);
  }

  // Missing/wrong jsonrpc version or missing/non-string method returns -32600 echoing valid id.
  output.lines.length = 0;
  await server.handleMessage({ jsonrpc: '1.0', id: 21, method: 'ping' });
  assert.equal(lastResponse(output).id, 21);
  assert.equal(lastResponse(output).error.code, -32600);

  output.lines.length = 0;
  await server.handleMessage({ jsonrpc: '2.0', id: 'req-22', method: 99 });
  assert.equal(lastResponse(output).id, 'req-22');
  assert.equal(lastResponse(output).error.code, -32600);

  output.lines.length = 0;
  await server.handleMessage({ jsonrpc: '2.0', id: 23 });
  assert.equal(lastResponse(output).id, 23);
  assert.equal(lastResponse(output).error.code, -32600);

  // Explicit non-object params returns -32602 on requests and is ignored on notifications.
  for (const badParams of [null, ['a'], 'str', 123]) {
    output.lines.length = 0;
    await server.handleMessage({ jsonrpc: '2.0', id: 24, method: 'ping', params: badParams });
    const res = lastResponse(output);
    assert.equal(res.id, 24);
    assert.equal(res.error.code, -32602);

    output.lines.length = 0;
    await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: badParams });
    assert.equal(output.lines.length, 0);
  }

  // Stray JSON-RPC responses are ignored silently.
  output.lines.length = 0;
  await server.handleMessage({ jsonrpc: '2.0', id: 50, result: { ok: true } });
  await server.handleMessage({ jsonrpc: '2.0', id: 51, error: { code: -32000, message: 'err' } });
  assert.equal(output.lines.length, 0);
});

test('tools/call sent as a notification does not execute the tool or touch the controller', async () => {
  const controller = createMockController();
  const { server, output } = makeServer(controller);

  await server.handleMessage({
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name: 'zcode_code', arguments: { prompt: 'do work', cwd: '/tmp' } },
  });

  assert.equal(controller.calls.length, 0, 'notification tools/call must not invoke controller');
  assert.equal(output.lines.length, 0);
});

// ---------------------------------------------------------------------------
// Surrogate-safe capText, capHeadTail, and wire serialization
// ---------------------------------------------------------------------------

test('capText keeps short strings, handles non-string inputs, and strictly truncates oversized text', () => {
  assert.equal(capText('hello', 100), 'hello');
  assert.equal(capText('', 100), '(empty response)');
  assert.equal(capText(null, 100), '(empty response)');
  assert.equal(capText(123, 100), '123');
  assert.equal(capText({ text: 'from-object' }, 100), 'from-object');
  assert.equal(capText(['a', 'b'], 100), 'ab');
  assert.doesNotThrow(() => capText(undefined, 100));
  assert.doesNotThrow(() => capText(Buffer.from('abc'), 100));

  const long = 'a'.repeat(50000);
  const capped = capText(long, MAX_OUTPUT_CHARS);
  assert.ok(capped.length <= MAX_OUTPUT_CHARS, `capText must not exceed budget, got ${capped.length}`);
  assert.match(capped, /\[Truncated \d+ chars/);
  assert.ok(capped.startsWith('a'));

  const fallbackBudget = capText('x'.repeat(MAX_OUTPUT_CHARS + 100), Number.NaN);
  assert.ok(fallbackBudget.length <= MAX_OUTPUT_CHARS);
});

test('capText and capHeadTail never split UTF-16 surrogate pairs across any cut boundary', () => {
  const emojiRepeat = '🚀𠮷'.repeat(6000); // Each pair is 4 UTF-16 code units (2 surrogate pairs)

  // Sweep consecutive budgets so cuts land on both high-surrogate and low-surrogate indices.
  for (const limit of [1, 2, 3, 4, 5, 50, 51, 200, 201, 202, 203, 1200, 1201]) {
    const out = capText(emojiRepeat, limit);
    assert.ok(out.length <= limit, `capText exceeded limit ${limit}: got ${out.length}`);
    assert.equal(hasLoneSurrogate(out), false, `capText emitted lone surrogate at limit=${limit}`);
  }

  for (const [limit, head] of [
    [80, 15],
    [81, 16],
    [82, 17],
    [300, 101],
    [301, 102],
  ]) {
    const out = capHeadTail(`${emojiRepeat}FINAL_OK`, limit, head);
    assert.ok(out.length <= limit, `capHeadTail exceeded limit ${limit}: got ${out.length}`);
    assert.equal(hasLoneSurrogate(out), false, `capHeadTail emitted lone surrogate at limit=${limit}, head=${head}`);
    assert.ok(out.endsWith('FINAL_OK'));
  }

  // Pre-existing lone surrogates are sanitized to U+FFFD.
  const broken = `prefix-\uD83D-mid-\uDE80-end`;
  const cleaned = capText(broken, 500);
  assert.equal(hasLoneSurrogate(cleaned), false);
});

test('McpStdioServer.send sanitizes pre-existing lone surrogates across result and structuredContent', () => {
  const { server, output } = makeServer();
  server.sendResult(1, {
    content: [{ type: 'text', text: 'hi \uD83D there' }],
    structuredContent: { bad: 'lone-\uDE80-tail', ok: '🚀' },
  });

  const rawWire = output.lines[0];
  assert.doesNotMatch(rawWire, /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})/i);
  const parsed = JSON.parse(rawWire);
  assert.equal(hasLoneSurrogate(parsed.result.content[0].text), false);
  assert.equal(hasLoneSurrogate(parsed.result.structuredContent.bad), false);
  assert.equal(parsed.result.structuredContent.ok, '🚀');
});

test('capHeadTail preserves both the head and the tail within the budget', () => {
  assert.equal(capHeadTail('short', 100), 'short');
  assert.equal(capHeadTail('', 100), '(empty response)');

  const input = `${'H'.repeat(500)}${'M'.repeat(10000)}${'T'.repeat(500)}FINAL RESULT: tests passed`;
  const out = capHeadTail(input, 3000, 200);

  assert.ok(out.length <= 3000);
  assert.ok(out.startsWith('H'.repeat(200)));
  assert.ok(out.endsWith('FINAL RESULT: tests passed'));
  assert.match(out, /\[\.\.\. truncated \d+ chars \.\.\.\]/);
});

// ---------------------------------------------------------------------------
// formatUsage, formatModelsListText, formatTurnResult & redaction
// ---------------------------------------------------------------------------

test('formatUsage renders provider usage compactly and omits redundant total', () => {
  assert.equal(formatUsage({ modelRequestCount: 12 }), 'reqs=12');
  assert.equal(formatUsage({ modelRequestCount: 7, requests: 99 }), 'reqs=7');
  assert.equal(formatUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }), 'in=10 out=5');
  assert.equal(formatUsage({ totalTokens: 42 }), 'total=42');
  assert.equal(
    formatUsage({ inputTokens: 1500000, cachedInputTokens: 1400000, outputTokens: 21100, requests: 30 }),
    'in=1.5M (cached 1.4M) out=21.1k reqs=30',
  );
  assert.equal(formatUsage({ inputTokens: 10, outputTokens: 0, requests: 0 }), 'in=10');
  assert.equal(formatUsage({ foo: 'bar' }), '{"foo":"bar"}');
});

test('formatModelsListText renders context windows and surfaces both invalid and unverified warnings', () => {
  const text = formatModelsListText({
    effectiveDefault: { source: 'zcode_default', model: 'p/m1', thoughtLevel: 'high' },
    warning: 'thoughtLevel could not be verified.',
    models: [
      { key: 'p/m1', providerId: 'p', providerName: 'P', modelId: 'm1', contextWindow: 1048576 },
      { key: 'p/m2', providerId: 'p', providerName: 'P', modelId: 'm2', contextWindow: 200000 },
      { key: 'p/m3', providerId: 'p', providerName: 'P', modelId: 'm3', contextWindow: 999 },
    ],
  });

  assert.match(text, /^Effective default: p\/m1 \(source: zcode_default, thoughtLevel: high\)$/m);
  assert.match(text, /^Warning: thoughtLevel could not be verified\.$/m);
  assert.match(text, /^- p\/m1 \[P\] \(1M ctx\)$/m);
  assert.match(text, /^- p\/m2 \[P\] \(200K ctx\)$/m);
  assert.match(text, /^- p\/m3 \[P\] \(999 ctx\)$/m);
  assert.doesNotMatch(text, /1048576/);
});

test('formatTurnResult budgets header and response, preserves tails, and handles tool traces', () => {
  assert.doesNotThrow(() => formatTurnResult(null));
  assert.ok(formatTurnResult(completed({ response: '' })).endsWith('--- ZCode Response ---'));
  assert.doesNotMatch(formatTurnResult(completed()), /^Model:/m);

  // Long response with intact structured header and preserved tail (including emojis).
  const longResponse = `${'🚀'.repeat(12000)}${'B'.repeat(20000)}FINAL: 42 tests passed`;
  const longText = formatTurnResult(
    completed({
      sessionId: 'sess_long',
      mode: 'guarded',
      model: 'deepseek/deepseek-chat',
      note: 'stopped cleanly',
      response: longResponse,
    }),
  );
  assert.ok(longText.length <= MAX_OUTPUT_CHARS);
  assert.equal(hasLoneSurrogate(longText), false);
  for (const h of [
    'Status: completed',
    'SessionId: sess_long',
    'Mode: guarded',
    'Model: deepseek/deepseek-chat',
    'Note: stopped cleanly',
  ]) {
    assert.ok(longText.includes(h), `missing header line: ${h}`);
  }
  assert.ok(longText.endsWith('FINAL: 42 tests passed'));

  // Terminal turn > 30 tools: first 5 + omitted marker + last 25, with no duplicate head entries.
  const head = Array.from({ length: 5 }, (_, i) => ({ tool: `cmd-${i + 1}`, status: 'done' }));
  const tail = Array.from({ length: 25 }, (_, i) => ({ tool: `cmd-${51 + i}`, status: 'done' }));
  const traceText = formatTurnResult(completed({ toolsUsedTotal: 75, toolsUsed: [...head, ...tail] }));
  assert.match(traceText, /^Tools used \(75\):$/m);
  assert.ok(traceText.includes('- cmd-1'));
  assert.ok(traceText.includes('- cmd-5'));
  assert.ok(traceText.includes('- ... (45 tool calls omitted) ...'));
  assert.ok(traceText.includes('- cmd-51'));
  assert.ok(traceText.includes('- cmd-75'));

  const partialTrace = formatTurnResult({
    status: 'completed',
    sessionId: 'sess_partial',
    toolsUsedTotal: 40,
    toolsUsed: Array.from({ length: 20 }, (_, i) => ({ tool: 'Bash', detail: `step-${i + 1}`, status: 'done' })),
    response: 'Done.',
  });
  assert.match(partialTrace, /- \.\.\. \(20 tool calls omitted\) \.\.\./);
  for (let i = 1; i <= 20; i++) {
    assert.equal((partialTrace.match(new RegExp(`step-${i}\\b`, 'g')) || []).length, 1);
  }

  // Running snapshot flags guidance at the top and prints latest tools.
  const runningTools = Array.from({ length: 8 }, (_, i) => ({ tool: `cmd-${68 + i}`, status: 'running' }));
  const runText = formatTurnResult(running({ model: 'glm/glm-4.6', toolsUsedTotal: 75, toolsUsed: runningTools }));
  assert.ok(
    runText.startsWith(
      'Turn is still running; call zcode_wait({ sessionId }) to continue waiting or zcode_stop({ sessionId }) to cancel.',
    ),
  );
  assert.match(runText, /^Model: glm\/glm-4\.6$/m);
  assert.match(runText, /^Tools used \(75, showing latest 8\):$/m);

  // Oversized header with response and with empty response both preserve Error and response tail.
  const hugeWarnings = Array.from({ length: 20 }, (_, i) => `warn-${i}: ${'w'.repeat(3000)}`);
  const hugeWithResp = formatTurnResult(
    completed({ status: 'failed', warnings: hugeWarnings, error: 'ERR_TAIL', response: `${'A'.repeat(40000)}FINAL-END` }),
  );
  assert.ok(hugeWithResp.length <= MAX_OUTPUT_CHARS);
  assert.ok(hugeWithResp.endsWith('FINAL-END'));

  const hugeEmptyResp = formatTurnResult({
    status: 'failed',
    sessionId: 'sess_empty_resp',
    warnings: Array.from({ length: 20 }, (_, i) => `warn-${i}: ${'w'.repeat(900)}`),
    error: 'EMPTY_RESP_ERROR_TAIL',
    response: '',
  });
  assert.ok(hugeEmptyResp.length <= MAX_OUTPUT_CHARS);
  assert.match(hugeEmptyResp, /Status: failed/);
  assert.match(hugeEmptyResp, /EMPTY_RESP_ERROR_TAIL/);

  // Large header + short response that fits within MAX_OUTPUT_CHARS is never truncated.
  const exactFit = formatTurnResult({
    status: 'failed',
    sessionId: 'sess_fit',
    warnings: Array.from({ length: 18 }, (_, i) => `warn-${i}: ${'w'.repeat(780)}`),
    error: 'FINAL_ERROR_MARKER',
    response: 'SHORT_OK_REPLY',
  });
  assert.ok(exactFit.length <= MAX_OUTPUT_CHARS);
  assert.match(exactFit, /FINAL_ERROR_MARKER/);
  assert.match(exactFit, /SHORT_OK_REPLY/);
  assert.doesNotMatch(exactFit, /\[Truncated|\[\.\.\. truncated/);
});

test('redaction protects zcode_health, thrown errors, tool details, warnings, and errors without altering response body', async () => {
  const formatted = formatTurnResult(
    completed({
      toolsUsed: [
        {
          tool: 'Bash',
          detail: 'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9"\necho api_key=SECRET_TOOL_KEY',
          status: 'done',
        },
      ],
      deniedPermissions: [
        { tool: 'Bash', reason: 'denied token=SECRET_REASON', summary: 'cmd\napi_key=SECRET_SUMMARY' },
      ],
      warnings: ['catalog failed: Bearer SECRET_WARN_BEARER\nline2 sk-secretwarn1234'],
      error: 'failed: api_key=SUPERSECRET_ERR sk-abcdef123456',
      response: 'raw response token=PLAINTEXT_RESPONSE',
    }),
  );

  assert.doesNotMatch(formatted, /eyJhbGciOiJIUzI1NiJ9|SECRET_TOOL_KEY|SECRET_REASON|SECRET_SUMMARY|SECRET_WARN_BEARER|sk-secretwarn1234|SUPERSECRET_ERR|sk-abcdef123456/);
  assert.match(formatted, /^- Bash: curl -H "Authorization: Bearer <REDACTED>" echo api_key=<REDACTED> \[done\]$/m);
  assert.match(formatted, /^- catalog failed: Bearer <REDACTED> line2 <REDACTED>$/m);
  assert.ok(formatted.includes('Error: failed: api_key=<REDACTED> <REDACTED>'));
  assert.ok(formatted.includes('token=PLAINTEXT_RESPONSE'), 'response body must stay untouched');

  const controller = createMockController({
    async health() {
      return {
        ok: false,
        rpcError: 'auth failed: Authorization: Bearer SECRET_HEALTH_TOKEN api_key=SECRET_HEALTH_KEY',
      };
    },
    async runTask() {
      throw new Error('boom api_key=SUPERSECRET_THROWN');
    },
  });
  const { server, output } = makeServer(controller);

  await server.handleMessage(toolCall('zcode_health'));
  const healthRes = lastResponse(output);
  assert.equal(healthRes.result.isError, true);
  assert.doesNotMatch(toolText(healthRes), /SECRET_HEALTH_TOKEN|SECRET_HEALTH_KEY/);
  assert.match(toolText(healthRes), /Bearer <REDACTED>/);

  await server.handleMessage(toolCall('zcode_code', { prompt: 'x', cwd: '/tmp' }));
  const codeRes = lastResponse(output);
  assert.equal(codeRes.result.isError, true);
  assert.doesNotMatch(toolText(codeRes), /SUPERSECRET_THROWN/);
  assert.match(toolText(codeRes), /api_key=<REDACTED>/);
});

// ---------------------------------------------------------------------------
// Tool catalogue & schemas
// ---------------------------------------------------------------------------

test('TOOLS exposes the 8 strict tool schemas with integer counts and ZCode Models title', async () => {
  assert.equal(TOOLS.length, 8);
  assert.deepEqual(
    TOOLS.map((tool) => tool.name),
    [
      'zcode_health',
      'zcode_models',
      'zcode_code',
      'zcode_wait',
      'zcode_stop',
      'zcode_sessions',
      'zcode_read',
      'zcode_fork',
    ],
  );
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }

  const models = TOOLS.find((t) => t.name === 'zcode_models');
  assert.equal(models.title, 'ZCode Models');
  assert.deepEqual(models.inputSchema.properties.action.enum, ['list', 'select', 'clear']);
  assert.equal(models.inputSchema.properties.action.default, 'list');
  assert.equal('enum' in models.inputSchema.properties.thoughtLevel, false);
  assert.equal(models.inputSchema.required, undefined);

  const code = TOOLS.find((t) => t.name === 'zcode_code');
  assert.deepEqual(code.inputSchema.required, ['prompt', 'cwd']);
  assert.deepEqual(code.inputSchema.properties.mode.enum, ['guarded', 'plan', 'yolo']);
  assert.equal(code.inputSchema.properties.mode.default, 'guarded');
  assert.equal('enum' in code.inputSchema.properties.thoughtLevel, false);
  assert.equal(code.inputSchema.properties.waitSeconds.minimum, 5);
  assert.equal(code.inputSchema.properties.waitSeconds.maximum, 150);
  assert.equal(code.inputSchema.properties.waitSeconds.default, 120);

  const sessions = TOOLS.find((t) => t.name === 'zcode_sessions');
  assert.equal(sessions.inputSchema.properties.limit.type, 'integer');
  assert.equal(sessions.inputSchema.properties.limit.minimum, 1);
  assert.equal(sessions.inputSchema.properties.limit.maximum, 50);
  assert.equal(sessions.inputSchema.properties.limit.default, 15);

  const read = TOOLS.find((t) => t.name === 'zcode_read');
  assert.equal(read.inputSchema.properties.messageLimit.type, 'integer');
  assert.equal(read.inputSchema.properties.messageLimit.minimum, 1);
  assert.equal(read.inputSchema.properties.messageLimit.maximum, 50);
  assert.equal(read.inputSchema.properties.messageLimit.default, 15);

  const { server, output } = makeServer();
  await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  const listed = lastResponse(output).result.tools;
  assert.equal(listed.length, 8);
  assert.deepEqual(listed.map((t) => t.name), TOOLS.map((t) => t.name));
});

// ---------------------------------------------------------------------------
// zcode_models & MCP App UI resources
// ---------------------------------------------------------------------------

test('zcode_models list/select/clear enforce strict arguments and build structuredContent cleanly', async () => {
  let pluginSelection = null;
  const controller = createMockController({
    listModels: async () => ({
      source: 'zcode-runtime',
      effectiveDefault: pluginSelection
        ? { source: 'plugin_selection', model: 'deepseek/deepseek-chat', thoughtLevel: pluginSelection.thoughtLevel }
        : { source: 'zcode_default', model: 'deepseek/deepseek-chat', thoughtLevel: null },
      pluginSelection,
      zcodeCurrent: 'deepseek/deepseek-chat',
      zcodeLastUsed: null,
      models: [
        {
          key: 'deepseek/deepseek-chat',
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          label: 'DeepSeek Chat',
          reasoningLevels: ['low', 'high', 'max'],
        },
      ],
    }),
    selectModel: async ({ model, thoughtLevel }) => {
      pluginSelection = {
        model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
        thoughtLevel: thoughtLevel || null,
      };
      return {
        ok: true,
        selected: {
          key: model,
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          thoughtLevel: thoughtLevel || null,
        },
        settingsPath: '/tmp/settings.json',
      };
    },
    clearSelectedModel: () => {
      pluginSelection = null;
      return { ok: true, cleared: true, settingsPath: '/tmp/settings.json' };
    },
  });
  const { server, output } = makeServer(controller);

  // Omitted arguments ({} or undefined) default to list.
  await server.handleMessage(toolCall('zcode_models'));
  const listRes = lastResponse(output);
  assert.match(toolText(listRes), /^Effective default: deepseek\/deepseek-chat \(source: zcode_default\)$/m);
  assert.match(toolText(listRes), /^- deepseek\/deepseek-chat \[deepseek\] \(levels: low, high, max\)$/m);
  assert.equal(listRes.result.structuredContent.action, 'list');

  // Passing model or thoughtLevel without action:"select" (or with action:"clear") is rejected loud.
  for (const badArgs of [
    { model: 'deepseek/deepseek-chat' },
    { action: 'list', model: 'deepseek/deepseek-chat' },
    { action: 'list', thoughtLevel: 'high' },
    { action: 'clear', model: 'deepseek/deepseek-chat' },
    { action: 'clear', thoughtLevel: 'high' },
  ]) {
    const beforeCalls = controller.calls.length;
    await server.handleMessage(toolCall('zcode_models', badArgs));
    const badRes = lastResponse(output);
    assert.equal(badRes.result.isError, true);
    assert.equal(controller.calls.length, beforeCalls, 'rejected list/clear args must not call controller');
  }

  // Select fetches catalog once, trims model/thoughtLevel, and omits settingsPath from structuredContent.
  controller.calls.length = 0;
  await server.handleMessage(
    toolCall('zcode_models', { action: 'select', model: '  deepseek/deepseek-chat  ', thoughtLevel: '  max  ' }),
  );
  assert.equal(controller.calls.filter((c) => c.tool === 'listModels').length, 1);
  const selectCall = controller.calls.find((c) => c.tool === 'selectModel');
  assert.equal(selectCall.options.model, 'deepseek/deepseek-chat');
  assert.equal(selectCall.options.thoughtLevel, 'max');
  assert.ok(selectCall.options.catalog);

  const selRes = lastResponse(output);
  assert.equal(selRes.result.isError, undefined);
  assert.match(toolText(selRes), /^Selected deepseek\/deepseek-chat \(thoughtLevel: max\)\.$/m);
  assert.equal(selRes.result.structuredContent.action, 'select');
  assert.equal(selRes.result.structuredContent.effectiveDefault.model, 'deepseek/deepseek-chat');
  assert.equal(selRes.result.structuredContent.effectiveDefault.thoughtLevel, 'max');
  assert.equal('settingsPath' in selRes.result.structuredContent, false);

  // Clear resets selection and refreshes structuredContent.
  await server.handleMessage(toolCall('zcode_models', { action: 'clear' }));
  const clrRes = lastResponse(output);
  assert.equal(clrRes.result.isError, undefined);
  assert.equal(clrRes.result.structuredContent.action, 'clear');
  assert.equal(clrRes.result.structuredContent.pluginSelection, null);
  assert.equal(clrRes.result.structuredContent.effectiveDefault.source, 'zcode_default');
});

test('zcode_models handles select validation errors, thrown controller errors, invalid saved defaults, and offline clear', async () => {
  const throwingController = createMockController({
    listModels: async () => ({
      source: 'zcode-runtime',
      pluginSelection: { model: { providerId: 'ghost', modelId: 'ghost' }, thoughtLevel: null },
      zcodeCurrent: null,
      zcodeLastUsed: null,
      models: [{ key: 'p/m1', providerId: 'p', modelId: 'm1', label: 'Model 1', reasoningLevels: ['low'] }],
    }),
    selectModel: async () => {
      throw new Error('Unsupported thoughtLevel "turbo" for model "p/m1". Available levels: low.');
    },
  });
  const { server, output } = makeServer(throwingController);

  // Invalid saved selection surfaces warning in list text and structuredContent.
  await server.handleMessage(toolCall('zcode_models', { action: 'list' }));
  const listRes = lastResponse(output);
  assert.equal(listRes.result.structuredContent.effectiveDefault.valid, false);
  assert.match(toolText(listRes), /^Warning: Unknown model "ghost\/ghost"/m);

  // Missing/blank/non-string model or non-string thoughtLevel on select fails before reaching selectModel.
  throwingController.calls.length = 0;
  for (const args of [
    { action: 'select' },
    { action: 'select', model: '   ' },
    { action: 'select', model: 42 },
    { action: 'select', model: 'p/m1', thoughtLevel: 42 },
    { action: 'select', model: 'p/m1', thoughtLevel: ['low'] },
    { action: 'delete' },
  ]) {
    await server.handleMessage(toolCall('zcode_models', args));
    assert.equal(lastResponse(output).result.isError, true);
  }
  assert.equal(throwingController.calls.some((c) => c.tool === 'selectModel'), false);

  // Thrown selectModel error returns isError:true and omits structuredContent so UI catalog is preserved.
  await server.handleMessage(toolCall('zcode_models', { action: 'select', model: 'p/m1', thoughtLevel: 'turbo' }));
  const errRes = lastResponse(output);
  assert.equal(errRes.result.isError, true);
  assert.equal('structuredContent' in errRes.result, false);
  assert.match(toolText(errRes), /Unsupported thoughtLevel "turbo"/);

  // Offline post-clear refresh returns minimal { action: 'clear', ok: true } payload.
  const offlineClear = makeServer(
    createMockController({
      listModels: async () => {
        throw new Error('ZCode runtime is offline');
      },
    }),
  );
  await offlineClear.server.handleMessage(toolCall('zcode_models', { action: 'clear' }));
  const clrRes = lastResponse(offlineClear.output);
  assert.equal(clrRes.result.isError, undefined);
  assert.deepEqual(clrRes.result.structuredContent, { action: 'clear', ok: true });
});

test('MCP App resources/list, resources/templates/list, and resources/read follow SEP-1865 and handle missing bundles', async () => {
  const modelsTool = TOOLS.find((t) => t.name === 'zcode_models');
  assert.equal(modelsTool._meta?.ui?.resourceUri, MODELS_APP_URI);
  assert.deepEqual(modelsTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
    { type: 'aux_pane', title: 'ZCode Models' },
    { type: 'global', title: 'ZCode Models' },
  ]);

  const { server, output } = makeServer();

  await server.handleMessage({ jsonrpc: '2.0', id: 901, method: 'resources/list' });
  const listRes = lastResponse(output);
  assert.deepEqual(listRes.result.resources, RESOURCES);
  assert.equal('_meta' in listRes.result.resources[0], false);

  await server.handleMessage({ jsonrpc: '2.0', id: 902, method: 'resources/templates/list' });
  assert.deepEqual(lastResponse(output).result, { resourceTemplates: [] });

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 903,
    method: 'resources/read',
    params: { uri: MODELS_APP_URI },
  });
  const readRes = lastResponse(output);
  const item = readRes.result.contents[0];
  assert.equal(item.uri, MODELS_APP_URI);
  assert.equal(item.mimeType, MODELS_APP_MIME);
  assert.ok(Buffer.byteLength(item.text, 'utf8') < 10 * 1024 * 1024);
  assert.match(item.text, /ZCode Models/);
  assert.deepEqual(item._meta, { ui: { prefersBorder: false } });

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 904,
    method: 'resources/read',
    params: { uri: 'ui://zcode-coder/does-not-exist.html' },
  });
  assert.equal(lastResponse(output).error.code, -32002);

  const missingPath = path.join(os.tmpdir(), 'zcode-coder-missing-models-app.html');
  assert.throws(() => readModelsAppHtml(missingPath), /MCP App bundle missing/);

  const missingBundleServer = makeServer(createMockController(), { modelsAppHtmlPath: missingPath });
  await missingBundleServer.server.handleMessage({
    jsonrpc: '2.0',
    id: 905,
    method: 'resources/read',
    params: { uri: MODELS_APP_URI },
  });
  const missingErr = lastResponse(missingBundleServer.output);
  assert.equal(missingErr.error.code, -32603);
  assert.match(missingErr.error.message, /MCP App bundle missing/);
});

// ---------------------------------------------------------------------------
// Strict tool argument validation & wiring across all tools
// ---------------------------------------------------------------------------

test('tools/call rejects non-object params.arguments across all tools while accepting omitted arguments', async () => {
  const controller = createMockController();
  const { server, output } = makeServer(controller);

  for (const badArguments of [null, 'not-an-object', ['select'], 123, true]) {
    for (const name of ['zcode_health', 'zcode_models', 'zcode_code', 'zcode_sessions']) {
      await server.handleMessage({
        jsonrpc: '2.0',
        id: nextRequestId++,
        method: 'tools/call',
        params: { name, arguments: badArguments },
      });
      const res = lastResponse(output);
      assert.equal(res.result.isError, true);
      assert.match(toolText(res), /Tool arguments must be a JSON object/);
    }
  }
  assert.equal(controller.calls.length, 0, 'invalid arguments envelope must never reach controller');

  // Unknown or non-string tool name fails safely.
  for (const badName of ['zcode_nope', '', null, 42]) {
    await server.handleMessage({
      jsonrpc: '2.0',
      id: nextRequestId++,
      method: 'tools/call',
      params: { name: badName, arguments: {} },
    });
    const res = lastResponse(output);
    assert.equal(res.result.isError, true);
    assert.match(toolText(res), /Unknown tool/);
  }

  // Omitted arguments (undefined) succeeds on optional-arg tools.
  await server.handleMessage(toolCall('zcode_health'));
  assert.equal(lastResponse(output).result.isError, undefined);
});

test('zcode_code, zcode_sessions, zcode_read, zcode_fork, zcode_wait, and zcode_stop validate optional & required args strictly', async () => {
  const controller = createMockController();
  const { server, output } = makeServer(controller);

  // Required sessionId on session-scoped tools.
  for (const toolName of ['zcode_wait', 'zcode_stop', 'zcode_read', 'zcode_fork']) {
    for (const sessionId of [undefined, null, 123, '', '   ']) {
      await server.handleMessage(toolCall(toolName, sessionId === undefined ? {} : { sessionId }));
      assert.equal(lastResponse(output).result.isError, true);
      assert.match(toolText(lastResponse(output)), /sessionId is required and must be a non-empty string/);
    }
  }

  // zcode_code rejects missing/blank/non-string prompt & cwd, non-string/blank optional strings, and invalid modes (including "", 0, false).
  for (const badCodeArgs of [
    { cwd: '/tmp' },
    { prompt: '   ', cwd: '/tmp' },
    { prompt: 123, cwd: '/tmp' },
    { prompt: 'ok', cwd: '' },
    { prompt: 'ok', cwd: 42 },
    { prompt: 'ok', cwd: '/tmp', sessionId: 123 },
    { prompt: 'ok', cwd: '/tmp', sessionId: '   ' },
    { prompt: 'ok', cwd: '/tmp', model: 123 },
    { prompt: 'ok', cwd: '/tmp', model: '   ' },
    { prompt: 'ok', cwd: '/tmp', thoughtLevel: 123 },
    { prompt: 'ok', cwd: '/tmp', thoughtLevel: '   ' },
    { prompt: 'ok', cwd: '/tmp', mode: '' },
    { prompt: 'ok', cwd: '/tmp', mode: 0 },
    { prompt: 'ok', cwd: '/tmp', mode: false },
    { prompt: 'ok', cwd: '/tmp', mode: 'auto' },
  ]) {
    await server.handleMessage(toolCall('zcode_code', badCodeArgs));
    assert.equal(lastResponse(output).result.isError, true);
  }

  // zcode_sessions & zcode_read reject non-string or blank cwd when provided.
  for (const badCwd of [123, '', '   ', {}]) {
    await server.handleMessage(toolCall('zcode_sessions', { cwd: badCwd }));
    assert.equal(lastResponse(output).result.isError, true);
    await server.handleMessage(toolCall('zcode_read', { sessionId: 'sess_1', cwd: badCwd }));
    assert.equal(lastResponse(output).result.isError, true);
  }

  // zcode_fork rejects non-string/blank targets AND mutually exclusive messageId + checkpointId.
  for (const badFork of [
    { sessionId: 'sess_1', messageId: 123 },
    { sessionId: 'sess_1', messageId: '   ' },
    { sessionId: 'sess_1', checkpointId: false },
    { sessionId: 'sess_1', checkpointId: '   ' },
    { sessionId: 'sess_1', messageId: 'm1', checkpointId: 'cp1' },
  ]) {
    await server.handleMessage(toolCall('zcode_fork', badFork));
    assert.equal(lastResponse(output).result.isError, true);
  }

  assert.equal(controller.calls.length, 0, 'all invalid tool inputs must be rejected before calling controller');
});

test('valid tool calls trim strings, clamp numeric bounds, forward AbortSignals, and wire all 8 tools', async () => {
  const controller = createMockController({ runTask: () => running() });
  const { server, output } = makeServer(controller);

  await server.handleMessage(
    toolCall('zcode_code', {
      prompt: 'implement feature',
      cwd: '/tmp/project',
      sessionId: '  sess_prev  ',
      model: '  deepseek/deepseek-chat  ',
      thoughtLevel: '  high  ',
    }),
  );
  const firstRun = controller.calls.find((c) => c.tool === 'runTask');
  assert.equal(firstRun.options.sessionId, 'sess_prev');
  assert.equal(firstRun.options.model, 'deepseek/deepseek-chat');
  assert.equal(firstRun.options.thoughtLevel, 'high');
  assert.equal(firstRun.options.mode, 'guarded');
  assert.equal(firstRun.options.waitMs, 120000);
  assert.match(toolText(lastResponse(output)), /^Turn is still running;/);

  await server.handleMessage(toolCall('zcode_wait', { sessionId: '  sess_run  ', waitSeconds: 45 }));
  const waitCall = controller.calls.find((c) => c.tool === 'waitForTurn');
  assert.equal(waitCall.sessionId, 'sess_run');
  assert.equal(waitCall.options.waitMs, 45000);

  // Numeric clamping across waitSeconds, limit, and messageLimit.
  await server.handleMessage(toolCall('zcode_code', { prompt: 'a', cwd: '/tmp', waitSeconds: Number.NaN }));
  await server.handleMessage(toolCall('zcode_code', { prompt: 'b', cwd: '/tmp', waitSeconds: -99 }));
  await server.handleMessage(toolCall('zcode_code', { prompt: 'c', cwd: '/tmp', waitSeconds: 9999 }));
  assert.deepEqual(
    controller.calls.filter((c) => c.tool === 'runTask').slice(1).map((c) => c.options.waitMs),
    [120000, 5000, 150000],
  );

  await server.handleMessage(toolCall('zcode_sessions', { cwd: '  /tmp/project  ', limit: Number.NaN }));
  await server.handleMessage(toolCall('zcode_sessions', { limit: -3 }));
  await server.handleMessage(toolCall('zcode_sessions', { limit: 999 }));
  const sessionCalls = controller.calls.filter((c) => c.tool === 'listSessions');
  assert.equal(sessionCalls[0].options.cwd, '/tmp/project');
  assert.deepEqual(sessionCalls.map((c) => c.options.limit), [15, 1, 50]);

  await server.handleMessage(toolCall('zcode_read', { sessionId: '  sess_trimmed  ', messageLimit: Number.NaN }));
  await server.handleMessage(toolCall('zcode_read', { sessionId: 's', messageLimit: -7 }));
  await server.handleMessage(toolCall('zcode_read', { sessionId: 's', messageLimit: 1000 }));
  const readCalls = controller.calls.filter((c) => c.tool === 'readSession');
  assert.equal(readCalls[0].options.sessionId, 'sess_trimmed');
  assert.deepEqual(readCalls.map((c) => c.options.messageLimit), [15, 1, 50]);

  await server.handleMessage(toolCall('zcode_fork', { sessionId: 'sess_1', messageId: '  m42  ' }));
  assert.equal(controller.calls.find((c) => c.tool === 'forkSession').options.messageId, 'm42');

  await server.handleMessage(toolCall('zcode_stop', { sessionId: 'sess_run' }));
  assert.match(toolText(lastResponse(output)), /Status: stopped/);

  for (const call of controller.calls) {
    if (call.options) assert.ok(call.options.signal instanceof AbortSignal);
  }
});

test('zcode_read uses capHeadTail so oversized transcripts preserve both session metadata and newest messages', async () => {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    messageId: `m_${i + 1}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `msg-${i + 1}: ${'x'.repeat(1200)}${i === 19 ? ' LATEST_MESSAGE_TAIL_MARKER' : ''}`,
  }));
  const controller = createMockController({
    readSession: () => ({
      sessionId: 'sess_big_transcript',
      status: 'idle',
      contextUsed: 42000,
      messageCount: 20,
      messages,
    }),
  });
  const { server, output } = makeServer(controller);

  await server.handleMessage(toolCall('zcode_read', { sessionId: 'sess_big_transcript' }));
  const text = toolText(lastResponse(output));
  assert.ok(text.length <= MAX_OUTPUT_CHARS);
  assert.match(text, /"sessionId": "sess_big_transcript"/);
  assert.match(text, /"contextUsed": 42000/);
  assert.match(text, /\[\.\.\. truncated \d+ chars \.\.\.\]/);
  assert.match(text, /LATEST_MESSAGE_TAIL_MARKER/, 'the newest message at the end of zcode_read must survive');
});

// ---------------------------------------------------------------------------
// Cancellation, numeric vs string ID isolation & duplicate ID protection
// ---------------------------------------------------------------------------

test('notifications/cancelled isolates numeric id 1 from string id "1" and rejects duplicate in-flight IDs', async () => {
  const gates = new Map();
  const signals = new Map();
  const controller = createMockController({
    runTask: ({ prompt, signal }) => {
      const gate = makeDeferred();
      gates.set(prompt, gate);
      signals.set(prompt, signal);
      signal.addEventListener('abort', () => gate.resolve(cancelled()), { once: true });
      return gate.promise;
    },
  });
  const { server, output } = makeServer(controller);

  const pendingNum = server.handleMessage(toolCall('zcode_code', { prompt: 'num-req', cwd: '/tmp' }, 1));
  const pendingStr = server.handleMessage(toolCall('zcode_code', { prompt: 'str-req', cwd: '/tmp' }, '1'));

  assert.equal(signals.get('num-req').aborted, false);
  assert.equal(signals.get('str-req').aborted, false);

  // Duplicate in-flight numeric ID 1 is rejected with -32600 without disturbing the running call.
  await server.handleMessage(toolCall('zcode_code', { prompt: 'dup-req', cwd: '/tmp' }, 1));
  const dupRes = lastResponse(output);
  assert.equal(dupRes.id, 1);
  assert.equal(dupRes.error.code, -32600);
  assert.equal(signals.get('num-req').aborted, false);

  // Cancelling numeric requestId: 1 aborts ONLY id 1; string id "1" keeps running and replies normally.
  output.lines.length = 0;
  await server.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 1 },
  });
  assert.equal(signals.get('num-req').aborted, true);
  assert.equal(signals.get('str-req').aborted, false);

  gates.get('str-req').resolve(completed({ response: 'string-id-survived' }));
  await Promise.all([pendingNum, pendingStr]);

  const replies = parseLines(output);
  assert.equal(replies.length, 1, 'cancelled numeric id 1 must be suppressed while string id "1" replies');
  assert.equal(replies[0].id, '1');
  assert.match(toolText(replies[0]), /string-id-survived/);
});

// ---------------------------------------------------------------------------
// parseCliArgs & McpStdioServer options.dataDir forwarding
// ---------------------------------------------------------------------------

test('parseCliArgs parses --data-dir forms cleanly and McpStdioServer forwards options.dataDir to ZCodeController', () => {
  assert.deepEqual(parseCliArgs([]), { dataDir: null });
  assert.deepEqual(parseCliArgs(undefined), { dataDir: null });
  assert.deepEqual(parseCliArgs(['--data-dir=']), { dataDir: null });
  assert.deepEqual(parseCliArgs(['--data-dir', '   ']), { dataDir: null });
  assert.deepEqual(parseCliArgs(['--data-dir', '--other-flag']), { dataDir: null });
  assert.deepEqual(parseCliArgs(['--data-dir=/tmp/zc-data']), { dataDir: '/tmp/zc-data' });
  assert.deepEqual(parseCliArgs(['--data-dir', '/tmp/zc-data']), { dataDir: '/tmp/zc-data' });
  assert.deepEqual(parseCliArgs(['--other-flag', '--data-dir=C:\\data dir\\zc']), { dataDir: 'C:\\data dir\\zc' });
  assert.deepEqual(parseCliArgs(['--data-dir=/tmp/first', '--data-dir=/tmp/second']), { dataDir: '/tmp/second' });

  const customDir = path.join(os.tmpdir(), 'zcode-mcp-test-datadir');
  const withExplicitDir = new McpStdioServer({ dataDir: customDir, output: createOutput() });
  assert.equal(withExplicitDir.controller.dataDir, path.resolve(customDir));
  withExplicitDir.controller.dispose();

  // Unexpanded ${PLUGIN_DATA} is normalized by ZCodeController.resolvePluginDataDir.
  const withPlaceholder = new McpStdioServer({ dataDir: '${PLUGIN_DATA}', output: createOutput() });
  assert.equal(withPlaceholder.controller.dataDir.includes('${PLUGIN_DATA}'), false);
  withPlaceholder.controller.dispose();
});

// ---------------------------------------------------------------------------
// Real NDJSON stdio transport (start, CRLF, -32700, EPIPE, flushOutput, shutdown)
// ---------------------------------------------------------------------------

test('McpStdioServer.start() processes NDJSON/CRLF, handles -32700 parse errors, drains on EOF, and leaks zero listeners', async () => {
  const gate = makeDeferred();
  const controller = createMockController({
    health: async ({ signal }) => {
      const value = await gate.promise;
      assert.equal(signal.aborted, false);
      return value;
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  let rawStdout = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    rawStdout += chunk;
  });

  const sigintBefore = process.listenerCount('SIGINT');
  const sigtermBefore = process.listenerCount('SIGTERM');

  const server = new McpStdioServer({ controller, input, output });
  server.start();
  assert.equal(process.listenerCount('SIGINT'), sigintBefore + 1);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore + 1);

  const rlClosed = new Promise((resolve) => server.rl.once('close', resolve));

  // Blank lines, CRLF frames, malformed JSON (-32700), and an in-flight request followed by stdin EOF.
  input.write('\r\n   \n');
  input.write('{not valid json\r\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'ping' })}\r\n`);
  input.write(`${JSON.stringify(toolCall('zcode_health', {}, 102))}\n`);
  input.end();

  await rlClosed;
  assert.ok(server.shutdownPromise, 'stdin EOF must initiate graceful shutdown');
  assert.equal(server.closed, false, 'server must stay open while in-flight request drains within grace window');

  // Resolve the in-flight health call deterministically while shutdown({ abortInFlight: false }) awaits it.
  gate.resolve({ ok: true, zcodeVersion: '0.17.1' });
  await server.shutdownPromise;

  const frames = rawStdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].id, null);
  assert.equal(frames[0].error.code, -32700);
  assert.deepEqual(frames[1], { jsonrpc: '2.0', id: 101, result: {} });
  assert.equal(frames[2].id, 102);
  assert.match(frames[2].result.content[0].text, /0\.17\.1/);

  assert.equal(controller.disposeCount, 1, 'controller.dispose() must run exactly once');
  assert.equal(process.listenerCount('SIGINT'), sigintBefore, 'SIGINT listener must be removed on shutdown');
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore, 'SIGTERM listener must be removed on shutdown');

  // Calling start() after shutdown is a safe no-op.
  server.start();
  assert.equal(server.rl, null);
});

test('start() + shutdown({ abortInFlight: true }) aborts in-flight calls without rl.close() re-entrancy', async () => {
  let sawAbort = false;
  const controller = createMockController({
    health: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            sawAbort = true;
            resolve({ ok: false, error: 'aborted' });
          },
          { once: true },
        );
      }),
  });
  const input = new PassThrough();
  const output = createOutput();
  const server = new McpStdioServer({ controller, input, output });
  server.start();

  input.write(`${JSON.stringify(toolCall('zcode_health', {}, 201))}\n`);
  await new Promise((r) => setImmediate(r));

  await server.shutdown({ abortInFlight: true });
  assert.equal(sawAbort, true);
  assert.equal(output.lines.length, 0, 'aborted in-flight request must not emit a reply');
  assert.equal(controller.disposeCount, 1, 'rl.close() inside shutdown must not double-dispose controller');
});

test('output EPIPE error suppresses further writes without crashing and flushOutput drains buffered streams', async () => {
  const controller = createMockController();
  const input = new PassThrough();
  const output = createOutput();
  output.writableLength = 16; // Exercise non-empty writableLength callback branch in flushOutput()

  const server = new McpStdioServer({ controller, input, output });
  server.start();

  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  assert.doesNotThrow(() => output.emit('error', epipe));
  assert.equal(server.closed, true);
  assert.equal(server.sendResult(1, {}), false);

  await server.shutdown({ abortInFlight: true });
  assert.equal(output.listenerCount('error'), 0, 'stream error listener must be detached after shutdown');
});
