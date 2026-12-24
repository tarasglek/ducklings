"""io-compare.py LAKE DIST DUCKDB [CONNECTIONS]: request timelines of native DuckDB and of the Worker for the same queries.

Both read the same files from the same local server, which delays every request by 30 ms and records when each one starts and
ends. Native runs with one worker thread and CONNECTIONS async threads. Every query starts with an empty file cache."""
import json, os, pathlib, shutil, signal, subprocess, sys, tempfile, time, urllib.request
H = pathlib.Path(__file__).resolve().parent; lake, dist, duck = (os.path.abspath(x) for x in sys.argv[1:4]); N = sys.argv[4] if len(sys.argv) > 4 else "6"
P, S = 18795, 18796; B = f"http://127.0.0.1:{S}"; E = {**os.environ, "RTT_MS": "30", "WRANGLER_SEND_METRICS": "false"}
Q = {"full text scan": "SELECT count(*) FROM l.block WHERE text ILIKE '%nginx%'", "10 texts by id": "SELECT n, length(text) FROM l.block WHERE n IN (4000,8000,14000,33000,39000,44000,50000,54000,67000,79000)",
     "limit 3": "SELECT count(*) FROM (SELECT text FROM l.block LIMIT 3)", "small column": "SELECT host, count(*) FROM l.block GROUP BY 1", "join": "SELECT role, sum(length(text)) FROM l.block JOIN l.entry USING (n) GROUP BY 1"}
def get(u, d=None): return urllib.request.urlopen(urllib.request.Request(u, data=d and d.encode()), timeout=200).read()
def show(who, L):
    ev = sorted([(e[4], 1) for e in L] + [(e[5], -1) for e in L]); c = m = 0
    for _, d in ev: c += d; m = max(m, c)
    print(f"| {who} | {len(L)} | {sum(e[3] for e in L) / 1e6:.1f} | {max(e[5] for e in L) - min(e[4] for e in L)} | {m} |")
    if os.environ.get("V"): print("    " + " ".join(f"{e[2] / 1e6:.1f}+{e[3] / 1e6:.1f}[{e[4] - L[0][4]}-{e[5] - L[0][4]}]" for e in L[:30]))
srv = subprocess.Popen(["node", str(H / "server.mjs"), lake, str(S)], env=E); time.sleep(.5)
try:
    with tempfile.TemporaryDirectory(dir=pathlib.Path.home() / ".cache") as t:
        w = pathlib.Path(t); (w / "wasm").mkdir()
        for a, b in ((f"{dist}/duckdb-workers-ducklake.wasm", "dl.wasm"), (f"{dist}/duckdb-workers-ducklake.js", "wasm/duckdb-workers.js"), (os.environ["DUCKLINGS_LIB"], "lib.js"), (H / "worker.mjs", "w.mjs"), (H.parent / "src/http/r2-fetch.mjs", "r2-fetch.mjs")): shutil.copy(a, w / b)
        (w / "wrangler.toml").write_text(f'name="cmp"\nmain="w.mjs"\ncompatibility_date="2026-12-01"\n[vars]\nBASE="{B}"\nHINTS="1"\n')
        for k, q in Q.items():
            print(f"\n{k}\n\n| | requests | MB | first to last byte, ms | most at once |\n|---|---|---|---|---|")
            subprocess.run([duck, "-c", f"SET threads=1; SET async_threads={N}; LOAD httpfs; LOAD ducklake; LOAD sqlite; ATTACH 'ducklake:sqlite:{lake}/cat.db' AS l (DATA_PATH '{B}/lake/', OVERRIDE_DATA_PATH true, READ_ONLY);", "-c", q], check=True, stdout=subprocess.DEVNULL)
            show("native", json.loads(get(B + "/stat"))["log"])
            p = subprocess.Popen(["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", str(P)], cwd=w, stdout=open(w / "log", "w"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True, env=E)
            try:
                for _ in range(150):
                    if "Ready on" in (w / "log").read_text(): break
                    time.sleep(.2)
                u = f"http://127.0.0.1:{P}/sql"; get(u, "SELECT 1"); get(B + "/stat"); get(u, q); show("Worker", json.loads(get(B + "/stat"))["log"])
            finally: os.killpg(p.pid, signal.SIGTERM); p.wait(); time.sleep(.5)
finally: srv.kill()
