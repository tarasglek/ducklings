import {init,DuckDB} from './lib.js'; import wasm from './dl.wasm'; import {createIO} from './r2-fetch.mjs';
const lit=s=>"'"+String(s).replaceAll("'","''")+"'";
// full-text ranking runs inside SQLite; DuckDB then fetches the texts from the lake
const BEST=`WITH hit AS MATERIALIZED (SELECT rowid AS r, -bm25(word) AS s FROM word WHERE word MATCH @Q@)
 SELECT host, n, round(s*weight*(0.5+0.5/(1+max(0,julianday('2026-12-24')-julianday(ts))/90)),6) AS score FROM hit JOIN doc ON doc.rowid=r ORDER BY score DESC, n LIMIT 10`;
let io, c, Q=Promise.resolve();
async function open(env){ const cat=io.fetch(env.BASE+'/cat.db').then(r=>r.arrayBuffer()); cat.catch(()=>0); io.warm(env.BASE+'/search.db',[env.BASE+'/search.db-journal']);
 await init({wasmModule:wasm,httpFetch:io.fetch}); const db=new DuckDB({customConfig:{memory_limit:env.MEM||'70MB',preserve_insertion_order:'false',...Object.fromEntries((env.CONFIG||'').split(',').filter(Boolean).map(x=>x.split('=')))}}); c=db.connect();
 await db.registerFileBuffer('cat.db',new Uint8Array(await cat));
 await c.execute(`ATTACH 'ducklake:sqlite:cat.db' AS l (DATA_PATH '${env.BASE}/lake/', OVERRIDE_DATA_PATH true, READ_ONLY)`); await c.execute(`ATTACH '${env.BASE}/search.db' AS s (TYPE sqlite, READ_ONLY)`); }
async function run(q,env,ctx){ try{ const u=new URL(q.url); io??=createIO({prefix:env.BASE+'/',delay:env.LAKE?+env.RTT_MS:0,hints:env.HINTS=='1',immutable:env.HINTS=='1',cache:env.CACHE=='1'?await caches.open('lake'):undefined,cacheable:()=>true,cacheDelay:+(env.CACHE_MS||0)});
 if(u.pathname=='/stat'){ const s=JSON.stringify(io.stat); Object.assign(io.stat,{n:0,bytes:0,hinted:0,used:0,wasted:0,cached:0,put:0,log:[]}); return new Response(s); }
 io.begin(env.LAKE,ctx); if(!c) await open(env); let rows;
 if(u.pathname=='/sql') rows=await c.query(await q.text());
 else { rows=await c.query(`SELECT * FROM sqlite_query('s', ${lit(BEST.replace('@Q@',()=>lit(u.searchParams.get('q'))))})`);
  if(rows.length&&u.searchParams.get('text')!='0'){ const t=new Map((await c.query(`SELECT n,text FROM l.block WHERE n IN (${rows.map(r=>+String(r.n))})`)).map(r=>[String(r.n),r.text])); for(const r of rows) r.text=t.get(String(r.n)); } }
 return new Response(JSON.stringify(rows,(k,v)=>typeof v=='bigint'?Number(v):v));
}catch(e){ return new Response('ERR '+String(e.stack||e).slice(0,500),{status:500}) } finally { io?.end() } }
// one connection: run requests one at a time
export default {fetch(q,env,ctx){ const r=Q.then(()=>run(q,env,ctx)); Q=r.catch(()=>0); return r }};
