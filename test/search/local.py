"""Search a prepared lake in local workerd and compare with FTS5 (pilake's search.db). Prints numbers, never text.
usage: local.py WORKERD BUNDLE LAKE SEARCH_DB QUERIES [mail]"""
import json, os, re, shutil, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request
workerd, bundle, lake, sdb, qfile = map(os.path.abspath, sys.argv[1:6])
mail = sys.argv[6:] == ["mail"]; here = os.path.dirname(os.path.abspath(__file__)); repo = here + "/../.."
PORT, FILES, NOW = 8895, 8896, "2026-12-25T16:00:00"
def call(path, body):
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", body.encode(), headers={"authorization": "Bearer local"})
    try:
        with urllib.request.urlopen(r, timeout=180) as x: return json.loads(x.read())
    except urllib.error.HTTPError as e: return json.loads(e.read())
def words(q):
    out = []
    for i, s in enumerate(q.split('"')): out += [s] if i % 2 else s.split()
    return " ".join(f'"{w}"' for w in out if any(c.isalnum() for c in w))
BEST = """WITH hit AS MATERIALIZED (SELECT rowid AS r, -bm25(word) AS s FROM word WHERE word MATCH ?1),
 scored AS (SELECT doc.*, s * weight * (0.5 + 0.5 / (1 + max(0, julianday(?2) - coalesce(julianday(ts), 0)) / 90)) AS score FROM hit JOIN doc ON doc.rowid = r),
 session AS (SELECT *, max(score) FROM scored GROUP BY host, file)
 SELECT host, file, n, score, max(score) FROM session GROUP BY coalesce(id, host || file) ORDER BY score DESC LIMIT 10"""
MAIL = """SELECT id, '', 0, s * (0.5 + 0.5 / (1 + max(0, julianday(?2) - julianday(ts)) / 90)) AS score
 FROM (SELECT rowid AS r, -bm25(word) AS s FROM word WHERE word MATCH ?1) JOIN doc ON doc.rowid = r ORDER BY score DESC LIMIT 10"""
tmp = tempfile.mkdtemp(dir=os.path.expanduser("~/.cache/dlwasm/search")); os.mkdir(tmp + "/objects"); shutil.copytree(bundle + "/wasm", tmp + "/wasm")
for f in (bundle + "/lib.js", bundle + "/dl.wasm", repo + "/src/sqlite/durable_sqlite.mjs", repo + "/src/http/r2-fetch.mjs", repo + "/src/search/fts.mjs", here + "/worker.mjs"): shutil.copy(f, tmp)
shutil.copy(repo + "/src/search/" + ("mail.mjs" if mail else "pi.mjs"), tmp + "/search.mjs")
conf = open(repo + "/test/durable/config.capnp").read()
conf = conf.replace('(name = "dl.wasm"', '(name = "fts.mjs", esModule = embed "fts.mjs"),\n    (name = "search.mjs", esModule = embed "search.mjs"),\n    (name = "dl.wasm"').replace('(name = "ATTACH", fromEnvironment = "ATTACH"),', '(name = "ATTACH", fromEnvironment = "ATTACH"), (name = "TOKEN", text = "local"), (name = "MEMORY", fromEnvironment = "MEMORY"), (name = "SETTINGS", fromEnvironment = "SETTINGS"),')
open(tmp + "/config.capnp", "w").write(conf)
attach = f"ATTACH 'ducklake:sqlite:durable' AS l (DATA_PATH 'http://127.0.0.1:{FILES}/data/', OVERRIDE_DATA_PATH true, READ_ONLY)"
fs = subprocess.Popen(["node", repo + "/bench/server.mjs", lake, str(FILES)])
def serve():
    p = subprocess.Popen([workerd, "serve", "config.capnp", "--experimental", f"-shttp=127.0.0.1:{PORT}", f"-dstate={tmp}/objects"], env={"MEMORY": "45MB", "SETTINGS": "", **os.environ, "ATTACH": attach}, cwd=tmp); time.sleep(1.5); return p
def rss(p): return int(re.search(r"VmHWM:\s+(\d+)", open(f"/proc/{p.pid}/status").read())[1]) // 1024
w = serve(); bad = 0; fresh = os.environ.get("FRESH")
try:
    c = sqlite3.connect(f"file:{lake}/cat.db?mode=ro", uri=True)
    dump = [s for s in c.iterdump() if s not in ("BEGIN TRANSACTION;", "COMMIT;")]
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}/import", json.dumps(dump).encode(), headers={"authorization": "Bearer local"}); urllib.request.urlopen(r).read(); time.sleep(1)
    fts = sqlite3.connect(f"file:{sdb}?mode=ro", uri=True)
    for k, q in enumerate(open(qfile).read().splitlines()):
        if fresh and k: w.terminate(); w.wait(); w = serve()
        t = time.time(); want = [(r[0], r[1], r[2], r[3]) for r in fts.execute(MAIL if mail else BEST, (words(q), NOW))]; tf = time.time() - t
        for again in range(2):
            got = call("/search", json.dumps({"q": q, "now": NOW})); s = got["stat"]
            if "error" in got: res = "ERR " + got["error"][:230].replace("\n", " ")
            else:
                g = [(x["id"], "", 0, x["score"]) if mail else (x["host"], x["file"], x["n"], x["score"]) for x in got["rows"]]
                same = len(g) == len(want) and all(abs(a[3] - b[3]) <= 1e-5 * abs(b[3]) for a, b in zip(g, want)) and {x[:3] for x in g} == {x[:3] for x in want}
                res = "same" if same else f"DIFF {len(g)} {len(want)} {len({x[:3] for x in g} & {x[:3] for x in want})}"
                if same and not all(x["text"] for x in got["rows"]): res = "no snippet"
            bad += res != "same"
            print(f"q{k} {len(q.split())}w {res:5} {s['ms']:6} ms start {s.get('start')} req {s.get('requests')} {(s.get('bytes') or 0)/1e6:6.1f} MB wasm {s.get('wasmMB')} rss {rss(w)} fts5 {tf*1000:.0f} rows {s.get("catalogRows")} {s.get("steps")}", flush=True)
finally:
    w.kill(); fs.kill(); shutil.rmtree(tmp)
print("bad", bad); sys.exit(bad != 0)
