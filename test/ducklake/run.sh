#!/bin/bash
# Run the DuckLake test suite on a SQLite catalog, one process per test, and
# compare what did not pass with a baseline.
#
# usage: run.sh UNITTEST DUCKLAKE_DIR OUT_DIR [BASELINE]
#
# One DuckDB thread, as in a Worker. httpfs is left out: these tests use local
# files. With a baseline, tests it lists as skipped or excluded are not run: most
# of them wait a minute for a SQLite lock first.
set -euo pipefail
export LC_ALL=C
export U=$(realpath "$1") D=$(realpath "$2") O=$(realpath -m "$3")
base=$(realpath "${4:-/dev/null}")
rm -rf "$O/log"; mkdir -p "$O/log"
jq '.statically_loaded_extensions -= ["httpfs"] | .on_init = "SET threads=1;"' \
	"$D/test/configs/sqlite.json" >"$O/config.json"

one() {
	log=$O/log/${1//\//_}
	rc=0
	timeout "${TIMEOUT:-90}" "$U" --test-dir "$D" --test-config "$O/config.json" "$1" >"$log" 2>&1 || rc=$?
	if [ $rc = 124 ]; then echo "timeout $1"
	elif [ $rc != 0 ]; then echo "fail $1"
	elif grep -q "^All tests passed" "$log"; then echo "pass $1"
	elif grep -q "^All tests were skipped" "$log"; then echo "skip $1"
	elif grep -q "^No tests ran" "$log"; then echo "excluded $1"
	else echo "unknown $1"; fi
}
export -f one

cd "$D"
find test/sql -name "*.test" -o -name "*.test_slow" | sort |
	comm -23 - <(sed -nE "s/^(skip|excluded) //p" "$base" | sort) |
	xargs -P "${JOBS:-$(nproc)}" -I{} bash -c 'one "$1"' _ {} | sort >"$O/results"
cut -d" " -f1 "$O/results" | uniq -c
# Anything that is not a pass, so that a test cannot silently stop running.
sed -n "/^pass /!p" "$O/results" >"$O/not-passed"
if [ -s "$base" ]; then
	comm -13 "$base" "$O/not-passed" >"$O/new"
	echo "not in the baseline: $(wc -l <"$O/new")"
	cat "$O/new"
	[ ! -s "$O/new" ]
fi
