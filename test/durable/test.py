"""Compare DuckDB in a Durable Object with native DuckDB on the same lake:
the answers, and which data files are opened.

usage: test.py WORKERD DUCKDB BUNDLE

DUCKDB is a native duckdb with ducklake, sqlite and httpfs installed. BUNDLE is
the output of scripts/snapshot.mjs; its lib.js, wasm/ and dl.wasm are used.
Needs node.
"""
import json, os, shutil, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request

workerd, duckdb, bundle = map(os.path.abspath, sys.argv[1:4])
here = os.path.dirname(os.path.abspath(__file__))
repo = here + "/../.."
PORT, FILES = 8995, 8996
ONE_FILE = "SELECT id, label, amount FROM l.fact WHERE id BETWEEN 1230 AND 1234 ORDER BY id"
QUERIES = [
    "SELECT count(*) n, sum(id) s, count(label) l, min(amount) a, max(amount) z FROM l.fact",
    ONE_FILE,
    "SELECT label, count(*) n FROM l.fact WHERE id % 1000 = 0 GROUP BY ALL ORDER BY ALL",
    "SELECT d.name, sum(f.amount)::VARCHAR s FROM l.fact f JOIN l.dim d ON f.id % 3 = d.k GROUP BY ALL ORDER BY ALL",
    "SELECT count(*) n FROM l.v",
    "SELECT l.plusone(41) x",
    "SELECT count(*) n FROM l.fact AT (VERSION => 10)",
    "SELECT max(snapshot_id) s, count(*) n FROM ducklake_snapshots('l')",
    "SELECT table_name, comment, estimated_size FROM duckdb_tables() WHERE database_name = 'l' ORDER BY ALL",
    "SELECT column_name, data_type, comment FROM duckdb_columns() WHERE database_name = 'l' ORDER BY ALL",
    "SELECT file_count, file_size_bytes, delete_file_count FROM ducklake_table_info('l') ORDER BY ALL",
]
# 128 encrypted files, NULLs, integers a JavaScript number cannot hold, and a delete file
LAKE = """
ATTACH 'ducklake:sqlite:catalog.db' AS l (DATA_PATH 'lake/', ENCRYPTED true, DATA_INLINING_ROW_LIMIT 0);
CREATE TABLE l.fact(id BIGINT, label VARCHAR, amount BIGINT);
CREATE TABLE l.dim AS SELECT i AS k, 'd'||i AS name FROM range(3) t(i);
COMMENT ON TABLE l.fact IS 'table tag';
COMMENT ON COLUMN l.fact.label IS 'column tag';
CREATE VIEW l.v AS SELECT id FROM l.fact;
CREATE MACRO l.plusone(a) AS a+1;
""" + "".join(
    f"INSERT INTO l.fact SELECT i, CASE WHEN i%7=0 THEN NULL ELSE 'it''s '||i END, 9007199254740993+i FROM range({n},{n + 100}) t(i);\n"
    for n in range(0, 12800, 100)
) + "DELETE FROM l.fact WHERE id = 7000;"


def post(path, body, port=PORT):
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body.encode()), timeout=120) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def attach(catalog, data):
    return f"ATTACH 'ducklake:sqlite:{catalog}' AS l (DATA_PATH '{data}', OVERRIDE_DATA_PATH true, READ_ONLY)"


def text(rows):
    return [{k: v if v is None else str(v) for k, v in row.items()} for row in rows]


def files():
    with urllib.request.urlopen(f"http://127.0.0.1:{FILES}/stat") as r:
        return {e[1] for e in json.load(r)["log"]}


def run_native(sql):
    script = f"LOAD ducklake; LOAD sqlite; LOAD httpfs; {sql};"
    return subprocess.run([duckdb, "-json", "-c", script], stdout=subprocess.PIPE, text=True, check=True, cwd=tmp).stdout


def native(sql):
    out = run_native(f"{attach('catalog.db', DATA)}; {sql}")
    return text(json.loads(out[out.index("["):]))


def serve():
    p = subprocess.Popen([workerd, "serve", "config.capnp", "--experimental", f"-shttp=127.0.0.1:{PORT}", f"-dstate={tmp}/objects"],
                         env={**os.environ, "ATTACH": attach("durable", DATA)}, cwd=tmp)
    time.sleep(1.5)
    return p


DATA = f"http://127.0.0.1:{FILES}/lake/"
tmp = tempfile.mkdtemp()
os.mkdir(tmp + "/objects")
shutil.copytree(bundle + "/wasm", tmp + "/wasm")
for f in (bundle + "/lib.js", bundle + "/dl.wasm", repo + "/src/sqlite/durable_sqlite.mjs",
          repo + "/src/http/r2-fetch.mjs", here + "/worker.mjs", here + "/config.capnp"):
    shutil.copy(f, tmp)
run_native(LAKE)
with sqlite3.connect(tmp + "/catalog.db") as c:  # the files are read over HTTP from here on
    c.execute("UPDATE ducklake_data_file SET path = replace(path, 'lake/', ?) WHERE NOT path_is_relative", (DATA,))
fs = subprocess.Popen(["node", repo + "/bench/server.mjs", tmp, str(FILES)])
w = serve()
failed = 0
try:
    dump = [s for s in sqlite3.connect(tmp + "/catalog.db").iterdump() if s not in ("BEGIN TRANSACTION;", "COMMIT;")]
    status, body = post("/import", json.dumps(dump))
    assert status == 200, body
    for run in ("first", "after restart"):
        for sql in QUERIES:
            files()
            t = time.time()
            status, body = post("/", sql)
            t = time.time() - t
            opened = files()
            want, want_opened = native(sql), files()
            ok = status == 200 and text(json.loads(body)) == want and opened == want_opened and (sql != ONE_FILE or len(opened) == 1)
            failed += not ok
            print(f"{'ok ' if ok else 'BAD'} {t * 1000:6.0f} ms {len(opened):4} files  {sql[:80]}")
            if not ok:
                print("   got ", len(opened), body[:600], "\n   want", len(want_opened), str(want)[:400])
        status, body = post("/", "SELECT * FROM l.missing")
        assert status == 500 and "Table with name missing does not exist" in body, body
        w.terminate(), w.wait()
        if run == "first":
            w = serve()
finally:
    w.kill(), fs.kill(), shutil.rmtree(tmp)
sys.exit(failed != 0)
