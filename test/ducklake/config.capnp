using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .catalog),
    (name = "state", disk = (writable = true)),
  ],
  sockets = [(name = "http", http = (), service = "main")],
);

const catalog :Workerd.Worker = (
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
    (name = "durable_sqlite.mjs", esModule = embed "../../src/sqlite/durable_sqlite.mjs"),
  ],
  compatibilityDate = "2026-01-01",
  # DuckDB runs outside the object here, so an eviction would cut its connections.
  durableObjectNamespaces = [
    (className = "Catalog", uniqueKey = "catalog", enableSql = true, preventEviction = true),
  ],
  durableObjectStorage = (localDisk = "state"),
  bindings = [(name = "CATALOG", durableObjectNamespace = "Catalog")],
);
