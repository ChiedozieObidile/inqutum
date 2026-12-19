/**
 * Minimal server-side renderer for component regression tests.
 *
 * The suite is plain `node --test` (Node 20 in CI, no bundler, no jsdom), so a
 * `.tsx` component cannot be required directly. This helper compiles `.ts` /
 * `.tsx` on require with the project's own TypeScript, resolves the `@/` path
 * alias, and stubs modules that need a browser or the Stellar SDK. Components
 * are then rendered to static markup with `react-dom/server`, so the tests
 * assert on what the shipped component actually outputs.
 *
 * Only initial render is covered: there are no events or effects here. Event
 * behaviour is covered through the contract modules the components call.
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..', '..');

/** Modules replaced while rendering: no wallet, network or SDK in a test. */
const STUBS = {
  '@/lib/stellar': {
    getExplorerTransactionUrl: (txHash) => `https://stellar.expert/explorer/testnet/tx/${txHash}`,
    sendPayment: async () => '',
    checkWalletConnection: async () => false,
    requestWalletAccess: async () => false,
  },
};

let installed = false;

function install() {
  if (installed) return;
  installed = true;

  const compile = (module, filename) => {
    const source = fs.readFileSync(filename, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    module._compile(outputText, filename);
  };
  require.extensions['.tsx'] = compile;
  require.extensions['.ts'] = compile;

  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function resolve(request, parent, ...rest) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return `stub:${request}`;
    if (request.startsWith('@/')) {
      return originalResolve.call(this, path.join(ROOT, request.slice(2)), parent, ...rest);
    }
    return originalResolve.call(this, request, parent, ...rest);
  };

  for (const [name, exports] of Object.entries(STUBS)) {
    const id = `stub:${name}`;
    const stub = new Module(id);
    stub.filename = id;
    stub.loaded = true;
    stub.exports = exports;
    require.cache[id] = stub;
  }
}

/** Requires a component file (relative to `frontend/`) and returns its default export. */
function loadComponent(relativePath) {
  install();
  const mod = require(path.join(ROOT, relativePath));
  return mod.default ?? mod;
}

/** Renders a component to static HTML. */
function renderToHtml(Component, props) {
  install();
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  return renderToStaticMarkup(React.createElement(Component, props));
}

module.exports = { loadComponent, renderToHtml };
