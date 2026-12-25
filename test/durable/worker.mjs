// DuckDB inside a Durable Object, with the DuckLake catalog in the object's SQLite.
// The library keeps one wasm instance per isolate, so this works for one object only.
import { DurableObject } from "cloudflare:workers";
import { init, DuckDB, getModule } from "./lib.js";
import wasm from "./dl.wasm";
import { DurableSqlite } from "./durable_sqlite.mjs";
import { createIO } from "./r2-fetch.mjs";

export class Lake extends DurableObject {
  #ready;
  #io;
  #last = Promise.resolve();
  #failure;

  // The bucket, with the one failure that the test asked for
  #bucket() {
    const bucket = this.env.BUCKET;
    const failure = (at) => {
      if (this.#failure !== at) return;
      this.#failure = undefined;
      throw new Error(`injected failure: ${at}`);
    };
    return bucket && {
      head: (key) => bucket.head(key),
      get: (key, options) => bucket.get(key, options),
      put: (key, body) => bucket.put(key, body),
      delete: (keys) => bucket.delete(keys),
      createMultipartUpload: (key) => bucket.createMultipartUpload(key),
      resumeMultipartUpload: (key, id) => {
        const upload = bucket.resumeMultipartUpload(key, id);
        return {
          uploadPart: async (n, body) => (failure("part"), upload.uploadPart(n, body)),
          abort: () => upload.abort(),
          complete: async (parts) => {
            const object = await upload.complete(parts);
            failure("reply of complete");
            return object;
          },
        };
      },
    };
  }

  async #start() {
    if (this.env.BUCKET) this.#io = createIO({ prefix: "https://lake.r2.cloudflarestorage.com/lake/" });
    await init({ wasmModule: wasm, httpFetch: this.#io?.fetch });
    getModule().durable = new DurableSqlite(this.ctx.storage);
    // Without its cache, DuckDB opens the files of every query, so that the test can count them.
    const customConfig = { memory_limit: "70MB", enable_external_file_cache: "false" };
    this.connection = new DuckDB({ customConfig, lockConfiguration: false }).connect();
    this.#io?.begin(this.#bucket(), this.ctx);
    await this.connection.execute(this.env.ATTACH);
    await this.connection.execute("SET lock_configuration = true");
  }

  async #query(sql) {
    try {
      await (this.#ready ??= this.#start());
      this.#io?.begin(this.#bucket(), this.ctx);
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
    if (pathname === "/fail") return new Response((this.#failure = sql));
    const result = this.#last.then(() => this.#query(sql));
    this.#last = result;
    return result;
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "POST") return env.LAKE.get(env.LAKE.idFromName("lake")).fetch(request);
    // the files of the bucket, for native DuckDB
    const file = await env.BUCKET.get(decodeURIComponent(new URL(request.url).pathname.slice(1)));
    if (!file) return new Response(null, { status: 404 });
    const body = await file.arrayBuffer(), size = body.byteLength;
    const range = /bytes=(\d+)-(\d*)/.exec(request.headers.get("range"));
    if (!range) return new Response(body, { headers: { "accept-ranges": "bytes" } });
    const end = Math.min(range[2] ? +range[2] + 1 : size, size);
    return new Response(body.slice(+range[1], end), { status: 206, headers: { "content-range": `bytes ${range[1]}-${end - 1}/${size}` } });
  },
};
