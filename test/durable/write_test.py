"""Write a lake with DuckDB in a Durable Object: the catalog into the object,
the files into R2. Then compare it with a lake that native DuckDB wrote with
the same statements, and let native DuckDB read the catalog of the object.

usage: write_test.py NODE_MODULES DUCKDB BUNDLE

NODE_MODULES has miniflare. DUCKDB and BUNDLE are as for test.py. Needs node.
"""
import glob, json, os, shutil, signal, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request

modules, duckdb, bundle = map(os.path.abspath, sys.argv[1:4])
here = os.path.dirname(os.path.abspath(__file__))
repo = here + "/../.."
PORT = 8997
OPTIONS = "ENCRYPTED true"
ATTACH = f"""CREATE SECRET (TYPE r2, ENDPOINT 'lake.r2.cloudflarestorage.com', URL_STYLE 'path');
ATTACH 'ducklake:sqlite:durable' AS l (DATA_PATH 'r2://lake/data/', {OPTIONS})"""
WRITES = [
    "CREATE TABLE l.t(id BIGINT, s VARCHAR, d DECIMAL(38,2), b BLOB, a INTEGER[])",
    "INSERT INTO l.t SELECT 9007199254740993+i, CASE WHEN i%7=0 THEN NULL ELSE 'it''s '||i END, i/3, 'x'::BLOB, [i,NULL] FROM range(5000) t(i)",
    "INSERT INTO l.t VALUES (1, 'inlined in the catalog', 0.5, '\\x00\\xFF'::BLOB, []), (-2, '', NULL, NULL, NULL)",
    "UPDATE l.t SET s = 'new' WHERE id % 100 = 0",
    "DELETE FROM l.t WHERE id % 10 = 3",
    "BEGIN", "INSERT INTO l.t SELECT i, 'gone', 0, NULL, NULL FROM range(3000) t(i)", "SELECT count(*) n FROM l.t", "ROLLBACK",
    "BEGIN", "CREATE TABLE l.u AS SELECT i, i%5 AS p FROM range(1000) t(i)", "DELETE FROM l.t WHERE id < 0", "SELECT count(*) n FROM l.u", "COMMIT",
    "ALTER TABLE l.t ADD COLUMN extra INTEGER DEFAULT 7",
    "ALTER TABLE l.u SET PARTITIONED BY (p)",
    "INSERT INTO l.u SELECT i, i%5 FROM range(1000, 2000) t(i)",
    "CREATE VIEW l.v AS SELECT p, count(*) n FROM l.u GROUP BY p",
    "CREATE TABLE l.big AS SELECT i, md5(i::VARCHAR) m, md5((-i)::VARCHAR) n FROM range(300000) t(i)",  # several parts
    "CALL ducklake_flush_inlined_data('l')",
    "CALL ducklake_merge_adjacent_files('l')",
    "CALL ducklake_expire_snapshots('l', older_than => now())",
    "CALL ducklake_cleanup_old_files('l', cleanup_all => true)",
]
READS = [
    "SELECT * FROM l.t ORDER BY ALL",
    "SELECT * FROM l.v ORDER BY ALL",
    "SELECT count(*) n, count(DISTINCT m) m, max(n) x, sum(i) s FROM l.big",
    "SELECT count(*) n FROM l.t WHERE extra = 7",
    "SELECT table_name, file_count, delete_file_count FROM ducklake_table_info('l') ORDER BY ALL",
]


def post(sql, path="/"):
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", sql.encode()), timeout=120) as r:
            return json.load(r) if path == "/" else None
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{sql[:80]}: {e.read().decode()[:1500]}") from None


def refused(sql, message):
    try:
        post(sql)
    except RuntimeError as e:
        assert message in str(e), e
    else:
        raise AssertionError("worked: " + sql)


def text(rows):
    return [{k: v if v is None else json.dumps(v) if isinstance(v, (list, dict)) else str(v) for k, v in row.items()} for row in rows]


def native(attach, statements):
    out = subprocess.run([duckdb, "-json", "-c", f"LOAD ducklake; LOAD sqlite; LOAD httpfs; {attach}; {'; '.join(statements)};"],
                         stdout=subprocess.PIPE, text=True, check=True, cwd=tmp).stdout
    decoder, rows, at = json.JSONDecoder(), [], 0
    while (at := out.find("[", at)) >= 0:
        row, at = decoder.raw_decode(out, at)
        rows.append(text(row))
    return rows


def serve():
    p = subprocess.Popen(["node", here + "/serve.mjs", tmp, str(PORT)], stdout=subprocess.PIPE, text=True, start_new_session=True,
                         env={**os.environ, "NODE_PATH": modules, "ATTACH": ATTACH})
    while p.stdout.readline() != "ready\n":
        assert p.poll() is None
    return p


def crash(p):
    os.killpg(p.pid, signal.SIGKILL)
    p.wait()
    time.sleep(0.5)


def casts(sql):  # JSON has no blobs, decimals or lists that both sides print alike
    return sql.replace("SELECT * FROM l.t", "SELECT id, s, d::VARCHAR d, hex(b) b, a::VARCHAR a, extra FROM l.t")


