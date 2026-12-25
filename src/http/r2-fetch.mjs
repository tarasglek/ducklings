// r2-fetch.mjs: serve DuckDB's HTTP requests from an R2 binding (or plain fetch) and run hinted ranges in parallel.
//
//   const io = createIO({prefix: 'https://lake/'});
//   await init({wasmModule, httpFetch: io.fetch});
//   io.begin(env.BUCKET, ctx);     // at the start of every request, ctx is needed for the cache
//   io.end();                 // when it is done
//   io.warm(url);             // optional, before ATTACH: start on the first requests DuckDB makes for a file
//
// DuckDB runs on one thread and waits for one read at a time. Before that it announces the ranges it is going to read
// through httpFetch.hint(url, start, end). A hint only starts a read early: one that is dropped, fails or is never used
// cannot change a result. A read that continues the previous one also starts the next two blocks.
// With immutable: true the answers to HEAD, including 404, are remembered. Use it only if files never change under the
// same name.
// cache: await caches.open('lake') keeps the ranges read from R2 in Cloudflare's cache of the current data center, for all
// isolates there. Only for URLs that cacheable(url) accepts: their content must never change. The Cache API refuses 206
// responses, so every range is stored as its own 200. Cached bytes are what R2 holds; encrypted files stay encrypted.
// sizeOf: url => size, if known. Files up to wholeBelow bytes are then read once, whole, instead of in many ranges.
// Hinted ranges at most mergeGap bytes apart are read with one request: Workers on the Free plan get 50 per invocation.
// With immutable: true the size of a file is also learned from the first read, and the last ends of files that were read
// (Parquet footers) are kept, up to maxTails bytes.
// Cloudflare ties I/O to the request that started it, so begin() and end() drop everything open.
export function createIO({ prefix = 'https://lake/', maxHints = 6, maxBytes = 24 << 20, delay = 0, hints = true, immutable = false, cache, cacheable = url => url.endsWith('.parquet'), cacheDelay = 0, maxPutBytes = 16 << 20, sizeOf = () => undefined, wholeBelow = 1 << 20, mergeGap = 128 << 10, maxMerge = 4 << 20, maxWhole = 12 << 20, maxTails = 4 << 20 } = {}) {
  const whole = new Map(), tails = new Map(); let wholeBytes = 0, tailBytes = 0;
  const heads = new Map(), sizes = new Map(), last = new Map(), block = 2 << 20;
  let ctx, puts = [], putting = 0, putBytes = 0, bucket, table = new Map(), queue = [], running = 0, held = 0, gen = 0;
  const stat = { n: 0, bytes: 0, hinted: 0, used: 0, wasted: 0, cached: 0, put: 0, log: [] };
  const sleep = () => (delay ? new Promise(r => setTimeout(r, delay)) : null);
  const reply = (status, headers, body) => ({ status, ok: status < 400, headers: new Headers(headers), arrayBuffer: async () => body ?? new ArrayBuffer(0) });

  // Writes run two at a time, so that reads keep most of the six connections; when too much is waiting, it is not cached
  function store(k, body, size) {
    if (!ctx || putBytes + body.byteLength > maxPutBytes) return;
    putBytes += body.byteLength; puts.push([k, body, size]);
    if (putting < 2) { putting++; ctx.waitUntil(drain()); }
  }
  async function drain() {
    try {
      for (let p; (p = puts.shift());) {
        try { await cache.put(p[0], new Response(p[1], { headers: { 'cache-control': 'public, max-age=31536000, immutable', 'x-size': String(p[2]) } })); stat.put++; } catch {}
        putBytes -= p[1].byteLength;
      }
    } finally { putting--; }
  }
  // range is [start, end), or undefined for the whole object
  async function read(url, method, range, init) {
    if (!cache || method !== 'GET' || !range || !url.startsWith(prefix) || !cacheable(url)) return fetchRange(url, method, range, init);
    const k = `${url}?range=${range[0]}-${range[1]}`;
    try {
      if (cacheDelay) await new Promise(r => setTimeout(r, cacheDelay));
      const hit = await cache.match(k);
      if (hit) {
        const b = await hit.arrayBuffer(), size = +hit.headers.get('x-size');
        if (b.byteLength === Math.min(range[1], size) - range[0]) {
          stat.cached++; return reply(206, { 'accept-ranges': 'bytes', 'content-length': String(b.byteLength), 'content-range': `bytes ${range[0]}-${range[0] + b.byteLength - 1}/${size}` }, b);
        }
      }
    } catch {}
    const r = await fetchRange(url, method, range, init), size = /\/(\d+)$/.exec(r.headers.get('content-range') ?? '');
    if (r.status === 206 && size) store(k, await r.arrayBuffer(), +size[1]);
    return r;
  }
  async function fetchRange(url, method, range, init) {
    stat.n++; if (stat.log.length < 400) stat.log.push([method, url.slice(url.lastIndexOf('/') + 1), range?.[0] ?? 0, range ? range[1] - range[0] : 0]);
    if (delay) await sleep();
    if (!bucket || !url.startsWith(prefix)) {
      const r = await fetch(url, init ?? { headers: { Range: `bytes=${range[0]}-${range[1] - 1}` } }), b = await r.arrayBuffer();
      stat.bytes += b.byteLength; return { status: r.status, ok: r.ok, headers: r.headers, arrayBuffer: async () => b };
    }
    const [path, query] = url.slice(prefix.length).split('?'), key = decodeURIComponent(path);
    if (method !== 'GET' && method !== 'HEAD') {
      forget();
      try { return await r2Write(bucket, method, key, new URLSearchParams(query), init.body); } finally { forget(); }
    }
    const o = method === 'HEAD' ? await bucket.head(key) : await bucket.get(key, range && { range: { offset: range[0], length: range[1] - range[0] } });
    if (!o) return reply(404);
    const h = { 'accept-ranges': 'bytes', etag: o.httpEtag, 'last-modified': o.uploaded.toUTCString() };
    if (method === 'HEAD') return reply(200, { ...h, 'content-length': String(o.size) });
    if (immutable && range) { if (sizes.size > 10000) sizes.clear(); sizes.set(url, o.size); }
    const b = await o.arrayBuffer(); stat.bytes += b.byteLength; h['content-length'] = String(b.byteLength);
    if (!range) return reply(200, h, b);
    return reply(206, { ...h, 'content-range': `bytes ${range[0]}-${range[0] + b.byteLength - 1}/${o.size}` }, b);
  }
  function head(url, init) {
    if (heads.has(url)) return heads.get(url);
    const g = gen, p = read(url, 'HEAD', undefined, init ?? { method: 'HEAD' }).then(r => {
      if (g !== gen) return r;
      if (r.ok) sizes.set(url, +r.headers.get('content-length'));
      if (immutable && (r.ok || r.status === 404)) heads.set(url, r);
      return r;
    });
    return p;
  }
  // DuckDB reads at most 2 MB at a time, so a full block right after another one is usually followed by the next
  function sequential(url, [a, b]) {
    const next = last.get(url) === a && b - a === block, size = sizes.get(url); last.set(url, b);
    if (next && size) for (let i = 0, s = b; i < 2 && s < size; i++, s += block) hint(url, s, Math.min(s + block, size));
  }
  function start(e) {
    const g = gen; e.started = true; running++; held += e.size;
    const group = [e]; let a = e.start, b = e.end;
    for (let found = true; found;) {
      found = false;
      for (const x of table.values()) {
        if (x.started || x.dropped || x.url !== e.url || x.start > b + mergeGap || x.end < a - mergeGap) continue;
        const na = Math.min(a, x.start), nb = Math.max(b, x.end);
        if (nb - na > maxMerge || held + x.size > maxBytes) continue;
        a = na; b = nb; x.started = true; held += x.size; group.push(x); found = true;
      }
    }
    const p = read(e.url, 'GET', [a, b]).catch(() => null).finally(() => { if (g === gen) { running--; pump(); } });
    for (const x of group) x.promise = group.length === 1 ? p : p.then(async r => r?.status === 206 ? part(await r.arrayBuffer(), x.start - a, x.start, x.end, /\/(\d+)$/.exec(r.headers.get('content-range'))[1]) : null);
  }
  function part(buf, at, a, b, size) {
    const d = buf.slice(at, at + b - a);
    return reply(206, { 'accept-ranges': 'bytes', 'content-length': String(d.byteLength), 'content-range': `bytes ${a}-${a + d.byteLength - 1}/${size}` }, d);
  }
  // Small files: one read for all ranges. Kept for later requests only if files never change.
  function readWhole(url, size) {
    let w = whole.get(url);
    if (!w || (w.gen !== gen && !w.data)) {
      if (wholeBytes + size > maxWhole) { whole.clear(); wholeBytes = 0; }
      w = { gen }; whole.set(url, w); wholeBytes += size;
      w.promise = read(url, 'GET', [0, size]).then(async r => { if (r.status !== 206) throw Error('status ' + r.status); return (w.data = await r.arrayBuffer()); });
      w.promise.catch(() => { if (whole.get(url) === w) { whole.delete(url); wholeBytes -= size; } });
    }
    return w.data ?? w.promise;
  }
  const small = url => { const s = sizeOf(url) ?? (immutable ? sizes.get(url) : undefined); return s && s <= wholeBelow ? s : 0; };
  // Footers: read again by every query that opens the file
  function tail(url, [a, b]) {
    const t = tails.get(url);
    return t && a >= t.start && b <= t.size && (tails.delete(url), tails.set(url, t), part(t.data, a - t.start, a, b, t.size));
  }
  function keepTail(url, [a, b], data) {
    if (!immutable || b !== sizes.get(url) || b - a > maxTails / 2 || (tails.get(url)?.start ?? b) <= a) return;
    tailBytes += b - a - (tails.get(url)?.data.byteLength ?? 0); tails.delete(url); tails.set(url, { start: a, size: b, data });
    for (const [u, t] of tails) { if (tailBytes <= maxTails) break; tails.delete(u); tailBytes -= t.data.byteLength; }
  }
  function pump() {
    while (queue.length && running < maxHints) {
      if (queue[0].started || queue[0].dropped) { queue.shift(); continue; }
      if (held && held + queue[0].size > maxBytes) return;
      start(queue.shift());
    }
  }
  let pumping = false;
  const id = (url, a, b) => `${url} ${a}-${b}`;
  function hint(url, a, b) {
    const k = id(url, a, b); if (!hints || table.has(k)) return;
    if (small(url)) { readWhole(url, small(url)); return; }
    const e = { url, start: a, end: b, size: b - a }; table.set(k, e); queue.push(e); stat.hinted++;
    // DuckDB announces a batch without giving up the thread, so this runs when the batch is complete
    if (!pumping) { pumping = true; queueMicrotask(() => { pumping = false; pump(); }); }
  }
  async function httpFetch(url, init = {}) {
    const method = init.method ?? 'GET', m = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range ?? init.headers?.range ?? '');
    const range = m && [+m[1], +m[2] + 1];
    if (method === 'HEAD') return warmHeads.get(url) ?? head(url, init);
    if (method === 'GET' && range) {
      const size = hints && small(url);
      if (size) { try { return part(await readWhole(url, size), range[0], range[0], range[1], size); } catch {} return read(url, method, range, init); }
      const end = tail(url, range); if (end) return end;
      sequential(url, range);
      const k = id(url, ...range), e = table.get(k);
      if (e) {
        if (!e.started) start(e);   // still queued: read it right now instead of waiting for a slot
        table.delete(k);
        { const g = gen, r = await e.promise; if (g === gen) { held -= e.size; pump(); } if (r?.status === 206) { stat.used++; keepTail(url, range, await r.arrayBuffer()); return r; } }
      }
    }
    const r = await read(url, method, range || undefined, init);
    if (range && r.status === 206) keepTail(url, range, await r.arrayBuffer());
    return r;
  }
  httpFetch.hint = hint;
  // One entry per file being opened; a failed early HEAD falls back to a normal one
  const warmHeads = new Map();
  function warm(url, others = []) {
    if (!hints) return;
    hint(url, 0, block);
    for (const u of [url, ...others]) if (!heads.has(u)) warmHeads.set(u, head(u).catch(() => head(u)));
  }
  // After a write nothing read before it may be used. Reads that are still running belong to the old generation.
  function forget() { reset(); tails.clear(); tailBytes = 0; heads.clear(); sizes.clear(); whole.clear(); wholeBytes = 0; }
  function reset() { gen++; for (const e of table.values()) if (e.started) stat.wasted++; table = new Map(); queue = []; running = held = 0; last.clear(); if (!immutable) { whole.clear(); wholeBytes = 0; } warmHeads.clear(); }
  return { fetch: httpFetch, hint, warm, begin(b, c) { reset(); bucket = b; ctx = c; }, end: reset, stat };
}

