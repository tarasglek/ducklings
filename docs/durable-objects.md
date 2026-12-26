# DuckLake in a Durable Object: what we tried and what we learned

December 2026. An experiment, not a product. The question: can one Cloudflare Durable Object own a DuckLake catalog in its SQLite, keep encrypted Parquet on R2, and run DuckDB itself?

**It works, but we did not adopt it.** For one person's data, a small server that serves the catalog with stock DuckDB (DuckLake over Quack), with files on R2 and DuckDB on each client, is simpler, has more memory and does not give Cloudflare the file keys. For text search, SQLite FTS5 on a local disk is much faster.

## Rules we worked by

1. DuckDB and DuckLake behave as normal. No changes to how they plan, prune, read or commit.
2. Nothing may depend on today's number of files or size of data.
3. As little code of our own as possible, at existing extension points.

## What is here

| Part | Where |
|---|---|
| Small wasm build: JSPI, native exceptions, function order from a profile | `scripts/build-duckdb.sh`, `pgo/` |
| Start from a memory snapshot | `scripts/snapshot.mjs` |
| DuckLake catalog on the object's SQLite | `src/sqlite/durable_sqlite.*` |
| DuckDB's S3 requests on an R2 binding; read-ahead and cache | `src/http/r2-fetch.mjs` |
| Ranked search | `src/search/`, index builders in `test/search/index/` |
| Tests in local workerd | `test/ducklake/`, `test/durable/`, `test/search/` |

## How it works

- **Catalog.** DuckLake uses its normal SQLite catalog. The adapter sends that SQL to `ctx.storage.sql`. We rejected a metadata manager of our own (too much code to maintain) and a SQLite VFS on object storage.
- **Commits.** An object can only run a transaction without interruption, but a DuckDB transaction waits for R2 in between. So writes are queued and run in one `transactionSync` at COMMIT. A read after a queued write replays the queue and undoes it, which is slow: one heavy test took 154 s, 6 s native.
- **Files before catalog.** A crash can leave a file that nothing refers to, never a reference to a missing file. There is no cleanup of such files.
- **Encryption.** Random numbers come from the host. Never write from a restored snapshot: it repeats the random state, and with it names, keys and nonces.
- **Search.** The object's own FTS5 splits words and makes snippets; DuckDB ranks from posting tables in the lake. Results equal SQLite FTS5's `bm25`.

## Results

Real Cloudflare:

| | median | p90 | max |
|---|---:|---:|---:|
| Join, warm, synthetic lake | 0.78 s | | |
| Scan, warm, synthetic lake | 1.02 s | | |
| Search 735,613 chat texts, 300 searches | ~1.5 s | | ~12 s |
| Search 319,542 mails, 333 searches | 3.4 s | 7.6 s | 16.5 s |

- Cold starts took 1.5 to 4.1 s, with one of 21.4 s. Two connections were lost after about 10 s; we never found out why.
- Every search returned the documents and scores of SQLite FTS5, apart from the order of equal scores.
- wasm memory reached 81 to 93 MB of the 128 MB limit.
- The two search indexes were in buckets in different regions, so their times cannot be compared directly.

Local (not Cloudflare):

- DuckLake's own suite in workerd: 907 of 914 tests as on ordinary SQLite. The rest hit the object's limit of 100 columns, WAL and locking differences, or were too slow.
- The same mail in SQLite FTS5 on a desktop CPU with 256 MB: 8 ms median warm, 228 ms cold, ranking only.

## Limits that matter

- **Memory.** 128 MB for wasm, JS and data. The largest cost in search is word positions. Read them only for documents that have every word, and take long phrases word by word, the rarest first. DuckDB's external file cache is off and wasm memory grows in steps of 2%.
- **A failed start leaks.** The next object in the isolate gets the same wasm memory. Close DuckDB on failure, and check for a catalog before opening it.
- **Rows read.** Cloudflare counts every catalog row that SQLite passes; the free tier has 5 million a day. DuckLake's catalog has no indexes, and outside a transaction it reads its snapshot and schema again for every statement. A few hundred test searches used 90% of a day. One transaction per search and one index on `ducklake_file_column_stats(table_id, column_id)` cut this about six times:

  | rows read per search, local | before | after |
  |---|---:|---:|
  | chat, 100 queries | 5,453 | 806 |
  | mail, 11 hard queries | 4,856 | 787 |

  With both, all 111 mail queries, twice each, still equalled SQLite FTS5 locally at a 40 MB DuckDB limit (wasm peak 81 MB). At 36 MB two run out of memory, with or without the change. It was never deployed.
- **Trust.** Whoever runs the object can read the catalog, and the catalog holds the file keys.
- **One lake per Worker.** The wasm module is shared by the isolate.

## Smaller or faster code

The README's fork notes have the size work. Afterwards we also tried, on the first join in a new V8 isolate (local Node):

- Splitting cold blocks out of hot functions, below LLVM: 55% of the bytes in functions that ran were in blocks that did not. Our splitter removed 306 KB of the 3.42 MB compiled before the first join finished, and the time stayed the same.
- A smaller set of optimizers together with splitting reached the first join 27 ms sooner (276 to 249 ms), but did not finish it sooner. It also changes plans, so it is not used.
- Time to first result was mostly the join and its reads, not compilation.

## Not done

Machine-facing API, catalog backup, cleanup of orphaned files, refresh of the search index.
