// Range-capable file server that counts requests and bytes. RTT_MS adds a delay to every request, like object storage.
import http from 'http'; import fs from 'fs'; import path from 'path';
const root=path.resolve(process.argv[2]), port=+process.argv[3], rtt=+(process.env.RTT_MS||0); let n=0,b=0,log=[];
http.createServer((q,r)=>{ if(q.url=='/stat'){ r.end(JSON.stringify({n,bytes:b,log})); n=b=0; log=[]; return; }
 const f=path.join(root,path.normalize(decodeURIComponent(q.url.split('?')[0]))); if(!f.startsWith(root)||!fs.existsSync(f)||fs.statSync(f).isDirectory()){ r.writeHead(404); return r.end(); }
 const s=fs.statSync(f).size, m=/bytes=(\d+)-(\d*)/.exec(q.headers.range||''); const a=m?+m[1]:0, z=m&&m[2]?Math.min(+m[2],s-1):s-1;
 const h={'accept-ranges':'bytes','content-length':z-a+1,etag:'"1"','last-modified':'Thu, 24 Dec 2026 00:00:00 GMT'}; if(m) h['content-range']=`bytes ${a}-${z}/${s}`;
 n++; const head=q.method=='HEAD'; if(!head) b+=z-a+1; const e=[head?'HEAD':'GET',path.basename(f),a,head?0:z-a+1,Math.round(performance.now()),0]; log.push(e); r.on('finish',()=>e[5]=Math.round(performance.now()));
 setTimeout(()=>{ r.writeHead(m?206:200,h); head?r.end():fs.createReadStream(f,{start:a,end:z}).pipe(r); },rtt); }).listen(port,'127.0.0.1');
