// snapshot.mjs DIST LIB OUT: save the memory of a started DuckDB, so that a Worker does not have to start it.
//   DIST  directory with duckdb-workers-ducklake.{js,wasm}     LIB  dist/index.js of @ducklings/workers-ducklake
//   CONFIG='{"memory_limit":"70MB"}' is fixed in the snapshot. Needs wrangler in PATH.
// OUT gets dl.wasm, lib.js, wasm/duckdb-workers.js, snap.bin and start.js. In the Worker, at the top level:
//   import {start} from './start.js'; const {db, connection} = await start(httpFetch);
// It works there because nothing asks for random numbers, which Workers forbid while loading.
// The random state is part of the snapshot: random() and uuid() repeat in every isolate, and encryption keys and nonces
// may too. Use it only for reading. OUT must be made again for every new wasm: memory and code belong together.
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process';
const [, , dist, lib, out] = process.argv, port = +(process.env.PORT ?? 8897), config = JSON.parse(process.env.CONFIG ?? '{"memory_limit":"70MB","preserve_insertion_order":"false"}');
if (!out) throw Error('usage: snapshot.mjs DIST LIB OUT');
const at = (...p) => path.join(out, ...p), once = (s, a, b) => { if (s.split(a).length !== 2) throw Error('generated code changed: ' + a); return s.replace(a, () => b); };
fs.mkdirSync(at('wasm'), { recursive: true });
fs.copyFileSync(path.join(dist, 'duckdb-workers-ducklake.wasm'), at('dl.wasm'));
// snap.bin = [u32 memory bytes, u32 page count, page numbers..., the 4 KB pages that differ from a new instance]
const end = ';return Module}})();';
fs.writeFileSync(at('wasm/duckdb-workers.js'), once(fs.readFileSync(path.join(dist, 'duckdb-workers-ducklake.js'), 'utf8'), end,
  ';Module["__mem"]=()=>HEAPU8;Module["__restore"]=b=>{var h=new Uint32Array(b,0,2),n=h[1],p=new Uint32Array(b,8,n),o=8+4*n;if(h[0]>HEAPU8.length&&!growMemory(h[0]))throw Error("memory");for(var i=0;i<n;){var j=i+1;while(j<n&&p[j]===p[j-1]+1)j++;HEAPU8.set(new Uint8Array(b,o+i*4096,(j-i)*4096),p[i]*4096);i=j}}' + end));
const src = fs.readFileSync(lib, 'utf8'), v = /async function \w+\(\w\)\{if\(!(\w+)\)\{if\((\w+)\)\{await \2;return\}/.exec(src); if (!v) throw Error('init() not found in ' + lib);
fs.writeFileSync(at('lib.js'), `${src}\nexport function getModule(){return ${v[1]}}\n`);
fs.writeFileSync(at('make.mjs'), `import {init,DuckDB,getModule} from './lib.js'; import wasm from './dl.wasm';
export default { async fetch() { await init({wasmModule:wasm,httpFetch:()=>{throw Error('no network')}}); const M=getModule(), a=M.__mem().slice();
 const d=new DuckDB({customConfig:${JSON.stringify(config)}}), c=d.connect(); await c.query('SELECT 1'); const b=M.__mem(), P=[];
 for(let i=0;i<b.length/4096;i++) for(let j=i*4096;j<i*4096+4096;j++) if(b[j]!==(a[j]??0)){ P.push(i); break }
 const o=new Uint8Array(8+P.length*4100); new Uint32Array(o.buffer,0,2+P.length).set([b.length,P.length,...P]); P.forEach((p,i)=>o.set(b.subarray(p*4096,p*4096+4096),8+4*P.length+i*4096));
 return new Response(o,{headers:{'x-obj':JSON.stringify([d,c])}}) } };`);
fs.writeFileSync(at('make.toml'), 'name="snapshot"\nmain="make.mjs"\ncompatibility_date="2026-12-01"\n');
const p = spawn('wrangler', ['dev', '-c', at('make.toml'), '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
let log = '';
try {
  await new Promise((ok, no) => { const f = d => { log += d; if (log.includes('Ready on')) ok(); }; p.stdout.on('data', f); p.stderr.on('data', f); p.on('error', no); p.on('exit', () => no(Error(log.slice(-800)))); setTimeout(() => no(Error('timeout ' + log.slice(-800))), 60000).unref(); });
  const r = await fetch(`http://127.0.0.1:${port}/`); if (!r.ok) throw Error((await r.text()).slice(0, 500));
  const b = Buffer.from(await r.arrayBuffer()), [d, c] = JSON.parse(r.headers.get('x-obj')); fs.writeFileSync(at('snap.bin'), b);
  fs.writeFileSync(at('start.js'), `import {init,DuckDB,Connection,getModule} from './lib.js'; import wasm from './dl.wasm'; import snap from './snap.bin';
export async function start(httpFetch) { await init({wasmModule:wasm,httpFetch}); getModule().__restore(snap);
 return {db:Object.assign(Object.create(DuckDB.prototype),${JSON.stringify(d)}),connection:Object.assign(Object.create(Connection.prototype),${JSON.stringify(c)})}; }\n`);
  console.log(`${at('snap.bin')}: ${b.length} bytes`);
} finally { try { process.kill(-p.pid, 'SIGTERM'); } catch {} fs.rmSync(at('make.mjs')); fs.rmSync(at('make.toml')); fs.rmSync(at('.wrangler'), { recursive: true, force: true }); }
process.exit(0);
