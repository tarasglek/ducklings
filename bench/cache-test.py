"""cache-test.py LAKE DIST: first search in a new isolate, before and after the Cache API is filled, then a corrupted lake."""
import json, os, pathlib, shutil, signal, subprocess, sys, tempfile, time, urllib.error, urllib.request
H = pathlib.Path(__file__).resolve().parent; lake, dist = (os.path.abspath(x) for x in sys.argv[1:3]); P = 18795; E = {**os.environ, "WRANGLER_SEND_METRICS": "false"}
def get(p, d=None):
    try: return urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{P}{p}", data=d and d.encode()), timeout=200).read().decode()
    except urllib.error.HTTPError as e: return "ERR " + e.read().decode()[:160]
JOIN = "SELECT role, sum(length(text)) s FROM l.block JOIN l.entry USING (n) GROUP BY 1 ORDER BY 1"
with tempfile.TemporaryDirectory(dir=pathlib.Path.home() / ".cache") as t:
    w = pathlib.Path(t); (w / "wasm").mkdir()
    for a, b in ((f"{dist}/duckdb-workers-ducklake.wasm", "dl.wasm"), (f"{dist}/duckdb-workers-ducklake.js", "wasm/duckdb-workers.js"), (os.environ["DUCKLINGS_LIB"], "lib.js"), (H / "worker.mjs", "w.mjs"), (H.parent / "src/http/r2-fetch.mjs", "r2-fetch.mjs")): shutil.copy(a, w / b)
    def put(f, data): (w / "tmp").write_bytes(data); subprocess.run(["wrangler", "r2", "object", "put", f"lake/{f}", "--file", str(w / "tmp"), "--local"], check=True, cwd=w, stdout=subprocess.DEVNULL, env=E)
    def run(label, cache):
        (w / "wrangler.toml").write_text(f'name="c"\nmain="w.mjs"\ncompatibility_date="2026-12-01"\n[vars]\nBASE="https://lake"\nRTT_MS="30"\nCACHE_MS="5"\nHINTS="1"\nCACHE="{cache}"\n[[r2_buckets]]\nbinding="LAKE"\nbucket_name="lake"\n')
        p = subprocess.Popen(["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", str(P)], cwd=w, stdout=open(w / "log", "w"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True, env=E)
        try:
            for _ in range(150):
                if "Ready on" in (w / "log").read_text(): break
                time.sleep(.2)
            time.sleep(1.5); get("/stat")
            for k, a in (("first search", ("/?q=avahi",)), ("join", ("/sql", JOIN))):
                t0 = time.time(); r = get(*a); ms = (time.time() - t0) * 1e3; time.sleep(1); s = json.loads(get("/stat")); print(f"{label:22} {k:13} {ms:5.0f} ms  R2 {s['n']:3} reads {s['bytes'] / 1e6:5.1f} MB, cache hits {s['cached']:3}, stored {s['put']:3} | {hash(r) % 10**6 if not r.startswith('ERR') else r[:150]}")
        finally: os.killpg(p.pid, signal.SIGTERM); p.wait()
    files = {str(f.relative_to(lake)): f.read_bytes() for f in pathlib.Path(lake).rglob("*") if f.is_file()}
    for f, d in files.items(): put(f, d)
    run("no cache", 0); run("cache empty", 1); run("cache, new isolate", 1); run("cache, new isolate", 1)
    for f, d in files.items():
        if f.endswith(".parquet"): d = bytearray(d); d[len(d) // 3] ^= 1; put(f, bytes(d))
    run("one bit flipped", 0)
