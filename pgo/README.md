# Profile-guided size

Compile the functions a workload uses for speed and the rest for size. The result was not faster than plain `-Oz`
in our tests (see the main README), so the default build does not use it.

1. Build with counters: `DUCKLINGS_JSPI=0 DUCKLINGS_EXTRA_EXPORTS="'___llvm_profile_write_buffer','___llvm_profile_get_size_for_buffer'," DUCKLINGS_MAX_MEMORY=1GB EMCC_CFLAGS="-O2 -fprofile-generate -mllvm -disable-vp=true -sINITIAL_MEMORY=64MB"`
2. Run the workload, then call `___llvm_profile_write_buffer` and save the bytes as `raw.profraw`.
3. `prof2txt.py raw.profraw app.proftext` converts it. The emsdk runtime writes a header that `llvm-profdata` rejects.
4. `coldlist.py app.proftext 921 cold.csv` lists the functions whose peak count is below 921.
5. `DUCKLINGS_COLD_LIST=$PWD/cold.csv bash scripts/build-duckdb.sh workers-ducklake`

`group.py in.wasm app.proftext 921 -` prints the share of code that is hot, warm and never run. Build with `DUCKLINGS_KEEP_NAMES=1` for it.
Static functions are named by path in the profile, so rewrite the build directory if it differs from the one that was profiled.
