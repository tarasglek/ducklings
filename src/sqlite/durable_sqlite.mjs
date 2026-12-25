// Host side of durable_sqlite.c: runs catalog SQL on a Durable Object's SQLite.
const READ = 0, WRITE = 1, DDL = 2, BEGIN = 3, COMMIT = 4, ROLLBACK = 5, DISCONNECT = 6;
const ERROR = -1, BUSY = -5;
const encoder = new TextEncoder();
const UNDO = Symbol();

class SqliteError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class DurableSqlite {
  #storage;
  #last;
  #connections = new Map(); // id -> {txn: null or {read, writes, ddl}, changes}
  #cursors = new Map();
  #schema = 1;
  error = "";

  constructor(storage) {
    this.#storage = storage;
  }

  connect() {
    // Ids from before an eviction must not work again.
    this.#last ??= Math.floor(Math.random() * 2 ** 30);
    this.#connections.set(++this.#last, { txn: null, changes: 0 });
    return this.#last;
  }

  schema(id) {
    return this.#catch(() => {
      const { txn } = this.#connection(id);
      if (txn) txn.read = true;
      return this.#schema;
    });
  }

  // An object can only run a transaction without interruption, but a DuckDB
  // transaction waits for other work in between. So keep its writes here until
  // COMMIT. Nobody else sees them, and an evicted object loses only these.
  exec(id, op, sql) {
    return this.#catch(() => {
      if (op === DISCONNECT) return this.#connections.delete(id), 0;
      const connection = this.#connection(id);
      const { txn } = connection;
      switch (op) {
        case READ: {
          const run = () => this.#storage.sql.exec(sql).raw();
          const rows = txn?.writes.length ? this.#preview(txn, () => [...run()].values()) : run();
          if (txn) txn.read = true;
          this.#cursors.set(++this.#last, { rows, row: null });
          return this.#last;
        }
        case WRITE:
        case DDL:
          // The locks of SQLite: one writer, and it waits for readers to commit.
          this.#lock(id, (other) => other.writes.length);
          if (txn) {
            txn.writes.push(sql);
            txn.ddl ||= op === DDL;
          } else {
            this.#lock(id, (other) => other.read);
            connection.changes = this.#commit({ writes: [sql] });
            if (op === DDL) this.#schema++;
          }
          return 0;
        case BEGIN:
          connection.txn = { read: false, writes: [], ddl: false };
          return 0;
        case COMMIT:
          if (txn.writes.length) {
            this.#lock(id, (other) => other.read);
            connection.changes = this.#commit(txn);
            if (txn.ddl) this.#schema++;
          }
          connection.txn = null;
          return this.#schema;
        case ROLLBACK:
          connection.txn = null;
          return 0;
      }
    });
  }

  // Rows changed by the last write of this connection.
  changes(id) {
    const { txn, changes } = this.#connections.get(id);
    try {
      return txn?.writes.length ? this.#preview(txn, () => this.#countChanges()) : changes;
    } catch {
      return 0; // the write fails, which COMMIT reports
    }
  }

  #catch(f) {
    try {
      return f();
    } catch (e) {
      this.error = e.message;
      return e.code < 0 ? e.code : ERROR;
    }
  }

  #connection(id) {
    const connection = this.#connections.get(id);
    if (!connection) throw new SqliteError(ERROR, "the Durable Object has restarted, attach the catalog again");
    return connection;
  }

  #lock(id, conflicts) {
    for (const [other, { txn }] of this.#connections) {
      if (other !== id && txn && conflicts(txn)) throw new SqliteError(BUSY, "database is locked");
    }
  }

  #countChanges() {
    return this.#storage.sql.exec("SELECT changes() AS n").one().n;
  }

  // Counts inside the transaction: after an error, DuckLake deletes the files
  // that it wrote, so nothing may fail once the catalog refers to them.
  #commit(txn) {
    return this.#storage.transactionSync(() => {
      this.#apply(txn);
      return this.#countChanges();
    });
  }

  #apply(txn) {
    for (const sql of txn.writes) this.#storage.sql.exec(sql);
  }

  // Runs f as if the transaction had been committed, then undoes it.
  #preview(txn, f) {
    // Undoing would abort reads that are still going on.
    for (const cursor of this.#cursors.values()) cursor.rows = [...cursor.rows].values();
    let result;
    try {
      this.#storage.transactionSync(() => {
        this.#apply(txn);
        result = f();
        throw UNDO;
      });
    } catch (e) {
      if (e !== UNDO) throw e;
    }
    return result;
  }

  // Encodes rows into out; see durable_next() in durable_sqlite.h.
  next(id, out) {
    return this.#catch(() => this.#next(id, out));
  }

  #next(id, out) {
    const cursor = this.#cursors.get(id);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let size = 0;
    for (;;) {
      if (!cursor.row) {
        const { done, value } = cursor.rows.next();
        if (done) return size;
        cursor.row = value.map(encode);
      }
      const need = cursor.row.reduce((sum, [, bytes]) => sum + 5 + bytes.length, 0);
      if (size + need > out.length) return size || -need;
      for (const [type, bytes] of cursor.row) {
        out[size] = type;
        view.setInt32(size + 1, bytes.length, true);
        out.set(bytes, size + 5);
        size += 5 + bytes.length;
      }
      cursor.row = null;
    }
  }

  close(id) {
    this.#cursors.delete(id);
  }
}

// Integers and text arrive as text that starts with its type.
function encode(value) {
  if (value === null) return [110, new Uint8Array(0)];
  if (typeof value === "number") return [114, new Uint8Array(new Float64Array([value]).buffer)];
  if (typeof value === "string") {
    const bytes = encoder.encode(value);
    return [bytes[0], bytes.subarray(1)];
  }
  return [98, new Uint8Array(value)];
}
