"""check.py LAKE DIST DUCKDB: overlapping queries through the Worker (R2 + hints) must match native DuckDB, and errors must not break later ones."""
import json, os, pathlib, shutil, signal, subprocess, sys, tempfile, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor
H = pathlib.Path(__file__).resolve().parent; lake, dist, duck = (os.path.abspath(x) for x in sys.argv[1:4]); P = 18795
Q = ["SELECT n, md5(text) h FROM l.block WHERE n IN (5, 77777, 99999, 31337) ORDER BY n", "SELECT count(*) c, sum(length(text)) s FROM l.block WHERE text ILIKE '%parquet%'",
     "SELECT count(*) c FROM (SELECT n FROM l.block LIMIT 3)", "SELECT count(*) c FROM (SELECT text FROM l.block LIMIT 5 OFFSET 40000)", "SELECT host, min(md5(text)) a, max(md5(text)) b FROM l.block GROUP BY 1 ORDER BY 1",
     "SELECT a.n FROM l.block a JOIN l.entry b USING (n) WHERE b.tokens > 7000 AND a.text LIKE 'b%' ORDER BY 1 LIMIT 20", "SELECT n, tokens FROM l.entry ORDER BY tokens DESC, n LIMIT 7", "SELECT count(*) c FROM l.block a JOIN l.block b USING (n) WHERE a.text <> b.text"]
BAD = ["SELECT nope FROM l.block", "SELECT CAST(text AS INT) FROM l.block", "SELECT error('stop') FROM l.block WHERE n = 50000"]
norm = lambda x: json.loads(json.dumps(x), parse_int=str) if not isinstance(x, list) else [{k: str(v) for k, v in r.items()} for r in x]
want = [json.loads(subprocess.run([duck, "-json", "-c", f"LOAD ducklake; LOAD sqlite; ATTACH 'ducklake:sqlite:cat.db' AS l (READ_ONLY)", "-c", q], cwd=lake, capture_output=True, text=True, check=True).stdout.strip() or "[]") for q in Q]
def ask(q):
    try: return json.loads(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{P}/sql", data=q.encode()), timeout=200).read())
    except urllib.error.HTTPError as e: return "ERR " + e.read().decode()[:90]
E = {**os.environ, "WRANGLER_SEND_METRICS": "false"}
with tempfile.TemporaryDirectory(dir=pathlib.Path.home() / ".cache") as t:
    w = pathlib.Path(t); (w / "wasm").mkdir()
    for a, b in ((f"{dist}/duckdb-workers-ducklake.wasm", "dl.wasm"), (f"{dist}/duckdb-workers-ducklake.js", "wasm/duckdb-workers.js"), (os.environ["DUCKLINGS_LIB"], "lib.js"), (H / "worker.mjs", "w.mjs"), (H.parent / "src/http/r2-fetch.mjs", "r2-fetch.mjs")): shutil.copy(a, w / b)
    (w / "wrangler.toml").write_text('name="check"\nmain="w.mjs"\ncompatibility_date="' + os.environ.get("COMPAT", "2026-12-01") + '"\n[vars]\nBASE="https://lake"\nRTT_MS="10"\nHINTS="1"\nCACHE="' + os.environ.get("CACHE", "0") + '"\nCONFIG="' + os.environ.get('CONFIG','') + '"\n[[r2_buckets]]\nbinding="LAKE"\nbucket_name="lake"\n')
    for f in pathlib.Path(lake).rglob("*"):
        if f.is_file(): subprocess.run(["wrangler", "r2", "object", "put", f"lake/{f.relative_to(lake)}", "--file", str(f), "--local"], check=True, cwd=w, stdout=subprocess.DEVNULL, env=E)
    p = subprocess.Popen(["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", str(P)], cwd=w, stdout=open(w / "log", "w"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True, env=E)
    try:
        for _ in range(150):
            if "Ready on" in (w / "log").read_text(): break
            time.sleep(.2)
        jobs = [q for i in range(3) for k, q in enumerate(Q) for q in ([q, BAD[k % 3]] if k % 2 else [q])]
        with ThreadPoolExecutor(6) as ex: got = list(ex.map(ask, jobs))
        ok = bad = err = 0
        for q, g in zip(jobs, got):
            if q in BAD: err += str(g).startswith("ERR"); bad += not str(g).startswith("ERR")
            elif norm(g) == norm(want[Q.index(q)]): ok += 1
            else: bad += 1; print("MISMATCH", q, str(g)[:200], str(want[Q.index(q)])[:200])
        s = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{P}/stat").read()); s.pop("log"); print(f"{ok} correct, {err} expected errors, {bad} wrong", s); sys.exit(bad > 0)
    finally: os.killpg(p.pid, signal.SIGTERM); p.wait()
