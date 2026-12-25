// Connects durable_sqlite.c to the DurableSqlite in Module.durable.
// Attach its catalog as 'ducklake:sqlite:durable'.
mergeInto(LibraryManager.library, {
    durable_bound: function(path) {
        return Module["durable"] && UTF8ToString(path) === "durable" ? 1 : 0;
    },
    durable_open__deps: ["durable_bound"],
    durable_open: function(path) {
        return _durable_bound(path) ? Module["durable"]["connect"]() : 0;
    },
    durable_exec: function(conn, op, sql, len) {
        return Module["durable"]["exec"](conn, op, UTF8ToString(sql, len));
    },
    durable_schema: function(conn) {
        return Module["durable"]["schema"](conn);
    },
    durable_next: function(cursor, buf, cap) {
        return Module["durable"]["next"](cursor, HEAPU8.subarray(buf >>> 0, (buf >>> 0) + cap));
    },
    durable_close: function(cursor) {
        Module["durable"]["close"](cursor);
    },
    durable_changes: function(conn) {
        return Module["durable"]["changes"](conn);
    },
    durable_error__deps: ["$stringToUTF8"],
    durable_error: function(conn, buf, cap) {
        stringToUTF8(Module["durable"]["error"], buf, cap);
    }
});
