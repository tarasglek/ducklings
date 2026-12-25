#!/bin/bash
# Run the DuckLake test suite with the catalog in Durable Objects of a local
# workerd.
#
# usage: durable.sh BUILD_DIR DUCKLAKE_DIR SQLITE_DIR OUT_DIR [BASELINE]
#
# BUILD_DIR is a native DuckDB build with unittest, ducklake and
# sqlite_scanner. It is not changed: only a copy of libduckdb.so is linked again,
# with the adapter.
set -euo pipefail
here=$(dirname "$(realpath "$0")")
src=$here/../../src/sqlite
build=$(realpath "$1") ducklake=$(realpath "$2") sqlite=$(realpath "$3")
out=$(realpath -m "$4") base=${5:-/dev/null}
servers=8 port=8980
mkdir -p "$out"

gcc -O2 -Wall -Wextra -fPIC -c -I"$sqlite/src/sqlite" -I"$src" "$src/durable_sqlite.c" -o "$out/durable_sqlite.o"
g++ -O2 -Wall -Wextra -fPIC -c -I"$src" "$here/host.cpp" -o "$out/host.o"
wrap=$(nm "$out/durable_sqlite.o" | sed -n 's/.* T __wrap_/-Wl,--wrap=/p' | tr '\n' ' ')
(cd "$build/src" && eval "$(sed "s# -o libduckdb.so # -o $out/libduckdb.so $wrap $out/durable_sqlite.o $out/host.o #" \
	CMakeFiles/duckdb.dir/link.txt | tail -1)")

cat >"$out/unittest" <<EOF
#!/bin/bash
export DURABLE_PORT=\$(($port + \$\$ % $servers)) LD_LIBRARY_PATH=$out
exec $build/test/unittest "\$@"
EOF
chmod +x "$out/unittest"

# One workerd runs all its objects on one thread, so start several.
state=$(mktemp -d -p /dev/shm)
trap 'kill $(jobs -p); wait; rm -rf "$state"' EXIT
for ((i = 0; i < servers; i++)); do
	mkdir "$state/$i"
	"${WORKERD:-workerd}" serve "$here/config.capnp" --experimental \
		-shttp=127.0.0.1:$((port + i)) -dstate="$state/$i" >"$out/workerd$i.log" 2>&1 &
done
sleep 2
gcc -O1 -g -fsanitize=address,undefined $wrap -I"$sqlite/src/sqlite" "$here/adapter_test.c" "$out/durable_sqlite.o" \
	"$out/host.o" "$sqlite/src/sqlite/sqlite3.c" -lstdc++ -lm -o "$out/adapter_test"
DURABLE_PORT=$port "$out/adapter_test"
TIMEOUT=300 "$here/run.sh" "$out/unittest" "$ducklake" "$out" "$base"
