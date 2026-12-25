/* What the host of a Durable Object catalog provides. */
#pragma once
#ifdef __cplusplus
extern "C" {
#endif

enum { DURABLE_READ, DURABLE_WRITE, DURABLE_DDL, DURABLE_BEGIN, DURABLE_COMMIT, DURABLE_ROLLBACK, DURABLE_DISCONNECT };

/* A connection, or 0 if the path is an ordinary SQLite file. */
int durable_open(const char *path);
/*
 * DURABLE_READ returns a cursor, DURABLE_COMMIT the schema version, the others 0.
 * An error is a negative SQLite code.
 */
int durable_exec(int conn, int op, const char *sql, int len);
/*
 * Version of the schema, at least 1, or an error. Inside a transaction, no other
 * connection can commit from here on.
 */
int durable_schema(int conn);
/*
 * Fills buf with whole rows and returns their size, 0 after the last row, or
 * minus the size the next row needs, which is 5 or more, or an error. A value is a type (i, t, r, b or n), a
 * 32-bit length and that many bytes; integers are decimal text.
 */
int durable_next(int cursor, char *buf, int cap);
void durable_close(int cursor);
int durable_changes(int conn);
void durable_error(int conn, char *buf, int cap);

#ifdef __cplusplus
}
#endif
