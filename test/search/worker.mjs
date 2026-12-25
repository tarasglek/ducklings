// Search over a lake (search.mjs is src/search/pi.mjs or mail.mjs) whose catalog is in the object's SQLite. One lake per Worker.
import { DurableObject } from "cloudflare:workers";
import { init, DuckDB, getModule } from "./lib.js";
import wasm from "./dl.wasm";
import { DurableSqlite } from "./durable_sqlite.mjs";
import { createIO } from "./r2-fetch.mjs";
import { search } from "./search.mjs";

export class Lake extends DurableObject {
  #ready;
  #last = Promise.resolve();
  #born = Date.now();

  // The search tables are in a bucket of their own. The sessions can only be read: there is no way to write from here.
  #bucket() {
    const { CONTENT, SEARCH } = this.env;
    const of = (key) => (key.startsWith("lake/data/main/search_") ? SEARCH : CONTENT);
    return CONTENT && { head: (key) => of(key).head(key), get: (key, options) => of(key).get(key, options) };
  }

  async #start() {
    this.io = createIO({ prefix: "https://lake.r2.cloudflarestorage.com/", immutable: true, maxHints: 4, maxBytes: 6 << 20, maxMerge: 2 << 20, wholeBelow: 4 << 20, maxWhole: 6 << 20 });
    await init({ wasmModule: wasm, httpFetch: this.io.fetch });
    getModule().durable = new DurableSqlite(this.ctx.storage);
    // A failed start leaks memory, and the next object in this isolate gets the same wasm memory
    if (!this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'ducklake_metadata'").toArray().length) throw Error("no catalog; import one");
    const customConfig = { memory_limit: this.env.MEMORY ?? "45MB" };
    this.db = new DuckDB({ customConfig, lockConfiguration: false });
    this.connection = this.db.connect();
    this.io.begin(this.#bucket(), this.ctx);
    await this.connection.execute(this.env.ATTACH);
    for (const s of (this.env.SETTINGS ?? "").split(";").filter(Boolean)) await this.connection.execute(s);
    await this.connection.execute("SET lock_configuration = true");
  }

  async #run(path, body) {
    const t = Date.now(), cold = !this.#ready, stat = {};
    let status = 200, out;
    try {
      await (this.#ready ??= this.#start());
      stat.start = Date.now() - t;
      this.io.begin(this.#bucket(), this.ctx);
      Object.assign(this.io.stat, { n: 0, bytes: 0, log: [] });
      // for every query: ms, requests, MB read, MB of wasm memory after it (it never shrinks), characters of the answer
      const heap = () => Math.round(getModule().HEAPU8.byteLength / 1048576), { stat: io } = this.io;
      stat.steps = [["start", heap()]];
      const query = async (sql) => {
        const t = Date.now(), { n, bytes } = io, rows = await this.connection.query(sql);
        stat.steps.push([Date.now() - t, io.n - n, Math.round((io.bytes - bytes) / 1e5) / 10, heap(), JSON.stringify(rows, (k, v) => (typeof v === "bigint" ? Number(v) : v)).length]);
        return rows;
      };
      out = { rows: path === "/search" ? await search(this.ctx.storage, query, (this.size ??= (await query("SELECT count(*) AS n, avg(len) AS mean FROM l.search_doc"))[0]), JSON.parse(body)) : await query(body) };
    } catch (e) {
      status = 500;
      out = { error: String(e.stack ?? e) };
      if (stat.start === undefined && cold) { this.#ready = undefined; try { this.connection?.close(); this.db?.close(); } catch {} this.connection = this.db = undefined; }
    }
    const { n, bytes } = this.io?.stat ?? {};
    let wasmMB; try { wasmMB = getModule().HEAPU8.byteLength / 1048576; } catch {}
    Object.assign(stat, { cold, ms: Date.now() - t, requests: n, bytes, wasmMB });
    return Response.json(JSON.parse(JSON.stringify({ ...out, stat }, (k, v) => (typeof v === "bigint" ? Number(v) : v))), { status });
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/import") {
      // Replaces the catalog, which is a copy, and starts again with it.
      const statements = await request.json(), { sql } = this.ctx.storage;
      this.ctx.storage.transactionSync(() => {
        for (const { name } of sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'").toArray()) sql.exec(`DROP TABLE "${name}"`);
        for (const s of statements) sql.exec(s);
      });
      setTimeout(() => this.ctx.abort("new catalog"), 100);
      return new Response(String(statements.length));
    }
    const body = await request.text();
    const result = this.#last.then(() => this.#run(pathname, body));
    this.#last = result;
    return result;
  }
}

async function allowed(request, env) {
  if (!env.TOKEN) return false;
  const hash = (s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${env.TOKEN}`)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request, env) {
    if (!(await allowed(request, env))) return new Response("no", { status: 403 });
    return env.LAKE.get(env.LAKE.idFromName("lake"), { locationHint: env.LOCATION }).fetch(request);
  },
};
