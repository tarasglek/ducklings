"""profile.py LAKE DIST OUT [IO]: V8 CPU profiles of the bench Worker (build with DUCKLINGS_KEEP_NAMES=1). OUT gets one .cpuprofile per phase."""
import json, os, pathlib, shutil, signal, subprocess, sys, tempfile, time, urllib.parse
H = pathlib.Path(__file__).resolve().parent; lake, dist, out = (os.path.abspath(x) for x in sys.argv[1:4]); P, I = 18795, 18797; os.makedirs(out, exist_ok=True)
E = {**os.environ, "WRANGLER_SEND_METRICS": "false"}
JS = r'''
import fs from 'fs'; import {createRequire} from 'module'; const WS = createRequire(process.env.DUCKLINGS_LIB)('ws'); const [P, I, out] = process.argv.slice(2);
const t = await (await fetch(`http://127.0.0.1:${I}/json`)).json(); const U = t[0].webSocketDebuggerUrl.replace(/^wss?:..[^/]*/, 'ws://127.0.0.1:' + I); const ws = new WS(U, { maxPayload: 1 << 30 }); ws.on('unexpected-response', (q, r) => { console.log('inspector', r.statusCode); process.exit(1); }); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const w = new Map(); ws.onmessage = e => { const m = JSON.parse(e.data); w.get(m.id)?.(m); }; const cdp = (method, params = {}) => new Promise(r => { w.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const ask = async q => { const t = performance.now(), r = await fetch(`http://127.0.0.1:${P}` + (q[0] == '/' ? q : '/sql'), q[0] == '/' ? {} : { method: 'POST', body: q }), b = await r.text(); if (!r.ok) throw Error(b); return performance.now() - t; };
await cdp('Profiler.enable'); await cdp('Profiler.setSamplingInterval', { interval: 200 });
const S = ['avahi', 'error', 'docker nginx', 'parquet OR avahi', '"error docker"'].map(q => '/?q=' + encodeURIComponent(q));
const phases = { first: [S[0]], search: [...S, ...S, ...S, ...S], scan: Array(6).fill("SELECT count(*) n, sum(length(text)) s FROM l.block WHERE text ILIKE '%nginx%'"), join: Array(6).fill("SELECT role, sum(length(text)) s FROM l.block JOIN l.entry USING (n) GROUP BY 1 ORDER BY 1"), entry: Array(20).fill("SELECT model, sum(tokens) t, count(*) n FROM l.entry GROUP BY 1 ORDER BY 1") };
for (const [k, qs] of Object.entries(phases)) { await cdp('Profiler.start'); const ms = []; for (const q of qs) ms.push(await ask(q)); const r = await cdp('Profiler.stop'); if (r.error) throw Error(JSON.stringify(r.error)); fs.writeFileSync(`${out}/${k}.cpuprofile`, JSON.stringify(r.result.profile)); console.log(k, 'ms per request', ms.map(x => Math.round(x)).join(' ')); }
process.exit(0);'''
with tempfile.TemporaryDirectory(dir=pathlib.Path.home() / ".cache") as t:
    w = pathlib.Path(t); (w / "wasm").mkdir(); (w / "p.mjs").write_text(JS)
    for a, b in ((f"{dist}/duckdb-workers-ducklake.wasm", "dl.wasm"), (f"{dist}/duckdb-workers-ducklake.js", "wasm/duckdb-workers.js"), (os.environ["DUCKLINGS_LIB"], "lib.js"), (H / "worker.mjs", "w.mjs"), (H.parent / "src/http/r2-fetch.mjs", "r2-fetch.mjs")): shutil.copy(a, w / b)
    (w / "wrangler.toml").write_text('name="prof"\nmain="w.mjs"\ncompatibility_date="2026-12-01"\n[vars]\nBASE="https://lake"\nRTT_MS="30"\nHINTS="1"\n[[r2_buckets]]\nbinding="LAKE"\nbucket_name="lake"\n')
    for f in pathlib.Path(lake).rglob("*"):
        if f.is_file(): subprocess.run(["wrangler", "r2", "object", "put", f"lake/{f.relative_to(lake)}", "--file", str(f), "--local"], check=True, cwd=w, stdout=subprocess.DEVNULL, env=E)
    p = subprocess.Popen(["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", str(P), "--inspector-port", str(I)], cwd=w, stdout=open(w / "log", "w"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True, env=E)
    try:
        for _ in range(150):
            if "Ready on" in (w / "log").read_text(): break
            time.sleep(.2)
        time.sleep(1.5); r = subprocess.run(["node", str(w / "p.mjs"), str(P), str(I), out]); sys.exit(r.returncode)
    finally: os.killpg(p.pid, signal.SIGTERM); p.wait()
