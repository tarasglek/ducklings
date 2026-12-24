#!/usr/bin/env bash
# Usage: make-lake.sh DIR   Synthetic encrypted DuckLake (SQLite catalog) plus an FTS5 index. Needs duckdb 2.0.1 and python3 with SQLite >= 3.43.
set -euo pipefail; here="$(cd "$(dirname "$0")" && pwd)"; mkdir -p "$1"; cd "$1"; rm -rf ./cat.db ./search.db ./lake ./raw.parquet
python3 -I "$here/make-lake.py"
"${DUCKDB:-duckdb}" -c "INSTALL ducklake; INSTALL sqlite; LOAD ducklake; LOAD sqlite;
ATTACH 'ducklake:sqlite:cat.db' AS l (DATA_PATH 'lake/', ENCRYPTED);
CALL l.set_option('parquet_row_group_size', ${ROWS_PER_GROUP:-2048});
CREATE TABLE raw AS SELECT * FROM read_csv('raw.tsv', delim='\t', quote='', escape='', header=true, columns={'n':'BIGINT','host':'VARCHAR','role':'VARCHAR','model':'VARCHAR','ts':'TIMESTAMP','tokens':'BIGINT','text':'VARCHAR'});
CREATE TABLE l.entry AS SELECT n,host,role,model,ts,tokens FROM raw; CREATE TABLE l.block AS SELECT n,host,text FROM raw;" > /dev/null
rm raw.tsv; du -h cat.db search.db lake | tail -4
