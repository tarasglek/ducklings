#!/usr/bin/env python3
"""bench.py [--rounds N] [--rtt MS] [--config K=V,K=V] [--io http|http+hints|r2|r2+hints] LAKE_DIR DIST_DIR...   Compare builds: size, CPU, wall time, requests, bytes, answers.
CPU is workerd's user+system time over all threads. Needs `wrangler` and `node` on PATH."""
import argparse, hashlib, json, os, shutil, signal, socket, statistics, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request, pathlib
H = pathlib.Path(__file__).resolve().parent; HZ = os.sysconf("SC_CLK_TCK"); P1, P2 = 18795, 18796
a = argparse.ArgumentParser(); a.add_argument("lake"); a.add_argument("dist", nargs="+"); a.add_argument("--rounds", type=int, default=3); a.add_argument("--rtt", default="0"); a.add_argument("--config", default=""); a.add_argument("--io", default="r2+hints", choices=["http", "http+hints", "r2", "r2+hints"], help="how the Worker reads files"); a.add_argument("--lib", default=os.environ.get("DUCKLINGS_LIB")); a.add_argument("-v", action="store_true"); a = a.parse_args(); a.lake = os.path.abspath(a.lake)
S = ["avahi", "error", "docker nginx", "parquet OR avahi", '"error docker"']
Q = ["SELECT model, sum(tokens) t, count(*) n FROM l.entry GROUP BY 1 ORDER BY 1", "SELECT count(*) n, sum(length(text)) s FROM l.block WHERE text ILIKE '%nginx%'",
     "SELECT role, sum(length(text)) s FROM l.block JOIN l.entry USING (n) GROUP BY 1 ORDER BY 1", "SELECT n, tokens FROM l.entry ORDER BY tokens DESC, n LIMIT 5"]
def get(p, d=None, port=P1):
    try: return urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{p}", data=d and d.encode()), timeout=300).read()
    except urllib.error.HTTPError as e: sys.exit(f"{p} {d or ''}: {e.code} {e.read().decode()[:600]}")
R2 = a.io.startswith("r2"); BASE = "https://lake" if R2 else f"http://127.0.0.1:{P2}"
def pids(g): return [int(p) for p in subprocess.run(["pgrep", "-g", str(g), "workerd"], capture_output=True, text=True).stdout.split()]
def cpu(ps):
    t = 0
    for p in ps: f = open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split(); t += int(f[11]) + int(f[12])
    return t * 1000 / HZ
def one(dist, tmp):
    w = pathlib.Path(tmp) / hashlib.md5(dist.encode()).hexdigest()[:6]
    if not w.exists():
        (w / "wasm").mkdir(parents=True); shutil.copy(f"{dist}/duckdb-workers-ducklake.wasm", w / "dl.wasm"); shutil.copy(f"{dist}/duckdb-workers-ducklake.js", w / "wasm/duckdb-workers.js"); shutil.copy(a.lib, w / "lib.js"); shutil.copy(H / "worker.mjs", w / "w.mjs"); shutil.copy(H.parent / "src/http/r2-fetch.mjs", w)
        (w / "wrangler.toml").write_text(f'name="bench"\nmain="w.mjs"\ncompatibility_date="2026-12-01"\n[vars]\nBASE="{BASE}"\nRTT_MS="{a.rtt}"\nHINTS="{int("hints" in a.io)}"\nCONFIG="{a.config}"\n' + ('[[r2_buckets]]\nbinding="LAKE"\nbucket_name="lake"\n' if R2 else ""))
    pr = subprocess.Popen(["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", str(P1), "--persist-to", str(pathlib.Path(tmp) / "state")], cwd=w, stdout=open(w / "log", "w"), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True, env={**os.environ, "WRANGLER_SEND_METRICS": "false"})
    try:
        for _ in range(150):
            if "Ready on" in (w / "log").read_text(): break
            time.sleep(.2)
        time.sleep(1.5); ps = pids(pr.pid); get("/stat"); r = {}; h = hashlib.md5()
        def ph(k, jobs):
            c, t = cpu(ps), time.time()
            for j in jobs: h.update(get(*j))
            s = json.loads(get("/stat")); r[k] = dict(wall=(time.time() - t) * 1e3 / len(jobs), cpu=(cpu(ps) - c) / len(jobs), req=s["n"] / len(jobs), mb=s["bytes"] / 1e6 / len(jobs), hinted=s["hinted"] / len(jobs), used=s["used"] / len(jobs))
            if a.v: print(k, s["log"][:80], file=sys.stderr)
        se = [("/?q=" + urllib.parse.quote(q),) for q in S]; sq = [("/sql", q) for q in Q]
        ph("first search", se[:1]); ph("search", se * 3); ph("sql", sq * 3)
        r["answers"] = h.hexdigest()[:8]; r["rss"] = max(int(l.split()[1]) // 1024 for p in ps for l in open(f"/proc/{p}/status") if l.startswith("VmHWM")); return r
    finally: os.killpg(pr.pid, signal.SIGTERM); pr.wait(); time.sleep(.5)
signal.signal(signal.SIGTERM, lambda *_: sys.exit("terminated"))
for p in (P1, P2):
    with socket.socket() as k:
        if k.connect_ex(("127.0.0.1", p)) == 0: sys.exit(f"port {p} is in use (servers left from an earlier run?)")
srv = subprocess.Popen(["node", str(H / "server.mjs"), a.lake, str(P2)], env={**os.environ, "RTT_MS": a.rtt})
try:
    with tempfile.TemporaryDirectory(dir=pathlib.Path.home() / ".cache") as tmp:
        if R2:
            for f in pathlib.Path(a.lake).rglob("*"):
                if f.is_file(): subprocess.run(["wrangler", "r2", "object", "put", f"lake/{f.relative_to(a.lake)}", "--file", str(f), "--local", "--persist-to", f"{tmp}/state"], check=True, cwd=tmp, stdout=subprocess.DEVNULL, env={**os.environ, "WRANGLER_SEND_METRICS": "false"})
        time.sleep(.5); R = {d: [] for d in a.dist}
        for _ in range(a.rounds):
            for d in a.dist: R[d].append(one(d, tmp))
        print("| build | MB | phase | wall ms | CPU ms | requests | hinted / used | MB read | RSS MB | answers |\n|---|---|---|---|---|---|---|---|---|---|")
        for d, x in R.items():
            for k in ("first search", "search", "sql"):
                m = {f: statistics.median(y[k][f] for y in x) for f in x[0][k]}
                print(f"| {pathlib.Path(d).name} | {os.path.getsize(d + '/duckdb-workers-ducklake.wasm') / 1e6:.1f} | {k} | {m['wall']:.0f} | {m['cpu']:.0f} | {m['req']:.1f} | {m['hinted']:.1f} / {m['used']:.1f} | {m['mb']:.1f} | {statistics.median(y['rss'] for y in x):.0f} | {'/'.join(sorted({y['answers'] for y in x}))} |")
finally: srv.kill()
