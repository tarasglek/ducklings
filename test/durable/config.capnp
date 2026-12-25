using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .lake),
    (name = "state", disk = (writable = true)),
    (name = "internet", network = (allow = ["public", "private"])),
  ],
  sockets = [(name = "http", http = (), service = "main")],
);

const lake :Workerd.Worker = (
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
    (name = "lib.js", esModule = embed "lib.js"),
    (name = "wasm/duckdb-workers.js", esModule = embed "wasm/duckdb-workers.js"),
    (name = "durable_sqlite.mjs", esModule = embed "durable_sqlite.mjs"),
    (name = "r2-fetch.mjs", esModule = embed "r2-fetch.mjs"),
    (name = "dl.wasm", wasm = embed "dl.wasm"),
  ],
  compatibilityDate = "2026-01-01",
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [(className = "Lake", uniqueKey = "lake", enableSql = true)],
  durableObjectStorage = (localDisk = "state"),
  bindings = [
    (name = "LAKE", durableObjectNamespace = "Lake"),
    (name = "ATTACH", fromEnvironment = "ATTACH"),
  ],
);
