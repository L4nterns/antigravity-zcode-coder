#!/usr/bin/env node
/**
 * Rebuilds ui/models-app.html from ui/src/models-app.js + ui/src/models-app.css.
 *
 * Build-time only: neither rolldown nor esbuild is a runtime dependency of the plugin.
 * Supply a NODE_PATH containing `@modelcontextprotocol/ext-apps` plus `rolldown` or `esbuild`:
 *
 *   POSIX:      NODE_PATH=/path/to/node_modules node ui/build.js
 *   PowerShell: $env:NODE_PATH="C:\path\to\node_modules"; node ui/build.js
 *
 * ui/src/ is a complete source tree: ui/models-app.html can be regenerated from scratch.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const HTML_PATH = path.join(ROOT, 'models-app.html');
const CSS_PATH = path.join(ROOT, 'src', 'models-app.css');
const ENTRY = path.join(ROOT, 'src', 'models-app.js');

function fail(message) {
  console.error(`[ui/build] ${message}`);
  process.exit(1);
}

function readCss(cssPath = CSS_PATH) {
  try {
    return fs.readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n').trimEnd();
  } catch (err) {
    throw new Error(`cannot read ${cssPath}: ${err.code === 'ENOENT' ? 'file is missing' : err.message}`);
  }
}

function nodePathsFromEnv(raw = process.env.NODE_PATH) {
  if (!raw) return undefined;
  const paths = raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return paths.length > 0 ? paths : undefined;
}

function resolveModuleFromPaths(specifier, extraPaths = []) {
  const paths = [ROOT, ...extraPaths];
  const resolved = require.resolve(specifier, { paths });
  return require(resolved);
}

function loadBundler(extraPaths = [], preferred = process.env.ZCODE_UI_BUNDLER) {
  const order =
    preferred === 'esbuild'
      ? ['esbuild', 'rolldown']
      : preferred === 'rolldown'
        ? ['rolldown', 'esbuild']
        : ['rolldown', 'esbuild'];

  for (const kind of order) {
    try {
      return { kind, mod: resolveModuleFromPaths(kind, extraPaths) };
    } catch {
      // try next bundler
    }
  }
  throw new Error(
    'neither rolldown nor esbuild is available. Run with NODE_PATH pointing to node_modules containing @modelcontextprotocol/ext-apps and rolldown (or esbuild).',
  );
}

async function bundleWithRolldown(rolldownMod, entry, nodePaths) {
  const { rolldown } = rolldownMod;
  const build = await rolldown({
    input: entry,
    cwd: ROOT,
    resolve: {
      modules: ['node_modules', ...(nodePaths || [])],
    },
    treeshake: {
      moduleSideEffects: (id) => !id.includes('node_modules'),
    },
  });
  try {
    const generated = await build.generate({
      format: 'iife',
      minify: true,
    });
    const chunk = generated?.output?.find((item) => item.type === 'chunk');
    return chunk?.code || '';
  } finally {
    await build.close?.();
  }
}

/**
 * esbuild does not tree-shake multi-hop re-exported namespace bindings (`export { z }` in
 * `zod/v4`), which otherwise pulls all 62 Zod human-language locale maps into the bundle.
 * Marking `@modelcontextprotocol/*` side-effect-free and keeping only English in
 * `zod/v4/locales/index.js` matches rolldown's tree-shaken output without touching Zod internals.
 */
function createEsbuildTreeShakePlugin() {
  return {
    name: 'mcp-ext-apps-treeshake',
    setup(build) {
      build.onResolve({ filter: /^@modelcontextprotocol\// }, async (args) => {
        if (args.pluginData?.skipMcpTreeShake) return null;
        const resolved = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { skipMcpTreeShake: true },
        });
        if (resolved.errors && resolved.errors.length > 0) return null;
        return { path: resolved.path, sideEffects: false };
      });

      build.onResolve({ filter: /locales\/index\.js$/ }, async (args) => {
        if (args.pluginData?.skipLocaleTrim) return null;
        if (!args.importer || !args.importer.replace(/\\/g, '/').includes('/zod/')) return null;
        const resolved = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { skipLocaleTrim: true },
        });
        if (resolved.errors && resolved.errors.length > 0) return null;
        return {
          path: resolved.path,
          namespace: 'zod-en-locale-only',
          sideEffects: false,
          pluginData: { localesDir: path.dirname(resolved.path) },
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'zod-en-locale-only' }, (args) => ({
        contents: 'export { default as en } from "./en.js";\n',
        resolveDir: args.pluginData.localesDir,
        loader: 'js',
      }));
    },
  };
}

async function bundleWithEsbuild(esbuild, entry, nodePaths) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false,
    logLevel: 'silent',
    absWorkingDir: ROOT,
    plugins: [createEsbuildTreeShakePlugin()],
    ...(nodePaths ? { nodePaths } : {}),
  });
  return result.outputFiles && result.outputFiles[0] ? result.outputFiles[0].text : '';
}

/**
 * Escape closing tag prefixes so inline `<style>` and `<script>` blocks cannot be
 * terminated prematurely by HTML5 tag-close sequences (`</style`, `</script`).
 */
function escapeInlineStyle(css) {
  return String(css).replace(/<\/(style)/gi, '<\\/$1');
}

function escapeInlineScript(js) {
  return String(js).replace(/<\/(script)/gi, '<\\/$1');
}

function assembleHtml(css, bundle) {
  const safeCss = escapeInlineStyle(css);
  const safeBundle = escapeInlineScript(bundle).trimEnd();
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>ZCode Models</title>',
    '  <style>',
    safeCss,
    '  </style>',
    '</head>',
    '<body>',
    '  <div id="app"></div>',
    `  <script>${safeBundle}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

async function buildModelsAppHtml({
  entry = ENTRY,
  cssPath = CSS_PATH,
  outPath = HTML_PATH,
  nodePaths = nodePathsFromEnv(),
  preferredBundler = process.env.ZCODE_UI_BUNDLER,
  write = true,
} = {}) {
  const css = readCss(cssPath);
  const { kind, mod } = loadBundler(nodePaths, preferredBundler);

  let bundle = '';
  try {
    bundle =
      kind === 'rolldown'
        ? await bundleWithRolldown(mod, entry, nodePaths)
        : await bundleWithEsbuild(mod, entry, nodePaths);
  } catch (err) {
    const details = Array.isArray(err?.errors)
      ? err.errors
          .map((e) => `${e.text || e.message || e}${e.location ? ` (${e.location.file}:${e.location.line})` : ''}`)
          .join('\n')
      : err?.message || String(err);
    throw new Error(`${kind} failed:\n${details}`);
  }

  if (!bundle || bundle.length === 0) {
    throw new Error(`${kind} returned an empty bundle`);
  }

  const html = assembleHtml(css, bundle);
  if (write) {
    fs.writeFileSync(outPath, html, 'utf8');
  }
  return { html, bundler: kind, bytes: Buffer.byteLength(html, 'utf8') };
}

module.exports = {
  buildModelsAppHtml,
  escapeInlineStyle,
  escapeInlineScript,
  assembleHtml,
  nodePathsFromEnv,
};

if (require.main === module) {
  buildModelsAppHtml()
    .then(({ bytes, bundler }) => {
      console.log(`[ui/build] wrote ${HTML_PATH} (${bytes} bytes via ${bundler})`);
    })
    .catch((err) => {
      fail(err?.message || String(err));
    });
}