// Do the writes that DuckDB's S3 client asks for on the binding, so that a Worker needs no R2 keys.
// Undoes EscapeText() of DuckDB's S3 client
const text = s => s.replace(/&(amp|lt|gt|#13);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', '#13': '\r' })[n]);
const all = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map(m => text(m[1]));
const ok = (xml, headers) => new Response(xml, { headers });

// key is the object, query the URLSearchParams of the request
async function r2Write(bucket, method, key, query, body) {
  const id = query.get('uploadId'), upload = id && bucket.resumeMultipartUpload(key, id);
  if (method === 'PUT') {
    const { httpEtag, etag } = upload ? await upload.uploadPart(+query.get('partNumber'), body) : await bucket.put(key, body);
    return ok('', { etag: httpEtag ?? etag });
  }
  if (method === 'DELETE') {
    await (upload ? upload.abort() : bucket.delete(key));
    return new Response(null, { status: 204 });
  }
  if (method === 'POST' && query.has('uploads')) {
    const { uploadId } = await bucket.createMultipartUpload(key);
    return ok(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }
  if (method === 'POST' && upload) {
    const xml = new TextDecoder().decode(body), etags = all(xml, 'ETag'), numbers = all(xml, 'PartNumber');
    const { httpEtag } = await upload.complete(etags.map((etag, i) => ({ etag, partNumber: +numbers[i] })));
    return ok(`<CompleteMultipartUploadResult><ETag>${httpEtag}</ETag></CompleteMultipartUploadResult>`);
  }
  if (method === 'POST' && query.has('delete')) {
    await bucket.delete(all(new TextDecoder().decode(body), 'Key'));
    return ok('<DeleteResult></DeleteResult>');
  }
  return new Response(null, { status: 405 });
}
