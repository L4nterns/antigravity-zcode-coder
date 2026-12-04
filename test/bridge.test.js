'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridgeExports = require('../bin/zcode-bridge.js');
const {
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
} = bridgeExports;

// ---------------------------------------------------------------------------
// Helpers & realistic ZCode 0.17.1 mock
// ---------------------------------------------------------------------------

const tempDirs = [];

function makeTempDir(prefix = 'zc-bridge-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function realTempDir(dir) {
  return fs.realpathSync(dir);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function fakeSpec(personalConfigFile = null, builtinConfigFile = null, extra = {}) {
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    source: 'test',
    entrypoint: 'zcode-test',
    resourcesDir: null,
    builtinConfigFile,
    personalConfigFile,
    command: 'zcode-test',
    baseArgs: [],
    env: {},
    ...extra,
  };
}

/**
 * Stand-in for ZCodeRpcClient matching ZCode 0.17.1's strict protocol shapes:
 *  - `session/create` returns `{ session: { sessionId }, settings }`
 *  - `session/resume` rejects unrecognized `mode` and returns `{ session: { sessionId }, settings }`
 *  - `session/send` requires string `inputId` and returns `{ sessionId, accepted: true, stateRevision }`
 *  - raw notifications carry `{ method: 'session/event', params }` without `jsonrpc`
 */
class MockRpcClient {
  constructor() {
    this.calls = [];
    this.listeners = new Set();
    this.permissionHandlers = new Map();
    this.userInputHandlers = new Map();
    this.closed = false;
    this.callImpl = null;
    this.lastInputId = null;
  }

  isAlive() {
    return !this.closed;
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setSessionPermissionHandler(sessionId, handler) {
    this.permissionHandlers.set(sessionId, handler);
    return () => {
      if (this.permissionHandlers.get(sessionId) === handler) {
        this.permissionHandlers.delete(sessionId);
      }
    };
  }

  setSessionUserInputHandler(sessionId, handler) {
    this.userInputHandlers.set(sessionId, handler);
    return () => {
      if (this.userInputHandlers.get(sessionId) === handler) {
        this.userInputHandlers.delete(sessionId);
      }
    };
  }

  emit(params) {
    for (const fn of [...this.listeners]) {
      fn({ method: 'session/event', params });
    }
  }

  permission(sessionId, params) {
    const handler = this.permissionHandlers.get(sessionId);
    return handler
      ? handler({ sessionId, ...params })
      : { decision: 'deny', reason: 'No active host permission policy registered for this session.' };
  }

  async call(method, params, timeoutMs, signal) {
    this.calls.push({ method, params, timeoutMs, signal });
    if (method === 'session/resume') {
      assert.equal(
        Object.prototype.hasOwnProperty.call(params || {}, 'mode'),
        false,
        'ZCode strict Fln schema forbids passing "mode" to session/resume',
      );
    }
    if (method === 'session/send') {
      assert.equal(typeof params?.inputId, 'string', 'session/send must carry an inputId');
      assert.ok(params.inputId.length > 0);
      this.lastInputId = params.inputId;
    }

    if (this.callImpl) return this.callImpl(method, params, signal, this);

    switch (method) {
      case 'session/create':
        return { session: { sessionId: 'sess_new' } };
      case 'session/resume':
        return { session: { sessionId: params.sessionId } };
      case 'session/send':
        return { sessionId: params.sessionId, accepted: true, stateRevision: 1 };
      case 'session/close':
        return { closed: true };
      case 'session/lifecycle/ensureReady':
      case 'session/setMode':
      case 'session/setModel':
      case 'session/setThoughtLevel':
      case 'session/subscribe':
      case 'session/stop':
        return {};
      default:
        return {};
    }
  }

  close() {
    this.closed = true;
  }
}

function makeController(rpc, extra = {}) {
  return new ZCodeController({
    rpcClient: rpc,
    spec: fakeSpec(),
    idleReapMs: 0,
    stopWaitMs: 20,
    dataDir: makeTempDir('zc-data-'),
    ...extra,
  });
}

async function withEnv(vars, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Realistic ZCode 0.17.1 full session snapshot (`session/create` or `session/resume`). */
function runtimeModelsSnapshot(sessionId = 'sess_catalog') {
  return {
    session: { sessionId },
    settings: {
      model: {
        current: {
          providerId: 'zai',
          modelId: 'glm-4.6',
          options: { reasoningLevel: 'enabled' },
        },
        lastUsed: {
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
        },
        available: [
          {
            ref: { providerId: 'zai', modelId: 'glm-4.6' },
            label: 'GLM-4.6',
            providerLabel: 'Z.AI',
            contextWindow: 200000,
            reasoning: {
              levels: [{ value: 'disabled' }, { value: 'enabled' }],
              defaultLevel: 'enabled',
            },
          },
          {
            ref: { providerId: 'deepseek', modelId: 'deepseek-chat' },
            label: 'DeepSeek Chat',
            providerLabel: 'DeepSeek',
            contextWindow: 128000,
            reasoning: {
              levels: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
              defaultLevel: 'high',
            },
          },
        ],
      },
    },
  };
}

function makeRuntimeCatalogRpc({ existingSession = true } = {}) {
  const rpc = new MockRpcClient();
  rpc.callImpl = (method, params) => {
    switch (method) {
      case 'session/list':
        return Promise.resolve({
          sessions: existingSession ? [{ sessionId: 'sess_catalog' }] : [],
        });
      case 'session/read':
        // Real ZCode 0.17.1 `session/read` sets `modelAvailability: "current"` (1 model only).
        // `listModels()` must never rely on `session/read`.
        return Promise.resolve({
          session: { sessionId: params.sessionId },
          settings: {
            model: {
              available: [runtimeModelsSnapshot().settings.model.available[0]],
            },
          },
        });
      case 'session/resume':
        return Promise.resolve(runtimeModelsSnapshot(params.sessionId));
      case 'session/create':
        return Promise.resolve(
          runtimeModelsSnapshot(params?.persistence === 'deferred' ? 'sess_ephemeral' : 'sess_new'),
        );
      case 'session/close':
        return Promise.resolve({ closed: true });
      case 'session/send':
        return Promise.resolve({ sessionId: params.sessionId, accepted: true, stateRevision: 1 });
      default:
        return Promise.resolve({});
    }
  };
  return rpc;
}

function setModelCalls(rpc) {
  return rpc.calls.filter((c) => c.method === 'session/setModel');
}

function completeTurn(rpc, sessionId, turnId = 'turn_1', extraPayload = {}) {
  rpc.emit({
    sessionId,
    turnId,
    type: 'turn.completed',
    payload: {
      response: 'ok',
      resultType: 'success',
      ...(rpc.lastInputId ? { inputId: rpc.lastInputId } : {}),
      ...extraPayload,
    },
  });
}

function writeBuiltinConfig(dir, { includeAccess = true } = {}) {
  const file = path.join(dir, 'zcode-builtin.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      revision: 44,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: 'account:zai-individual-coding-plan',
              providerName: 'Z.AI Individual Coding Plan',
              config: {
                builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
                ...(includeAccess
                  ? { access: { type: 'zhipu-account', accountType: 'zai', mode: 'individual-coding-plan' } }
                  : {}),
              },
            },
            {
              providerId: 'account:zai-team-coding-plan',
              providerName: 'Z.AI Team Coding Plan',
              config: {
                builtinModelIds: ['GLM-5.3'],
                ...(includeAccess
                  ? { access: { type: 'zhipu-account', accountType: 'zai', mode: 'team-coding-plan' } }
                  : {}),
              },
            },
          ],
        },
        modelConfigRules: {
          builtinProviderModelRules: [
            {
              providerId: 'account:zai-individual-coding-plan',
              modelId: 'GLM-5.3',
              config: { enabled: true },
            },
            {
              providerId: 'account:zai-individual-coding-plan',
              modelId: 'GLM-5.3-Flash',
              config: { enabled: true },
            },
            {
              providerId: 'account:zai-team-coding-plan',
              modelId: 'GLM-5.3',
              config: { enabled: true },
            },
          ],
        },
      },
    }),
  );
  return file;
}

