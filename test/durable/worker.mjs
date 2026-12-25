// DuckDB inside a Durable Object, with the DuckLake catalog in the object's SQLite.
// The library keeps one wasm instance per isolate, so this works for one object only.
import { DurableObject } from "cloudflare:workers";
import { init, DuckDB, getModule } from "./lib.js";
import wasm from "./dl.wasm";
import { DurableSqlite } from "./durable_sqlite.mjs";

export class Lake extends DurableObject {
  #ready;
  #last = Promise.resolve();

  async #start() {
    await init({ wasmModule: wasm });
    getModule().durable = new DurableSqlite(this.ctx.storage);
    // Without its cache, DuckDB opens the files of every query, so that the test can count them.
    const customConfig = { memory_limit: "70MB", enable_external_file_cache: "false" };
    this.connection = new DuckDB({ customConfig }).connect();
    await this.connection.execute(this.env.ATTACH);
  }

  async #query(sql) {
    try {
      await (this.#ready ??= this.#start());
      const rows = await this.connection.query(sql);
      return Response.json(JSON.parse(JSON.stringify(rows, (k, v) => (typeof v === "bigint" ? String(v) : v))));
    } catch (e) {
      return new Response(String(e.stack ?? e), { status: 500 });
    }
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/import") {
      const statements = await request.json();
      this.ctx.storage.transactionSync(() => statements.forEach((sql) => this.ctx.storage.sql.exec(sql)));
      return new Response(String(statements.length));
    }
    const sql = await request.text();
    const result = this.#last.then(() => this.#query(sql));
    this.#last = result;
    return result;
  }
}

export default {
  fetch: (request, env) => env.LAKE.get(env.LAKE.idFromName("lake")).fetch(request),
};