def copy(table, name):
    """Copy the SQLite file below objects/ that has this table."""
    for f in glob.glob(tmp + "/objects/**/*.sqlite", recursive=True):
        for old in glob.glob(tmp + "/" + name + "*"):
            os.remove(old)
        for suffix in ("", "-wal"):
            if os.path.exists(f + suffix):
                shutil.copy(f + suffix, tmp + "/" + name + suffix)
        db = sqlite3.connect(tmp + "/" + name)
        if db.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (table,)).fetchall():
            return db
    raise RuntimeError("no database has " + table)


def files():
    """The objects in the bucket with their etags, and the objects that the catalog refers to."""
    bucket = dict(copy("_mf_objects", "bucket.db").execute("SELECT key, etag FROM _mf_objects"))
    catalog = copy("ducklake_snapshot", "copy.db").execute("""
        SELECT 'data/' || s.path || t.path || f.path FROM (
            SELECT table_id, path, path_is_relative FROM ducklake_data_file
            UNION ALL SELECT table_id, path, path_is_relative FROM ducklake_delete_file
        ) f JOIN ducklake_table t USING (table_id) JOIN ducklake_schema s USING (schema_id)
        WHERE f.path_is_relative AND t.path_is_relative AND s.path_is_relative""").fetchall()
    return {"bucket": bucket, "catalog": {key for key, in catalog}}


tmp = tempfile.mkdtemp()
shutil.copytree(bundle + "/wasm", tmp + "/wasm")
for f in (bundle + "/lib.js", bundle + "/dl.wasm", here + "/worker.mjs", repo + "/src/sqlite/durable_sqlite.mjs",
          repo + "/src/http/r2-fetch.mjs"):
    shutil.copy(f, tmp)
reads = [casts(q) for q in READS]
w = serve()
try:
    for sql in WRITES:
        t = time.time()
        post(sql)
        print(f"ok  {(time.time() - t) * 1000:6.0f} ms  {sql[:100]}")
    want = native(f"ATTACH 'ducklake:sqlite:native.db' AS l (DATA_PATH 'native/', {OPTIONS})", [*WRITES, *reads])[-len(reads):]
    assert [text(post(q)) for q in reads] == want
    print("ok  same rows as native")

    stored = files()
    assert stored["bucket"].keys() == stored["catalog"], stored
    parts = max(int(etag.rpartition("-")[2]) for etag in stored["bucket"].values() if "-" in etag)
    assert parts > 1
    print(f"ok  the bucket has the {len(stored['catalog'])} files of the catalog and no others, one in {parts} parts")

    post(json.dumps(["CREATE TRIGGER refuse BEFORE INSERT ON ducklake_snapshot BEGIN SELECT RAISE(ABORT, 'refused'); END"]), "/import")
    refused("INSERT INTO l.t(id) SELECT i FROM range(4000) t(i)", "refused")
    post(json.dumps(["DROP TRIGGER refuse"]), "/import")
    assert files() == stored and [text(post(q)) for q in reads] == want
    print("ok  nothing changes when the catalog refuses a commit")

    big = "CREATE TABLE l.{} AS SELECT i, md5(i::VARCHAR) m, md5((-i)::VARCHAR) n FROM range(300000) t(i)"
    post("reply of complete", "/fail")
    refused(big.format("unknown"), "unknown outcome")
    now = files()
    assert now["catalog"] == stored["catalog"] and now["bucket"].keys() >= stored["bucket"].keys()
    print("ok  no commit when the reply to an upload is lost")

    post("part", "/fail")
    post(big.format("retried"))
    assert post("SELECT count(DISTINCT m) n FROM l.retried") == [{"n": 300000}]
    post("DROP TABLE l.retried")
    assert [text(post(q)) for q in reads] == want
    print("ok  a failed part is sent again")

    post("BEGIN")
    post("INSERT INTO l.t(id) SELECT i FROM range(4000) t(i)")
    crash(w)
    w = serve()
    assert [text(post(q)) for q in reads] == want
    print("ok  same rows after a crash in a transaction")

    post("INSERT INTO l.t(id) SELECT i FROM range(4000) t(i)")
    crash(w)
    w = serve()
    n = text(post(casts(READS[0])))
    assert len(n) == len(want[0]) + 4000
    print("ok  a commit survives a crash")

    copy("ducklake_snapshot", "copy.db")
    remote = f"ATTACH 'ducklake:sqlite:copy.db' AS l (DATA_PATH 'http://127.0.0.1:{PORT}/data/', OVERRIDE_DATA_PATH true, READ_ONLY)"
    assert native(remote, reads)[0] == n
    print("ok  native DuckDB reads the lake of the object")

    ours, theirs = [[k for k, in sqlite3.connect(tmp + "/" + db).execute(
        "SELECT encryption_key FROM ducklake_data_file UNION ALL SELECT encryption_key FROM ducklake_delete_file")]
        for db in ("copy.db", "native.db")]
    # the files of one statement share a key; ours has two more statements
    assert all(ours) and len(set(ours)) == len(set(theirs)) + 2 and not set(ours) & set(theirs)
    print(f"ok  {len(ours)} encrypted files with {len(set(ours))} keys, one per statement as native")
finally:
    crash(w), shutil.rmtree(tmp)