function writeProviderConfig(dir) {
  const file = path.join(dir, 'provider_config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: 'prov-a',
              providerName: 'Provider A',
              config: {
                access: { type: 'api-key', apiKey: 'sk-test-valid-1234' },
                modelOrder: ['model-a'],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            {
              providerId: 'prov-a',
              modelId: 'model-a',
              config: {
                enabled: true,
                properties: { contextWindow: 4096 },
                optionSpecs: { reasoningLevel: { values: ['low', 'medium', 'high'] } },
              },
            },
          ],
          manualProviderModelRules: [],
        },
      },
    }),
  );
  return file;
}

test.after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ---------------------------------------------------------------------------
// Module export surface (1.0.0 clean-slate contract)
// ---------------------------------------------------------------------------

test('zcode-bridge exports the exact 1.0.0 contract and omits removed shims/constants', () => {
  for (const required of [
    'ZCodeController',
    'ZCodeRpcClient',
    'buildModelsCatalogView',
    'normalizeResponseText',
    'redactSensitive',
    'truncateHeadTail',
    'clampInt',
    'slicePrefix',
    'sliceSuffix',
    'sanitizeWellFormed',
    'ALLOWED_MODES',
  ]) {
    assert.ok(required in bridgeExports, `missing required export: ${required}`);
  }

  for (const removed of [
    'reconcileContextWindows',
    'killProcessTree',
    'RUNTIME_PREFS',
    'DEFAULT_WAIT_MS',
    'MAX_WAIT_MS',
    'IDLE_REAP_MS',
    'MAX_DENIES_PER_TURN',
  ]) {
    assert.equal(removed in bridgeExports, false, `dead/legacy symbol must not be exported: ${removed}`);
  }
});

// ---------------------------------------------------------------------------
// Surrogate-safe UTF-16 helpers & truncateHeadTail
// ---------------------------------------------------------------------------

test('slicePrefix and sliceSuffix never split UTF-16 surrogate pairs across cut points', () => {
  const rocket = '🚀'; // \uD83D\uDE80 (length 2)
  const text = `ab${rocket}cd`; // indices: 0='a', 1='b', 2=high, 3=low, 4='c', 5='d'

  assert.equal(slicePrefix(text, 0), '');
  assert.equal(slicePrefix(text, -5), '');
  assert.equal(slicePrefix(text, 2), 'ab');
  assert.equal(slicePrefix(text, 3), 'ab', 'cutting inside a pair backs off by 1 code unit');
  assert.equal(slicePrefix(text, 4), `ab${rocket}`);
  assert.equal(slicePrefix(text, 99), text);

  assert.equal(sliceSuffix(text, 0), '');
  assert.equal(sliceSuffix(text, 2), 'cd');
  assert.equal(sliceSuffix(text, 3), 'cd', 'cutting inside a pair advances by 1 code unit');
  assert.equal(sliceSuffix(text, 4), `${rocket}cd`);
  assert.equal(sliceSuffix(text, 99), text);
});

test('sanitizeWellFormed replaces lone surrogates while keeping valid astral characters', () => {
  const valid = 'hello 🚀 𠀀 world';
  assert.equal(sanitizeWellFormed(valid), valid);
  assert.equal(sanitizeWellFormed(''), '');
  assert.equal(sanitizeWellFormed(null), '');

  const loneHigh = 'a\ud83db';
  const loneLow = 'a\ude80b';
  const reversed = '\ude80\ud83d';
  assert.equal(sanitizeWellFormed(loneHigh), 'a\uFFFDb');
  assert.equal(sanitizeWellFormed(loneLow), 'a\uFFFDb');
  assert.equal(sanitizeWellFormed(reversed), '\uFFFD\uFFFD');

  // Verify the pure JS fallback path (for Node 18 where String.prototype.toWellFormed is absent).
  const original = String.prototype.toWellFormed;
  String.prototype.toWellFormed = undefined;
  try {
    assert.equal(sanitizeWellFormed(valid), valid);
    assert.equal(sanitizeWellFormed(loneHigh), 'a\uFFFDb');
    assert.equal(sanitizeWellFormed(loneLow), 'a\uFFFDb');
    assert.equal(sanitizeWellFormed(`${'\ud83d\ude80'}x\ud83d`), '🚀x\uFFFD');
  } finally {
    String.prototype.toWellFormed = original;
  }
});

