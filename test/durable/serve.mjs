// serve.mjs DIR PORT: run DIR/worker.mjs with an R2 bucket in Miniflare. Needs miniflare in NODE_PATH.
import { createRequire } from 'node:module';
const { Miniflare, convertV4MiniflareOptions } = createRequire(process.env.NODE_PATH + '/')('miniflare');
const [, , dir, port] = process.argv, module = (path, type = 'ESModule') => ({ type, path: `${dir}/${path}` });
const mf = new Miniflare(convertV4MiniflareOptions({
  port: +port, modulesRoot: dir,
  modules: [module('worker.mjs'), module('lib.js'), module('wasm/duckdb-workers.js'), module('durable_sqlite.mjs'), module('r2-fetch.mjs'), module('dl.wasm', 'CompiledWasm')],
  compatibilityDate: '2026-01-01', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { LAKE: { className: 'Lake', useSQLite: true } },
  r2Buckets: ['BUCKET'], resourcePersistencePath: `${dir}/objects`,
  bindings: { ATTACH: process.env.ATTACH },
}));
await mf.ready; console.log('ready');
process.on('SIGTERM', async () => { await mf.dispose(); process.exit(); });
