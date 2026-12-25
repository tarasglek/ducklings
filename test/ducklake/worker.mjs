// Serves host.cpp: one Durable Object per catalog path.
import { DurableObject } from "cloudflare:workers";
import { DurableSqlite } from "./durable_sqlite.mjs";

export class Catalog extends DurableObject {
  sqlite = new DurableSqlite(this.ctx.storage);

  async fetch(request) {
    const url = new URL(request.url);
    const id = Number(url.searchParams.get("id"));
    const arg = Number(url.searchParams.get("arg"));
    let rc = 0;
    let body = new Uint8Array(0);
    switch (url.pathname) {
      case "/connect": rc = this.sqlite.connect(); break;
      case "/exec":
        rc = this.sqlite.exec(id, arg, await request.text());
        break;
      case "/schema": rc = this.sqlite.schema(id); break;
      case "/next": {
        const out = new Uint8Array(Math.max(arg, 0));
        rc = this.sqlite.next(id, out);
        body = out.subarray(0, Math.max(rc, 0));
        break;
      }
      case "/close": this.sqlite.close(id); break;
      case "/changes": rc = this.sqlite.changes(id); break;
    }
    if (rc < 0 && rc > -5 - 1) body = new TextEncoder().encode(this.sqlite.error);
    const reply = new Uint8Array(4 + body.length);
    new DataView(reply.buffer).setInt32(0, rc, true);
    reply.set(body, 4);
    return new Response(reply);
  }
}

export default {
  fetch(request, env) {
    return env.CATALOG.get(env.CATALOG.idFromName(new URL(request.url).searchParams.get("o"))).fetch(request);
  },
};