test('truncateHeadTail respects budget and never produces lone surrogates on astral text', () => {
  assert.equal(truncateHeadTail('short', 100, 10), 'short');

  const emojiStream = `${'🚀'.repeat(80)}FINAL-END`;
  for (const limit of [45, 46, 60, 61, 80, 81, 120]) {
    for (const head of [5, 6, 15, 16, 25]) {
      const out = truncateHeadTail(emojiStream, limit, head);
      assert.ok(out.length <= limit, `limit=${limit} head=${head}: got ${out.length}`);
      assert.equal(sanitizeWellFormed(out), out, `lone surrogate produced at limit=${limit} head=${head}`);
      if (limit - head >= 40) {
        assert.ok(out.endsWith('FINAL-END'), `tail must survive at limit=${limit} head=${head}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Path helpers, validateCwd, ZCODE_ALLOWED_ROOTS, & workspace filters
// ---------------------------------------------------------------------------

test('isPathInside handles allowRoot, sibling-prefix traps, and platform casing/roots', () => {
  const base = path.resolve(makeTempDir('zc-inside-'), 'repo');
  const child = path.join(base, 'src', 'index.js');
  const siblingTrap = `${base}-evil`;

  assert.equal(isPathInside(base, base, { allowRoot: false }), false);
  assert.equal(isPathInside(base, base, { allowRoot: true }), true);
  assert.equal(isPathInside(child, base), true);
  assert.equal(isPathInside(siblingTrap, base, { allowRoot: true }), false);
  assert.equal(isPathInside('', base), false);
  assert.equal(isPathInside(child, ''), false);

  if (process.platform === 'win32') {
    assert.equal(isPathInside('c:\\Work\\Repo\\sub', 'C:\\WORK\\repo'), true);
    assert.equal(isPathInside('D:\\Work\\Repo\\sub', 'C:\\Work\\Repo'), false);
    assert.equal(isPathInside('\\\\server\\share\\proj\\a', '\\\\SERVER\\SHARE\\proj'), true);
    assert.equal(isPathInside('\\\\server\\share2\\proj\\a', '\\\\server\\share'), false);
  }
});

test('validateCwd accepts normal directories and rejects roots, home, system dirs, relative, and missing paths', (t) => {
  const dir = makeTempDir();
  const sub = path.join(dir, 'project');
  fs.mkdirSync(sub);
  assert.equal(validateCwd(sub), realTempDir(sub));

  const root = path.parse(process.cwd()).root;
  assert.throws(() => validateCwd(root), /filesystem root|system directory/i);
  assert.throws(() => validateCwd(os.homedir()), /home directory/i);

  const sysDir = process.platform === 'win32' ? process.env.SystemRoot || 'C:\\Windows' : '/etc';
  assert.throws(() => validateCwd(sysDir), /system directory/i);

  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  assert.throws(() => validateCwd(file), /does not exist or is not a directory/i);
  assert.throws(() => validateCwd(path.join(dir, 'missing')), /does not exist or is not a directory/i);
  assert.throws(() => validateCwd(''), /cwd is required/i);
  assert.throws(() => validateCwd('relative/project'), /absolute path/i);
  assert.throws(() => validateCwd('./project'), /absolute path/i);

  const nestedSys =
    process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
      : ['/etc/ssl', '/etc/alternatives', '/etc/default'].find((c) => fs.existsSync(c));
  if (nestedSys && fs.existsSync(nestedSys)) {
    assert.throws(() => validateCwd(nestedSys), /system directory/i);
  } else {
    t.diagnostic('no nested system directory checked');
  }
});

test('validateCwd canonicalizes ZCODE_ALLOWED_ROOTS via realpathSync (junction/symlink & sibling-trap safe)', async () => {
  const realBase = makeTempDir('zc-real-root-');
  const inside = path.join(realBase, 'app');
  fs.mkdirSync(inside);
  const sibling = `${realBase}-sibling`;
  fs.mkdirSync(sibling);
  tempDirs.push(sibling);

  const aliasParent = makeTempDir('zc-link-parent-');
  const aliasRoot = path.join(aliasParent, 'linked-root');
  fs.symlinkSync(realBase, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');

  await withEnv({ ZCODE_ALLOWED_ROOTS: aliasRoot }, () => {
    assert.equal(validateCwd(inside), realTempDir(inside));
    assert.equal(validateCwd(path.join(aliasRoot, 'app')), realTempDir(inside));
    assert.throws(() => validateCwd(sibling), /outside ZCODE_ALLOWED_ROOTS/i);
  });
});

test('listSessions and readSession reject relative cwd and enforce ZCODE_ALLOWED_ROOTS', async () => {
  const allowed = makeTempDir('zc-sess-allowed-');
  const outside = makeTempDir('zc-sess-outside-');
  const rpc = new MockRpcClient();
  rpc.callImpl = (method) => {
    if (method === 'session/list') return Promise.resolve({ sessions: [] });
    if (method === 'session/read') return Promise.resolve({ messages: [] });
    return Promise.resolve({});
  };
  const controller = makeController(rpc);

  try {
    await assert.rejects(() => controller.listSessions({ cwd: './relative' }), /absolute path/i);
    await assert.rejects(() => controller.readSession({ sessionId: 'sess_1', cwd: 'relative' }), /absolute path/i);

    await withEnv({ ZCODE_ALLOWED_ROOTS: allowed }, async () => {
      await controller.listSessions({ cwd: allowed });
      await controller.readSession({ sessionId: 'sess_1', cwd: allowed });
      await assert.rejects(() => controller.listSessions({ cwd: outside }), /outside ZCODE_ALLOWED_ROOTS/i);
      await assert.rejects(
        () => controller.readSession({ sessionId: 'sess_1', cwd: outside }),
        /outside ZCODE_ALLOWED_ROOTS/i,
      );
    });
  } finally {
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------
// Plugin data dir & atomic settings persistence
// ---------------------------------------------------------------------------

test('resolvePluginDataDir ignores unexpanded ${...} placeholders in explicit arg and env', async () => {
  const validDir = makeTempDir('zc-datadir-');
  await withEnv({ ZCODE_CODER_DATA_DIR: '${PLUGIN_DATA}' }, () => {
    const fallback = resolvePluginDataDir('${PLUGIN_DATA}/sub');
    assert.ok(!fallback.includes('${'), `placeholder leaked into path: ${fallback}`);
    assert.equal(resolvePluginDataDir(validDir), path.resolve(validDir));
  });
});

test('plugin settings round-trip atomically, retry transient Windows rename errors, and clear idempotently', () => {
  const nested = path.join(makeTempDir('zc-settings-'), 'nested', 'deep');
  assert.equal(readPluginSettings(nested), null);

  const settings = {
    model: { providerId: 'zai', modelId: 'glm-4.6' },
    thoughtLevel: 'enabled',
    updatedAt: '2026-01-02T03:04:05.000Z',
  };
  const file = writePluginSettings(nested, settings);
  assert.equal(file, path.join(nested, 'settings.json'));
  assert.deepEqual(readPluginSettings(nested), settings);
  assert.deepEqual(fs.readdirSync(nested), ['settings.json']);

  if (process.platform === 'win32') {
    const origRename = fs.renameSync;
    let attempts = 0;
    fs.renameSync = (src, dest) => {
      attempts++;
      if (attempts < 3) {
        const err = new Error('transient lock');
        err.code = 'EPERM';
        throw err;
      }
      return origRename(src, dest);
    };
    try {
      writePluginSettings(nested, { model: { providerId: 'p', modelId: 'm' }, thoughtLevel: null });
      assert.equal(attempts, 3, 'writePluginSettings must retry transient EPERM on Windows');
      assert.equal(readPluginSettings(nested).model.providerId, 'p');
      assert.deepEqual(fs.readdirSync(nested), ['settings.json']);
    } finally {
      fs.renameSync = origRename;
    }
  }

  fs.writeFileSync(path.join(nested, 'settings.json'), '{ invalid json');
  assert.equal(readPluginSettings(nested), null);
  fs.writeFileSync(path.join(nested, 'settings.json'), JSON.stringify([1, 2]));
  assert.equal(readPluginSettings(nested), null);

  clearPluginSettings(nested);
  assert.equal(fs.existsSync(path.join(nested, 'settings.json')), false);
  assert.doesNotThrow(() => clearPluginSettings(nested));
});

// ---------------------------------------------------------------------------
// Permissions, user-input summaries, & redaction
// ---------------------------------------------------------------------------

test('evaluatePermission enforces guarded/plan/yolo, includes reason, and redacts secrets', () => {
  const params = {
    toolName: 'Bash',
    reason: 'writes outside workspace',
    input: { command: 'curl https://x?token=supersecret sk-abc123456' },
  };
  for (const mode of ['guarded', 'plan']) {
    const res = evaluatePermission(params, mode);
    assert.equal(res.decision, 'deny');
    assert.equal(res.toolName, 'Bash');
    assert.match(res.reason, new RegExp(mode));
    assert.match(res.summary, /writes outside workspace/);
    assert.ok(!res.summary.includes('supersecret'));
    assert.ok(!res.summary.includes('sk-abc123456'));
    assert.match(res.summary, /<REDACTED>/);
  }

  assert.equal(evaluatePermission(params, 'yolo').decision, 'allow');
  assert.equal(evaluatePermission(undefined, 'guarded').toolName, 'unknown');

  for (const badMode of ['invalid', 'auto', undefined, null]) {
    assert.throws(() => evaluatePermission({ toolName: 'Bash' }, badMode), /Invalid permission mode/i);
  }
  assert.deepEqual([...ALLOWED_MODES].sort(), ['guarded', 'plan', 'yolo']);
});

test('redactSensitive masks credentials without mangling prose "token:" syntax errors', () => {
  const input =
    'Authorization: Bearer abc.def Authorization: Basic dXNlcjpwYXNz== token=xyz api_key=KEY123 password: hunter2 sk-live-abcdef123456 secret=s3cr3t';
  const out = redactSensitive(input);
  for (const secret of ['abc.def', 'dXNlcjpwYXNz==', 'xyz', 'KEY123', 'hunter2', 'sk-live-abcdef123456', 's3cr3t']) {
    assert.ok(!out.includes(secret), `expected ${secret} to be redacted, got: ${out}`);
  }
  assert.equal(redactSensitive(null), '');
  assert.equal(redactSensitive(undefined), '');

  const syntaxErr = 'SyntaxError: Unexpected token: } while parsing; Use token: JWT or cookie?';
  assert.equal(redactSensitive(syntaxErr), syntaxErr);
  assert.equal(redactSensitive('access_token: secret123'), 'access_token: <REDACTED>');
});

test('normalizeResponseText and clampInt handle edge inputs safely', () => {
  assert.equal(normalizeResponseText('hello'), 'hello');
  assert.equal(normalizeResponseText([{ text: 'a' }, { text: 'b' }]), 'ab');
  assert.equal(normalizeResponseText({ parts: [{ text: 'x' }, 'y'] }), 'xy');
  assert.equal(normalizeResponseText({ response: 'r' }), 'r');
  assert.equal(normalizeResponseText(null), '');
  assert.equal(normalizeResponseText(42), '42');

  const circular = { a: 1 };
  circular.self = circular;
  assert.equal(typeof normalizeResponseText(circular), 'string');

  assert.equal(clampInt(NaN, 1, 50, 15), 15);
  assert.equal(clampInt(-5, 1, 50, 15), 1);
  assert.equal(clampInt(999, 1, 50, 15), 50);
  assert.equal(clampInt('12.9', 1, 50, 15), 12);
});

test('summarizeUserInputRequest extracts prompt/questions/options, redacts secrets, and caps surrogate-safely', () => {
  const summary = summarizeUserInputRequest({
    prompt: 'Use token=supersecret for deploy?',
    questions: [{ question: 'Confirm target', options: [{ label: 'Prod sk-abc123456' }, { value: 'Cancel' }] }],
  });
  assert.match(summary, /Use token=<REDACTED> for deploy\?/);
  assert.match(summary, /Confirm target/);
  assert.match(summary, /options: Prod <REDACTED>, Cancel/);
  assert.ok(!summary.includes('supersecret'));
  assert.ok(!summary.includes('sk-abc123456'));
  assert.equal(sanitizeWellFormed(summary), summary);

  const emojiQuestion = summarizeUserInputRequest({ prompt: `${'🚀'.repeat(200)}` });
  assert.ok(emojiQuestion.length <= 300);
  assert.equal(sanitizeWellFormed(emojiQuestion), emojiQuestion);
  assert.equal(summarizeUserInputRequest(null), '');
});

// ---------------------------------------------------------------------------
// Offline catalog merging & dynamic personalConfigFile refresh
// ---------------------------------------------------------------------------

test('loadOfflineModelCatalog excludes unentitled builtin accounts, merges entitled overlays, and reads manualProviderModelRules', () => {
  const builtin = writeBuiltinConfig(makeTempDir('zc-builtin-'));
  // Without personal entitlement overlay, all `zhipu-account` entries lacking `entitled: true` are excluded.
  assert.deepEqual(loadOfflineModelCatalog(fakeSpec(null, builtin)), []);

  const personal = path.join(makeTempDir('zc-personal-'), 'provider_config.json');
  fs.writeFileSync(
    personal,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: 'account:zai-individual-coding-plan',
              enabled: true,
              config: {
                access: { type: 'zhipu-account', accountType: 'zai', mode: 'individual-coding-plan', entitled: true },
              },
            },
            {
              providerId: 'disabled-prov',
              enabled: false,
              config: {
                access: { type: 'api-key', apiKey: 'sk-disabled-1234' },
                modelOrder: ['hidden-model'],
              },
            },
            {
              providerId: 'keyless-prov',
              enabled: true,
              config: {
                access: { type: 'api-key', apiKey: '   ' },
                modelOrder: ['unusable-model'],
              },
            },
            {
              providerId: 'custom-prov',
              providerName: 'Custom Provider',
              enabled: true,
              config: {
                access: { type: 'api-key', apiKey: 'sk-valid-9999' },
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            {
              providerId: 'account:zai-individual-coding-plan',
              modelId: 'GLM-5.3-Flash',
              config: { enabled: false },
            },
          ],
          manualProviderModelRules: [
            {
              providerId: 'custom-prov',
              modelId: 'manual/coder-v1',
              config: {
                enabled: true,
                properties: { contextWindow: 262144 },
                optionSpecs: { reasoningLevel: { values: ['low', 'high'] } },
              },
            },
          ],
        },
      },
    }),
  );

  const merged = loadOfflineModelCatalog(fakeSpec(personal, builtin));
  assert.deepEqual(
    merged.map((m) => m.key),
    ['custom-prov/manual/coder-v1', 'account:zai-individual-coding-plan/GLM-5.3'],
    'personal manual model first, entitled builtin second, disabled GLM-5.3-Flash & unentitled team plan excluded',
  );
  assert.equal(merged[0].contextWindow, 262144);
  assert.deepEqual(merged[0].reasoningLevels, ['low', 'high']);
  assert.equal(merged[1].providerName, 'Z.AI Individual Coding Plan');
});

test('inspectConfiguredModels keeps explicit disabled models off and preserves enabled duplicates', () => {
  const dir = makeTempDir('zc-disabled-');
  const file = path.join(dir, 'provider_config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [{ providerId: 'p', providerName: 'P', config: { modelOrder: ['off', 'on', 'dup'] } }],
        },
        modelConfigRules: {
          providerModelRules: [
            { providerId: 'p', modelId: 'off', config: { enabled: false } },
            { providerId: 'p', modelId: 'on', config: { enabled: true } },
            { providerId: 'p', modelId: 'dup', config: { enabled: false } },
            { providerId: 'p', modelId: 'dup', config: { enabled: true } },
          ],
        },
      },
    }),
  );

  assert.deepEqual(inspectConfiguredModels(file).map((m) => m.key), ['p/on', 'p/dup']);
  assert.deepEqual(normalizeReasoningLevels(['a', { value: 'b' }, { nope: 1 }, 'a', '']), ['a', 'b']);
});

test('discoverZCode overrides stale config env paths and controller refreshes personalConfigFile created post-startup', async () => {
  const root = makeTempDir('zc-discover-');
  const cli = path.join(root, 'zcode.cjs');
  fs.writeFileSync(cli, '// dummy cli\n');
  const dataBase = path.join(root, 'home');
  const configDir = path.join(dataBase, '.zcode', 'v2');
  const configPath = path.join(configDir, 'provider_config.json');
  const stalePath = path.join(root, 'missing.json');

  await withEnv(
    {
      ZCODE_CLI: cli,
      ZCODE_DATA_BASE_DIR: dataBase,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: stalePath,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: stalePath,
      ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: stalePath,
    },
    () => {
      const controller = new ZCodeController({ rpcClient: new MockRpcClient(), idleReapMs: 0 });
      try {
        assert.equal(controller.getSpec().personalConfigFile, null);

        // Now simulate user adding a provider in ZCode Desktop while MCP server is already running.
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, config: {} }));

        const refreshed = controller.getSpec();
        assert.equal(refreshed.personalConfigFile, configPath);
        assert.equal(refreshed.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, configPath);
      } finally {
        controller.dispose();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// resolveModelSpec, resolveEffectiveSelection, & buildModelsCatalogView
// ---------------------------------------------------------------------------

test('resolveModelSpec resolves against catalog arrays, handles slash modelIds, and enforces strictCatalog', () => {
  const catalog = [
    {
      key: 'prov-a/model-a',
      providerId: 'prov-a',
      modelId: 'model-a',
      enabled: true,
      reasoningLevels: ['low', 'medium', 'high'],
    },
    {
      key: 'prov-slash/deepseek-ai/DeepSeek-V3',
      providerId: 'prov-slash',
      modelId: 'deepseek-ai/DeepSeek-V3',
      enabled: true,
      reasoningLevels: ['disabled', 'enabled'],
    },
    {
      key: 'prov-off/off',
      providerId: 'prov-off',
      modelId: 'off',
      enabled: false,
      reasoningLevels: [],
    },
  ];

  assert.deepEqual(resolveModelSpec('prov-a/model-a', 'high', catalog), {
    providerId: 'prov-a',
    modelId: 'model-a',
    options: { reasoningLevel: 'high' },
  });
  assert.deepEqual(resolveModelSpec('model-a', undefined, catalog), {
    providerId: 'prov-a',
    modelId: 'model-a',
  });
  assert.deepEqual(resolveModelSpec('deepseek-ai/DeepSeek-V3', 'enabled', catalog), {
    providerId: 'prov-slash',
    modelId: 'deepseek-ai/DeepSeek-V3',
    options: { reasoningLevel: 'enabled' },
  });
  assert.deepEqual(resolveModelSpec({ providerId: 'prov-a', modelId: 'model-a' }, null, []), {
    providerId: 'prov-a',
    modelId: 'model-a',
  });

  assert.throws(() => resolveModelSpec('prov-a/model-a', 'max', catalog), /Unsupported thoughtLevel "max"/i);
  assert.throws(() => resolveModelSpec('off', undefined, catalog), /Cannot resolve providerId/i);
  assert.throws(() => resolveModelSpec('ghost', undefined, []), /Cannot resolve providerId/i);
  assert.throws(
    () => resolveModelSpec('p9/ghost', undefined, catalog, { strictCatalog: true }),
    /Unknown model "p9\/ghost"/i,
  );

  const ambiguous = [
    { key: 'p1/foo', providerId: 'p1', modelId: 'foo', enabled: true, reasoningLevels: [] },
    { key: 'p2/foo', providerId: 'p2', modelId: 'foo', enabled: true, reasoningLevels: [] },
  ];
  assert.throws(() => resolveModelSpec('foo', undefined, ambiguous), /Ambiguous model "foo"/i);

  const keyConflict = [
    { key: 'p3/p2/foo', providerId: 'p3', modelId: 'p2/foo', enabled: true, reasoningLevels: [] },
    { key: 'p2/foo', providerId: 'p2', modelId: 'foo', enabled: true, reasoningLevels: [] },
  ];
  assert.throws(() => resolveModelSpec('p2/foo', undefined, keyConflict), /Ambiguous model "p2\/foo"/i);
});

test('resolveEffectiveSelection and buildModelsCatalogView handle zcode_default thoughtLevel, corrupt settings, and unverified warnings', () => {
  const settings = { model: { providerId: 'plugin', modelId: 'm' }, thoughtLevel: 'plugin-level' };
  assert.deepEqual(resolveEffectiveSelection({ options: { model: 'opt/m', thoughtLevel: 'opt-level' }, settings }), {
    source: 'options',
    modelInput: 'opt/m',
    thoughtLevel: 'opt-level',
  });
  assert.deepEqual(resolveEffectiveSelection({ options: {}, settings }), {
    source: 'plugin_selection',
    modelInput: { providerId: 'plugin', modelId: 'm' },
    thoughtLevel: 'plugin-level',
  });
  assert.deepEqual(resolveEffectiveSelection({ options: {}, settings: null }), {
    source: 'zcode_default',
    modelInput: null,
    thoughtLevel: null,
  });

  const models = [
    {
      key: 'zai/glm-4.6',
      providerId: 'zai',
      modelId: 'glm-4.6',
      enabled: true,
      reasoningLevels: ['disabled', 'enabled'],
    },
    {
      key: 'custom/no-levels',
      providerId: 'custom',
      modelId: 'no-levels',
      enabled: true,
      reasoningLevels: [],
    },
  ];

  // 1. zcode_default surfaces zcodeCurrent.options.reasoningLevel.
  const defView = buildModelsCatalogView({
    source: 'zcode-runtime',
    models,
    zcodeCurrent: { providerId: 'zai', modelId: 'glm-4.6', options: { reasoningLevel: 'enabled' } },
    pluginSelection: null,
  });
  assert.deepEqual(defView.effectiveDefault, {
    source: 'zcode_default',
    model: 'zai/glm-4.6',
    thoughtLevel: 'enabled',
  });
  assert.equal('warning' in defView, false);

  // 2. Corrupt partial settings (`{ model: {} }`) set `effectiveDefault.valid = false` + `warning`.
  const corruptView = buildModelsCatalogView({
    source: 'zcode-runtime',
    models,
    zcodeCurrent: { providerId: 'zai', modelId: 'glm-4.6' },
    pluginSelection: { model: {} },
  });
  assert.equal(corruptView.effectiveDefault.source, 'zcode_default');
  assert.equal(corruptView.effectiveDefault.valid, false);
  assert.match(corruptView.effectiveDefault.warning, /incomplete or corrupt/i);

  // 3. Unverified thoughtLevel on a valid model sets top-level `warning` while `effectiveDefault.valid === true`.
  const unverifiedView = buildModelsCatalogView({
    source: 'zcode-runtime',
    models,
    pluginSelection: { model: { providerId: 'custom', modelId: 'no-levels' }, thoughtLevel: 'high' },
  });
  assert.equal(unverifiedView.effectiveDefault.valid, true);
  assert.match(unverifiedView.warning, /could not be verified/i);

  // 4. Stale/unknown plugin model sets `effectiveDefault.valid = false` without duplicating top-level `warning`.
  const staleView = buildModelsCatalogView({
    source: 'zcode-runtime',
    models,
    pluginSelection: { model: { providerId: 'ghost', modelId: 'ghost' }, thoughtLevel: null },
  });
  assert.equal(staleView.effectiveDefault.valid, false);
  assert.match(staleView.effectiveDefault.warning, /Unknown model "ghost\/ghost"/);
  assert.equal('warning' in staleView, false);
});

// ---------------------------------------------------------------------------
// listModels, selectModel, & clearSelectedModel
// ---------------------------------------------------------------------------

test('listModels uses session/resume (never session/read) when a session exists to return the full catalog', async () => {
  const rpc = makeRuntimeCatalogRpc({ existingSession: true });
  const controller = makeController(rpc);

  try {
    const catalog = await controller.listModels();
    assert.equal(catalog.source, 'zcode-runtime');
    assert.deepEqual(
      catalog.models.map((m) => m.key),
      ['zai/glm-4.6', 'deepseek/deepseek-chat'],
    );
    assert.equal(catalog.effectiveDefault.source, 'zcode_default');
    assert.equal(catalog.effectiveDefault.model, 'zai/glm-4.6');
    assert.equal(catalog.effectiveDefault.thoughtLevel, 'enabled');
    assert.equal(
      rpc.calls.some((c) => c.method === 'session/read'),
      false,
      'listModels must not call session/read because ZCode truncates available to 1 model there',
    );
    assert.ok(rpc.calls.some((c) => c.method === 'session/resume' && c.params.sessionId === 'sess_catalog'));
  } finally {
    controller.dispose();
  }
});

test('listModels uses ephemeral deferred session/create + un-aborted session/close when ZCode has 0 sessions', async () => {
  const rpc = makeRuntimeCatalogRpc({ existingSession: false });
  const controller = makeController(rpc);

  try {
    const catalog = await controller.listModels();
    assert.equal(catalog.source, 'zcode-runtime');
    assert.equal(catalog.models.length, 2);

    const createCall = rpc.calls.find((c) => c.method === 'session/create');
    assert.ok(createCall);
    assert.equal(createCall.params.persistence, 'deferred');
    assert.equal(createCall.params.mode, 'plan');

    const closeCall = rpc.calls.find((c) => c.method === 'session/close');
    assert.ok(closeCall, 'ephemeral deferred session must be closed immediately');
    assert.deepEqual(closeCall.params, { sessionId: 'sess_ephemeral', expectedPersistence: 'deferred' });
    assert.equal(closeCall.signal, undefined, 'session/close in finally must not forward caller signal');
  } finally {
    controller.dispose();
  }
});

test('listModels falls back to offline provider_config.json when runtime RPC fails', async () => {
  const config = writeProviderConfig(makeTempDir('zc-fallback-'));
  const rpc = new MockRpcClient();
  rpc.callImpl = () => Promise.reject(new Error('RPC unavailable'));
  const controller = new ZCodeController({
    rpcClient: rpc,
    spec: fakeSpec(config),
    idleReapMs: 0,
    stopWaitMs: 20,
    dataDir: makeTempDir('zc-data-'),
  });

  try {
    const catalog = await controller.listModels();
    assert.equal(catalog.source, 'personal-config-fallback');
    assert.deepEqual(catalog.models.map((m) => m.key), ['prov-a/model-a']);
  } finally {
    controller.dispose();
  }
});

test('selectModel persists validated selection, omits legacy note, reuses prefetched catalog, and clearSelectedModel clears it', async () => {
  const dataDir = makeTempDir('zc-select-');
  const rpc = makeRuntimeCatalogRpc();
  const controller = makeController(rpc, { dataDir });

  try {
    const prefetched = await controller.listModels();
    const callsBefore = rpc.calls.length;

    const selected = await controller.selectModel({
      model: 'deepseek-chat',
      thoughtLevel: 'max',
      catalog: prefetched,
    });
    assert.equal(rpc.calls.length, callsBefore, 'prefetched catalog must avoid extra RPC calls');
    assert.equal(selected.ok, true);
    assert.equal('note' in selected, false, 'legacy note field must be omitted');
    assert.deepEqual(selected.selected, {
      key: 'deepseek/deepseek-chat',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      thoughtLevel: 'max',
    });

    await assert.rejects(() => controller.selectModel({}), /model is required/i);
    await assert.rejects(
      () => controller.selectModel({ model: 'ghost/ghost', catalog: prefetched }),
      /Unknown model "ghost\/ghost"/i,
    );

    const cleared = controller.clearSelectedModel();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);
    assert.equal(readPluginSettings(dataDir), null);
  } finally {
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------
// Controller: turn correlation, resultType, tool.updated, & model precedence
// ---------------------------------------------------------------------------

test('runTask correlates turn.started/turn.completed via inputId & turnId and finishes via waitForTurn', async () => {
  const dir = makeTempDir();
  const rpc = new MockRpcClient();
  const controller = makeController(rpc);

  try {
    const first = await controller.runTask({
      prompt: 'implement feature',
      cwd: dir,
      mode: 'guarded',
      waitMs: 25,
    });
    assert.equal(first.status, 'running');
    assert.equal(first.ok, true);
    assert.equal(first.sessionId, 'sess_new');
    assert.ok(rpc.lastInputId, 'inputId must be sent on session/send');

    // Events for another inputId, sessionId, or turnId are ignored.
    rpc.emit({
      sessionId: 'sess_new',
      turnId: 'turn_OLD',
      type: 'turn.completed',
      payload: { inputId: 'stale-input-id', response: 'stale', resultType: 'success' },
    });
    assert.equal(controller._activeTurns.size, 1);

    rpc.emit({
      sessionId: 'sess_new',
      turnId: 'turn_real',
      type: 'turn.started',
      payload: { inputId: rpc.lastInputId, turnNumber: 1, input: 'implement feature' },
    });
    rpc.emit({
      sessionId: 'sess_new',
      turnId: 'turn_WRONG',
      type: 'turn.completed',
      payload: { response: 'wrong turn', resultType: 'success' },
    });
    assert.equal(controller._activeTurns.size, 1);

    rpc.emit({
      sessionId: 'sess_new',
      turnId: 'turn_real',
      type: 'model.streaming',
      payload: { kind: 'text_delta', delta: 'partial ' },
    });
    rpc.emit({
      sessionId: 'sess_new',
      turnId: 'turn_real',
      type: 'turn.completed',
      payload: {
        inputId: rpc.lastInputId,
        response: 'final answer',
        resultType: 'success',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    });

    const done = await controller.waitForTurn('sess_new', { waitMs: 1000 });
    assert.equal(done.status, 'completed');
    assert.equal(done.ok, true);
    assert.equal(done.response, 'final answer');
    assert.deepEqual(done.usage, { inputTokens: 10, outputTokens: 5 });
  } finally {
    controller.dispose();
  }
});

test('turn.completed resultType maps cancelled and error_* to non-ok statuses, and turn.failed extracts underlyingErrorMessage with redaction', async () => {
  const dir = makeTempDir();

  for (const [resultType, expectedStatus] of [
    ['cancelled', 'cancelled'],
    ['error_max_turns', 'failed'],
    ['error_during_execution', 'failed'],
    ['error_max_budget', 'failed'],
    ['error_max_tool_calls', 'failed'],
  ]) {
    const rpc = new MockRpcClient();
    const controller = makeController(rpc);
    try {
      await controller.runTask({ prompt: 'work', cwd: dir, waitMs: 15 });
      rpc.emit({
        sessionId: 'sess_new',
        type: 'turn.completed',
        payload: {
          inputId: rpc.lastInputId,
          response: 'partial output',
          resultType,
        },
      });
      const res = await controller.waitForTurn('sess_new', { waitMs: 200 });
      assert.equal(res.status, expectedStatus, `resultType=${resultType}`);
      assert.equal(res.ok, false, `resultType=${resultType} must never report ok:true`);
      assert.equal(res.response, 'partial output');
      assert.ok(res.error);
    } finally {
      controller.dispose();
    }
  }

  // turn.failed with underlyingErrorMessage containing a secret
  const rpcFail = new MockRpcClient();
  const controllerFail = makeController(rpcFail);
  try {
    await controllerFail.runTask({ prompt: 'work', cwd: dir, waitMs: 15 });
    rpcFail.emit({
      sessionId: 'sess_new',
      type: 'turn.failed',
      payload: {
        inputId: rpcFail.lastInputId,
        error: {
          type: 'ProviderError',
          message: 'Upstream request failed',
          underlyingErrorMessage: '401 Unauthorized for Bearer secret-jwt-token-999',
        },
        turnPhase: 'model',
      },
    });
    const failed = await controllerFail.waitForTurn('sess_new', { waitMs: 200 });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.ok, false);
    assert.match(failed.error, /Upstream request failed/);
    assert.match(failed.error, /401 Unauthorized/);
    assert.ok(!failed.error.includes('secret-jwt-token-999'));
    assert.match(failed.error, /Bearer <REDACTED>/);
  } finally {
    controllerFail.dispose();
  }
});

test('tool.updated skips batch events, maps status from kind, redacts command secrets, and preserves >60 head+tail traces', async () => {
  const dir = makeTempDir();
  const rpc = new MockRpcClient();
  const controller = makeController(rpc);

  try {
    await controller.runTask({ prompt: 'tools', cwd: dir, waitMs: 15 });

    for (let i = 1; i <= 70; i++) {
      rpc.emit({
        sessionId: 'sess_new',
        type: 'tool.updated',
        payload: {
          kind: i === 70 ? 'error' : 'result',
          toolCallId: `tc-${i}`,
          toolName: `cmd-${i}`,
          input: { command: i === 1 ? 'curl -H "Authorization: Bearer tok12345"\n--silent' : `step-${i}` },
        },
      });
    }
    // Emit ZCode batch summary event (`kind: "batch"` has no toolCallId or toolName).
    rpc.emit({
      sessionId: 'sess_new',
      type: 'tool.updated',
      payload: { kind: 'batch', toolCallIds: ['tc-69', 'tc-70'], successCount: 1, errorCount: 1 },
    });

    const running = await controller.waitForTurn('sess_new', { waitMs: 15 });
    assert.equal(running.status, 'running');
    assert.equal(running.toolsUsedTotal, 70, 'batch events must not inflate toolsUsedTotal');
    assert.equal(running.toolsUsed.length, 8);
    assert.equal(running.toolsUsed[7].tool, 'cmd-70');
    assert.equal(running.toolsUsed[7].status, 'error');

    completeTurn(rpc, 'sess_new');
    const done = await controller.waitForTurn('sess_new', { waitMs: 200 });
    assert.equal(done.toolsUsedTotal, 70);
    assert.equal(done.toolsUsed.length, 30);
    assert.equal(done.toolsUsed[0].tool, 'cmd-1');
    assert.equal(done.toolsUsed[0].status, 'result');
    assert.ok(!done.toolsUsed[0].detail.includes('tok12345'), 'tool command secrets must be redacted');
    assert.ok(!done.toolsUsed[0].detail.includes('\n'), 'tool detail must be single-line');
    assert.match(done.toolsUsed[0].detail, /Bearer <REDACTED>/);
    assert.equal(done.toolsUsed[29].tool, 'cmd-70');
  } finally {
    controller.dispose();
  }
});

test('runTask validates per-call thoughtLevel against the session active model even under zcode_default', async () => {
  const rpc = makeRuntimeCatalogRpc();
  const controller = makeController(rpc);

  try {
    // Active model in runtimeModelsSnapshot is `zai/glm-4.6` with levels `['disabled', 'enabled']`.
    await assert.rejects(
      () => controller.runTask({ prompt: 'x', cwd: makeTempDir(), thoughtLevel: 'max', waitMs: 20 }),
      /Unsupported thoughtLevel "max" for model "zai\/glm-4\.6"/i,
    );
    assert.equal(
      rpc.calls.some((c) => c.method === 'session/setThoughtLevel'),
      false,
      'invalid thoughtLevel must fail before calling session/setThoughtLevel',
    );
  } finally {
    controller.dispose();
  }
});

test('reused session uses session/resume (reusing snapshot catalog without extra listModels) and enforces model precedence', async () => {
  const dataDir = makeTempDir('zc-reuse-');
  writePluginSettings(dataDir, {
    model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
    thoughtLevel: 'max',
  });
  const cwd = makeTempDir();
  const rpc = makeRuntimeCatalogRpc();
  const controller = makeController(rpc, { dataDir });

  try {
    const turn1 = await controller.runTask({
      prompt: 'override this turn',
      cwd,
      sessionId: 'sess_reuse',
      model: 'zai/glm-4.6',
      waitMs: 15,
    });
    assert.equal(turn1.status, 'running');
    assert.equal(turn1.model, 'zai/glm-4.6');
    assert.equal(
      rpc.calls.some((c) => c.method === 'session/list'),
      false,
      'runTask on existing sessionId must reuse session/resume snapshot instead of calling listModels',
    );
    completeTurn(rpc, 'sess_reuse');

    const turn2 = await controller.runTask({
      prompt: 'back to plugin default',
      cwd,
      sessionId: 'sess_reuse',
      waitMs: 15,
    });
    assert.equal(turn2.model, 'deepseek/deepseek-chat');

    const modelsSet = setModelCalls(rpc);
    assert.equal(modelsSet.length, 2);
    assert.deepEqual(modelsSet[0].params.model, { providerId: 'zai', modelId: 'glm-4.6' });
    assert.deepEqual(modelsSet[1].params.model, {
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      options: { reasoningLevel: 'max' },
    });
  } finally {
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------
// stopSession vs AbortSignal contract, concurrency, & watchdogs
// ---------------------------------------------------------------------------

test('direct stopSession returns status "stopped" with no bogus error, even if turn.completed arrives during stopWaitMs', async () => {
  const dir = makeTempDir();
  const rpc = new MockRpcClient();
  rpc.callImpl = (method, params, signal, self) => {
    if (method === 'session/create') return Promise.resolve({ session: { sessionId: 'sess_stop' } });
    if (method === 'session/send') {
      return Promise.resolve({ sessionId: params.sessionId, accepted: true, stateRevision: 1 });
    }
    if (method === 'session/stop') {
      setImmediate(() => {
        self.emit({
          sessionId: 'sess_stop',
          type: 'turn.completed',
          payload: { inputId: self.lastInputId, response: 'partial before stop', resultType: 'cancelled' },
        });
      });
      return Promise.resolve({});
    }
    return Promise.resolve({});
  };
  const controller = makeController(rpc, { stopWaitMs: 100 });

  try {
    const running = await controller.runTask({ prompt: 'long work', cwd: dir, waitMs: 15 });
    assert.equal(running.status, 'running');

    const stopped = await controller.stopSession({ sessionId: 'sess_stop' });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status, 'stopped');
    assert.equal('error' in stopped, false, 'clean stopSession must not attach an error field');
    assert.equal(stopped.response, 'partial before stop');
    assert.equal(stopped.cwd, realTempDir(dir));
    assert.equal(controller._activeTurns.size, 0);
    assert.equal(controller._finishedTurns.size, 0, 'stopped turns must not linger in _finishedTurns');

    // Stopping an idle session also returns clean `status: "stopped"`.
    const idleStop = await controller.stopSession({ sessionId: 'sess_idle' });
    assert.deepEqual(idleStop, { ok: true, status: 'stopped', sessionId: 'sess_idle', durationMs: 0 });
  } finally {
    controller.dispose();
  }
});

test('AbortSignal during setup, session/send, and waitForTurn always returns ok:false and status "cancelled"', async () => {
  const dir = makeTempDir();

  // 1. Abort during setup (`session/create`)
  {
    const gate = makeGate();
    const rpc = new MockRpcClient();
    rpc.callImpl = (method, params, signal) => {
      if (method === 'session/create') {
        gate.release();
        return new Promise((_, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }
      return Promise.resolve({});
    };
    const controller = makeController(rpc);
    const ac = new AbortController();
    try {
      const p = controller.runTask({ prompt: 'x', cwd: dir, signal: ac.signal, waitMs: 5000 });
      await gate.promise;
      ac.abort();
      const res = await p;
      assert.equal(res.ok, false);
      assert.equal(res.status, 'cancelled');
      assert.match(res.error, /cancelled/i);
    } finally {
      controller.dispose();
    }
  }

  // 2. Abort during waitForTurn (fast with stopWaitMs: 20)
  {
    const rpc = new MockRpcClient();
    const controller = makeController(rpc, { stopWaitMs: 20 });
    try {
      const running = await controller.runTask({ prompt: 'x', cwd: dir, waitMs: 15 });
      assert.equal(running.status, 'running');

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 10);
      const res = await controller.waitForTurn('sess_new', { waitMs: 5000, signal: ac.signal });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'cancelled');
      assert.match(res.error, /cancelled by host/i);
      assert.ok(rpc.calls.some((c) => c.method === 'session/stop'));
    } finally {
      controller.dispose();
    }
  }
});

test('setup reservation protects both existing and newly created sessionIds, and forkSession blocks active/pending turns and dual targets', async () => {
  const dir = makeTempDir();
  const subscribeGate = makeGate();
  const enteredSubscribe = makeGate();
  const rpc = new MockRpcClient();
  rpc.callImpl = (method, params) => {
    if (method === 'session/create') return Promise.resolve({ session: { sessionId: 'sess_created_lock' } });
    if (method === 'session/subscribe') {
      enteredSubscribe.release();
      return subscribeGate.promise.then(() => ({}));
    }
    if (method === 'session/send') {
      return Promise.resolve({ sessionId: params.sessionId, accepted: true, stateRevision: 1 });
    }
    return Promise.resolve({});
  };
  const controller = makeController(rpc);

  try {
    const runPromise = controller.runTask({ prompt: 'first', cwd: dir, waitMs: 15 });
    await enteredSubscribe.promise;

    // Newly created `sess_created_lock` must already be reserved in `_pendingTurns`!
    assert.equal(controller._pendingTurns.has('sess_created_lock'), true);
    await assert.rejects(
      () => controller.forkSession({ sessionId: 'sess_created_lock' }),
      /turn in progress/i,
    );
    await assert.rejects(
      () => controller.forkSession({ sessionId: 'sess_other', messageId: 'm1', checkpointId: 'c1' }),
      /at most one of messageId or checkpointId/i,
    );

    subscribeGate.release();
    const running = await runPromise;
    assert.equal(running.status, 'running');
    assert.equal(controller._pendingTurns.size, 0);

    // Still active: forkSession must reject active turns too.
    await assert.rejects(
      () => controller.forkSession({ sessionId: 'sess_created_lock' }),
      /turn in progress/i,
    );
  } finally {
    controller.dispose();
  }
});

test('readSession propagates ensureReady failures, drops structured parts, redacts secrets, and reports returnedMessages', async () => {
  const rpcFail = new MockRpcClient();
  rpcFail.callImpl = (method) => {
    if (method === 'session/lifecycle/ensureReady') {
      return Promise.reject(new Error('project.session-lineage-invalid'));
    }
    return Promise.resolve({});
  };
  const failController = makeController(rpcFail);
  try {
    await assert.rejects(
      () => failController.readSession({ sessionId: 'sess_bad' }),
      /project\.session-lineage-invalid/,
    );
  } finally {
    failController.dispose();
  }

  const rpcOk = new MockRpcClient();
  rpcOk.callImpl = (method) => {
    if (method === 'session/read') {
      return Promise.resolve({
        projection: { status: 'idle', turnCount: 3, contextUsed: 1200, contextWindow: 128000 },
        messages: [
          {
            info: { id: 'm1', role: 'assistant' },
            parts: [
              { type: 'step-start', stepId: 's1' },
              { type: 'text', text: 'Used api_key=supersecret123 to check' },
              { type: 'tool-call', input: { command: 'ls' } },
            ],
          },
        ],
      });
    }
    return Promise.resolve({});
  };
  const okController = makeController(rpcOk);
  try {
    const res = await okController.readSession({ sessionId: 'sess_ok', messageLimit: 5 });
    assert.equal(res.returnedMessages, 1);
    assert.equal('messageCount' in res, false);
    assert.equal(res.messages[0].messageId, 'm1');
    assert.equal(res.messages[0].text, 'Used api_key=<REDACTED> to check');
  } finally {
    okController.dispose();
  }
});

test('three denied permissions trigger permission_loop, and turn watchdogs fail silent/overlong turns', async () => {
  const dir = makeTempDir();
  const rpc = new MockRpcClient();
  rpc.callImpl = (method, params, signal, self) => {
    if (method === 'session/create') return Promise.resolve({ session: { sessionId: 'sess_perm' } });
    if (method === 'session/send') {
      setImmediate(() => {
        for (let i = 0; i < 4; i++) {
          self.permission('sess_perm', { toolName: 'Bash', input: { command: `rm -rf /tmp/${i}` } });
        }
      });
      return Promise.resolve({ sessionId: params.sessionId, accepted: true, stateRevision: 1 });
    }
    return Promise.resolve({});
  };
  const permController = makeController(rpc);
  try {
    const res = await permController.runTask({ prompt: 'risky', cwd: dir, mode: 'guarded', waitMs: 2000 });
    assert.equal(res.status, 'permission_loop');
    assert.equal(res.ok, false);
    assert.equal(res.deniedPermissions.length, 3);
  } finally {
    permController.dispose();
  }

  // Idle watchdog test
  const rpcIdle = new MockRpcClient();
  const idleController = makeController(rpcIdle, { turnIdleTimeoutMs: 60, turnMaxDurationMs: 5000 });
  try {
    assert.equal(TURN_IDLE_TIMEOUT_MS, 10 * 60 * 1000);
    assert.equal(TURN_MAX_DURATION_MS, 30 * 60 * 1000);
    await idleController.runTask({ prompt: 'silent', cwd: dir, waitMs: 10 });
    await sleep(90);
    const timedOut = await idleController.waitForTurn('sess_new', { waitMs: 50 });
    assert.equal(timedOut.status, 'failed');
    assert.match(timedOut.error, /without activity/);
  } finally {
    idleController.dispose();
  }
});

test('detectVersion shares one underlying probe across concurrent callers without cross-caller signal abort', async () => {
  const dir = makeTempDir('zc-ver-');
  const script = path.join(dir, 'slow-version.cjs');
  fs.writeFileSync(
    script,
    `setTimeout(() => { process.stdout.write("0.17.1\\n"); }, 60);\n`,
  );

  const controller = new ZCodeController({
    spec: fakeSpec(null, null, {
      command: process.execPath,
      baseArgs: [script],
      env: process.env,
    }),
    rpcClient: new MockRpcClient(),
    idleReapMs: 0,
  });

  try {
    const acA = new AbortController();
    const acB = new AbortController();
    const pA = controller.detectVersion({ signal: acA.signal });
    const pB = controller.detectVersion({ signal: acB.signal });

    setTimeout(() => acA.abort(), 15);

    await assert.rejects(() => pA, { name: 'AbortError' });
    const versionB = await pB;
    assert.equal(versionB, '0.17.1', 'aborting caller A must not cancel concurrent caller B');
  } finally {
    controller.dispose();
  }
});

test('idle reaper respects _inFlightOps, _activeTurns, and _pendingTurns, and dispose clears all timers', async () => {
  const fakeRpc = {
    closed: false,
    isAlive() {
      return !this.closed;
    },
    close() {
      this.closed = true;
    },
  };
  const controller = new ZCodeController({
    rpcClient: fakeRpc,
    spec: fakeSpec(),
    idleReapMs: 25,
    finishedTurnTtlMs: 60000,
    dataDir: makeTempDir('zc-reap-'),
  });

  try {
    controller._pendingTurns.add('sess_pending');
    controller._touchIdleTimer();
    await sleep(60);
    assert.equal(fakeRpc.closed, false, 'reaper must not close while _pendingTurns is non-empty');

    controller._pendingTurns.clear();
    controller._touchIdleTimer();
    await sleep(60);
    assert.equal(fakeRpc.closed, true);

    controller._cacheFinishedTurn('sess_done', { ok: true });
    assert.equal(controller._finishedTurns.size, 1);
  } finally {
    controller.dispose();
    assert.equal(controller._finishedTurns.size, 0);
    assert.equal(controller._idleTimer, null);
  }
});

// ---------------------------------------------------------------------------
// Real ZCodeRpcClient subprocess integration tests (NDJSON, reverse RPCs, crash)
// ---------------------------------------------------------------------------

function writeMockAppServerScript(dir) {
  const script = path.join(dir, 'mock-zcode-app-server.cjs');
  fs.writeFileSync(
    script,
    `'use strict';
const readline = require('node:readline');

if (process.argv[2] !== 'app-server' || process.argv[3] !== '--stdio') {
  process.stderr.write('unexpected args: ' + process.argv.slice(2).join(' ') + '\\n');
  process.exit(2);
}

const pendingReverse = new Map();
let revSeq = 1;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function askHost(method, params) {
  const id = 'srv-' + revSeq++;
  return new Promise((resolve) => {
    pendingReverse.set(id, resolve);
    send({ id, method, params });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const raw = JSON.parse(line);
  if ('jsonrpc' in raw) {
    send({ id: raw.id ?? 'bad', error: { code: -32600, message: 'strict envelope forbids jsonrpc' } });
    return;
  }
  if ('result' in raw || 'error' in raw) {
    const fn = pendingReverse.get(raw.id);
    if (fn) {
      pendingReverse.delete(raw.id);
      fn(raw);
    }
    return;
  }

  const { id, method, params } = raw;
  if (method === 'test/noiseAndEcho') {
    process.stdout.write('non-json banner line\\r\\n\\r\\n');
    send({ id, result: { echoed: params.text } });
    return;
  }
  if (method === 'test/reverseSuite') {
    const prefs = await askHost('session/requestRuntimePreferences', {});
    const permNoHandler = await askHost('interaction/requestPermission', {
      sessionId: 'sess_unregistered',
      toolName: 'Bash',
    });
    const permWithHandler = await askHost('interaction/requestPermission', {
      sessionId: 'sess_registered',
      toolName: 'Bash',
      input: { command: 'echo ok' },
    });
    const userInput = await askHost('interaction/requestUserInput', {
      sessionId: 'sess_registered',
      prompt: 'Choose env',
      options: ['dev', 'prod'],
    });
    const runtimeHeaders = await askHost('interaction/requestProviderRuntimeHeaders', {
      requestId: 'r1',
      sessionId: 'sess_registered',
    });
    const mcpHeaders = await askHost('interaction/requestOfficialMcpAuthHeaders', {
      requestId: 'r2',
      mcpKey: 'k',
    });
    const cipher = await askHost('interaction/requestCredentialCipher', {
      requestId: '11111111-1111-4111-8111-111111111111',
      operation: 'decrypt',
      value: 'abc',
    });
    const browserList = await askHost('interaction/browserList', { requestId: 'r3' });

    send({
      id,
      result: {
        prefs: prefs.result,
        permNoHandler: permNoHandler.result,
        permWithHandler: permWithHandler.result,
        userInput: userInput.result,
        runtimeHeaders: runtimeHeaders.result,
        mcpHeaders: mcpHeaders.result,
        cipher: cipher.result,
        browserListError: browserList.error,
      },
    });
    return;
  }
  if (method === 'test/hang') {
    return;
  }
  if (method === 'test/crashWithStderr') {
    process.stderr.write('致命错误: Bearer super-secret-crash-token-777\\n');
    process.exit(1);
  }
  send({ id, result: { ok: true } });
});
`,
  );
  return script;
}

test('ZCodeRpcClient speaks strict NDJSON over real stdio pipes, tolerates noise, and answers all reverse requests per ZCode 0.17.1 schemas', async () => {
  const dir = makeTempDir('zc-rpc-sub-');
  const script = writeMockAppServerScript(dir);
  const spec = fakeSpec(null, null, {
    command: process.execPath,
    baseArgs: [script],
    env: process.env,
  });

  const client = new ZCodeRpcClient(spec);
  const userInputs = [];
  client.setSessionPermissionHandler('sess_registered', () => ({ decision: 'allow' }));
  client.setSessionUserInputHandler('sess_registered', (p) => userInputs.push(p));

  try {
    const echo = await client.call('test/noiseAndEcho', { text: 'hello 🚀' }, 5000);
    assert.deepEqual(echo, { echoed: 'hello 🚀' });

    const suite = await client.call('test/reverseSuite', {}, 5000);
    assert.equal(suite.prefs.toolSearchMode, 'off');
    assert.equal(suite.prefs.modelContextBudgetStrategy, 'preflight-v1');
    assert.equal(suite.permNoHandler.decision, 'deny');
    assert.equal(suite.permWithHandler.decision, 'allow');
    assert.deepEqual(suite.userInput, { action: 'decline' });
    assert.equal(userInputs.length, 1);
    assert.deepEqual(suite.runtimeHeaders, { headersApplied: false });
    assert.deepEqual(suite.mcpHeaders, { ok: false, reason: 'official_auth_unavailable' });
    assert.deepEqual(suite.cipher, {
      requestId: '11111111-1111-4111-8111-111111111111',
      result: {
        ok: false,
        error: { code: 'unsupported', message: 'no host cipher' },
      },
    });
    assert.equal(suite.browserListError.code, -32601);
    assert.match(suite.browserListError.message, /Unsupported host interaction: interaction\/browserList/);

    // Timeout and AbortSignal cleanup must leave zero leaked pending entries.
    await assert.rejects(() => client.call('test/hang', {}, 25), /ZCode RPC timeout/);
    const ac = new AbortController();
    const hangPromise = client.call('test/hang', {}, 5000, ac.signal);
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(() => hangPromise, { name: 'AbortError' });
    assert.equal(client.pending.size, 0, 'timed-out and aborted RPC calls must clean up pending map');
  } finally {
    client.close();
    assert.equal(client.isAlive(), false);
  }
});

test('ZCodeRpcClient drains UTF-8 stderr on subprocess crash, redacts secrets, and notifies listeners', async () => {
  const dir = makeTempDir('zc-rpc-crash-');
  const script = writeMockAppServerScript(dir);
  const spec = fakeSpec(null, null, {
    command: process.execPath,
    baseArgs: [script],
    env: process.env,
  });

  const client = new ZCodeRpcClient(spec);
  const bridgeErrors = [];
  client.onEvent((msg) => {
    if (msg?.__bridgeError) bridgeErrors.push(msg.__bridgeError);
  });

  try {
    await assert.rejects(
      () => client.call('test/crashWithStderr', {}, 5000),
      (err) => {
        assert.match(err.message, /ZCode app-server exited \(code=1/);
        assert.match(err.message, /致命错误: Bearer <REDACTED>/);
        assert.ok(!err.message.includes('super-secret-crash-token-777'));
        return true;
      },
    );
    assert.equal(bridgeErrors.length, 1);
    assert.match(bridgeErrors[0].message, /致命错误: Bearer <REDACTED>/);
    assert.equal(client.isAlive(), false);
  } finally {
    client.close();
  }
});
