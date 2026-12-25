/*
 * Run the SQLite extension on a Durable Object's own SQLite.
 *
 * Linked with --wrap, so the extension is not modified. A durable connection
 * is a private in-memory SQLite with the schema of the object but no rows. It
 * prepares every statement, which gives column names, errors and whether the
 * statement writes. The host then runs the statement on the real tables.
 */
#include "durable_sqlite.h"
#include "sqlite3.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define REAL(ret, name, args) \
	ret __real_##name args;   \
	ret __wrap_##name args
#define BATCH 65536 /* bytes of rows to fetch at once */
#define ENTER() sqlite3_mutex_enter(sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1))
#define LEAVE() sqlite3_mutex_leave(sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1))

typedef struct Db {
	struct Db *next;
	sqlite3 *shadow;
	int conn;
	int schema;   /* version of the object's schema that the shadow has */
	int refs;     /* the connection and its statements */
	int readonly;
	char err[512]; /* last error of the host, empty if none */
} Db;

typedef struct Stmt {
	struct Stmt *next;
	sqlite3_stmt *shadow;
	sqlite3_stmt *row; /* "SELECT ?,?,..": holds the current row as SQLite values */
	Db *db;
	enum { IDLE, READING, DONE } state;
	int cursor;
	char *buf;
	int cap, len, pos;
	char **literals; /* by parameter, for values that expanded SQL gets wrong */
} Stmt;

static Db *dbs;
static Stmt *stmts;

static Db *find_db(sqlite3 *p) {
	Db *d;
	ENTER();
	for (d = dbs; d && d->shadow != p; d = d->next) {
	}
	LEAVE();
	return d;
}

static Stmt *find_stmt(sqlite3_stmt *p) {
	Stmt *s;
	ENTER();
	for (s = stmts; s && s->shadow != p; s = s->next) {
	}
	LEAVE();
	return s;
}

int __real_sqlite3_step(sqlite3_stmt *);
int __real_sqlite3_reset(sqlite3_stmt *);
int __real_sqlite3_finalize(sqlite3_stmt *);
int __real_sqlite3_close_v2(sqlite3 *);

static void unref(Db *d) {
	ENTER();
	int refs = --d->refs;
	LEAVE();
	if (!refs) {
		free(d);
	}
}

static int fail(Db *d, int rc, const char *message) {
	sqlite3_snprintf(sizeof(d->err), d->err, "%s", message);
	return rc;
}

static int host_failed(Db *d, int rc) {
	durable_error(d->conn, d->err, sizeof(d->err));
	return -rc;
}

static int starts_with(const char *sql, const char *word) {
	while (*sql == ' ' || *sql == '\n' || *sql == '\t') {
		sql++;
	}
	return !sqlite3_strnicmp(sql, word, (int)strlen(word));
}

static int is_ddl(const char *sql) {
	return starts_with(sql, "CREATE") || starts_with(sql, "ALTER") || starts_with(sql, "DROP");
}

/*
 * JavaScript has one number type. Tag integers and text in SQL, so that
 * 64-bit integers stay exact and integers differ from reals.
 */
static char *tag_columns(const char *sql, int n) {
	sqlite3_str *s = sqlite3_str_new(0);
	int len = (int)strlen(sql);
	while (len && strchr("; \n\t", sql[len - 1])) {
		len--;
	}
	sqlite3_str_appendall(s, "WITH q(");
	for (int i = 0; i < n; i++) {
		sqlite3_str_appendf(s, i ? ",c%d" : "c%d", i);
	}
	sqlite3_str_appendall(s, ") AS (");
	sqlite3_str_append(s, sql, len);
	sqlite3_str_appendall(s, "\n) SELECT ");
	for (int i = 0; i < n; i++) {
		sqlite3_str_appendf(s, "%sCASE typeof(c%d) WHEN 'integer' THEN 'i'||c%d WHEN 'text' THEN 't'||c%d ELSE c%d END",
		                    i ? "," : "", i, i, i, i);
	}
	sqlite3_str_appendall(s, " FROM q");
	return sqlite3_str_finish(s);
}

/*
 * sqlite3_expanded_sql() cuts text at a NUL, rounds reals to 15 digits and turns
 * "7-?" into a comment if the parameter is negative. Such parameters are bound to a marker, which is then replaced with the literal.
 */
static void marker(Stmt *s, int i, char *buf, int cap) {
	static sqlite3_uint64 secret;
	if (!secret) {
		sqlite3_randomness(sizeof(secret), &secret);
	}
	sqlite3_snprintf(cap, buf, "'durable:%016llx:%p:%d'", secret, (void *)s, i);
}

static char *statement_text(Stmt *s) {
	char *sql = sqlite3_expanded_sql(s->shadow);
	for (int i = 1; sql && s->literals && i <= sqlite3_bind_parameter_count(s->shadow); i++) {
		char mark[80], *at;
		marker(s, i, mark, sizeof(mark));
		while (s->literals[i] && (at = strstr(sql, mark))) {
			char *next = sqlite3_mprintf("%.*s%s%s", (int)(at - sql), sql, s->literals[i], at + strlen(mark));
			sqlite3_free(sql);
			sql = next;
		}
	}
	return sql;
}

/* Runs the statement on the host. Returns SQLITE_ROW if rows can be read. */
static int start(Stmt *s) {
	const char *text = sqlite3_sql(s->shadow);
	int columns = sqlite3_column_count(s->shadow), rc, op;
	if (starts_with(text, "PRAGMA")) {
		return SQLITE_OK; /* about the schema or this connection: the shadow knows */
	}
	if (sqlite3_stmt_readonly(s->shadow) && !columns && !starts_with(text, "BEGIN") && !starts_with(text, "COMMIT") &&
	    !starts_with(text, "ROLLBACK")) {
		return fail(s->db, SQLITE_ERROR, "statement is not supported on a Durable Object catalog");
	}
	op = starts_with(text, "BEGIN")      ? DURABLE_BEGIN
	     : starts_with(text, "COMMIT")   ? DURABLE_COMMIT
	     : starts_with(text, "ROLLBACK") ? DURABLE_ROLLBACK
	     : sqlite3_stmt_readonly(s->shadow) ? DURABLE_READ
	     : is_ddl(text)                     ? DURABLE_DDL
	                                        : DURABLE_WRITE;
	if (op == DURABLE_WRITE && columns) {
		return fail(s->db, SQLITE_ERROR, "RETURNING is not supported on a Durable Object catalog");
	}
	if ((op == DURABLE_WRITE || op == DURABLE_DDL) && s->db->readonly) {
		return fail(s->db, SQLITE_READONLY, "attempt to write a readonly database");
	}
	/* The shadow follows transactions. Let it refuse, say, a BEGIN inside a BEGIN. */
	int refuses = op == DURABLE_BEGIN || op == DURABLE_ROLLBACK ||
	              (op == DURABLE_COMMIT && sqlite3_get_autocommit(s->db->shadow));
	if (refuses && (rc = __real_sqlite3_step(s->shadow)) != SQLITE_DONE) {
		return rc;
	}
	char *sql = statement_text(s);
	if (sql && op == DURABLE_READ) {
		char *tagged = tag_columns(sql, columns);
		sqlite3_free(sql);
		sql = tagged;
	}
	if (!sql) {
		return SQLITE_NOMEM;
	}
	rc = durable_exec(s->db->conn, op, sql, (int)strlen(sql));
	sqlite3_free(sql);
	if (rc < 0) {
		return host_failed(s->db, rc);
	}
	if (op == DURABLE_READ) {
		s->cursor = rc;
		s->state = READING;
		return SQLITE_ROW;
	}
	s->state = DONE;
	if (op == DURABLE_COMMIT) {
		s->db->schema = rc; /* nobody else could change it meanwhile */
	}
	return op == DURABLE_DDL || (op == DURABLE_COMMIT && !refuses) ? __real_sqlite3_step(s->shadow) : SQLITE_DONE;
}

static int next_row(Stmt *s) {
	int columns = sqlite3_column_count(s->shadow);
	if (s->pos == s->len) {
		int n;
		while ((n = durable_next(s->cursor, s->buf, s->cap)) < 0) {
			if (n > -5) {
				return host_failed(s->db, n);
			}
			int cap = -n > BATCH ? -n : BATCH; /* a row can be larger than a batch */
			char *buf = realloc(s->buf, cap);
			if (!buf) {
				return SQLITE_NOMEM;
			}
			s->buf = buf;
			s->cap = cap;
		}
		s->len = n;
		s->pos = 0;
		if (!n) {
			durable_close(s->cursor);
			s->state = DONE;
			return SQLITE_DONE;
		}
	}
	__real_sqlite3_reset(s->row);
	for (int i = 1; i <= columns; i++) {
		char type = s->buf[s->pos];
		int len;
		memcpy(&len, s->buf + s->pos + 1, 4);
		const char *data = s->buf + s->pos + 5;
		s->pos += 5 + len;
		if (type == 't') {
			sqlite3_bind_text(s->row, i, data, len, SQLITE_STATIC);
		} else if (type == 'i') {
			sqlite3_int64 v = 0;
			int neg = *data == '-';
			for (int k = neg; k < len; k++) {
				v = v * 10 - (data[k] - '0'); /* negative, so that the minimum fits */
			}
			sqlite3_bind_int64(s->row, i, neg ? v : -v);
		} else if (type == 'r') {
			double v;
			memcpy(&v, data, 8);
			sqlite3_bind_double(s->row, i, v);
		} else if (type == 'b') {
			sqlite3_bind_blob(s->row, i, data, len, SQLITE_STATIC);
		} else {
			sqlite3_bind_null(s->row, i);
		}
	}
	return __real_sqlite3_step(s->row);
}

static void stop(Stmt *s) {
	if (s->state == READING) {
		durable_close(s->cursor);
	}
	s->state = IDLE;
	s->len = s->pos = 0;
}

REAL(int, sqlite3_step, (sqlite3_stmt * p)) {
	Stmt *s = find_stmt(p);
	if (!s) {
		return __real_sqlite3_step(p);
	}
	s->db->err[0] = 0;
	if (s->state == DONE) {
		return SQLITE_DONE;
	}
	if (s->state == IDLE) {
		int rc = start(s);
		if (rc == SQLITE_OK) {
			return __real_sqlite3_step(p);
		}
		if (rc != SQLITE_ROW) {
			return rc;
		}
	}
	return next_row(s);
}

int __real_sqlite3_bind_int64(sqlite3_stmt *, int, sqlite3_int64);
int __real_sqlite3_bind_text(sqlite3_stmt *, int, const char *, int, void (*)(void *));

/* Takes over literal, which came from sqlite3_malloc. */
static int bind_literal(Stmt *s, int i, char *literal) {
	int count = sqlite3_bind_parameter_count(s->shadow);
	char mark[80];
	if (!s->literals) {
		s->literals = calloc(count + 1, sizeof(char *));
	}
	if (!s->literals || !literal || i < 1 || i > count) {
		sqlite3_free(literal);
		return SQLITE_RANGE;
	}
	sqlite3_free(s->literals[i]);
	s->literals[i] = literal;
	marker(s, i, mark, sizeof(mark));
	return __real_sqlite3_bind_text(s->shadow, i, mark + 1, (int)strlen(mark) - 2, SQLITE_TRANSIENT);
}

int __wrap_sqlite3_bind_int64(sqlite3_stmt *p, int i, sqlite3_int64 v) {
	Stmt *s = v < 0 ? find_stmt(p) : 0;
	return s ? bind_literal(s, i, sqlite3_mprintf("(%lld)", v)) : __real_sqlite3_bind_int64(p, i, v);
}

int __wrap_sqlite3_bind_int(sqlite3_stmt *p, int i, int v) {
	return __wrap_sqlite3_bind_int64(p, i, v);
}

REAL(int, sqlite3_bind_double, (sqlite3_stmt * p, int i, double v)) {
	Stmt *s = find_stmt(p);
	char text[40];
	if (!s || v != v || v == 0) {
		return __real_sqlite3_bind_double(p, i, v); /* NaN is NULL, zero expands correctly */
	}
	if (v - v != 0) {
		return bind_literal(s, i, sqlite3_mprintf(v < 0 ? "(-9e999)" : "(9e999)"));
	}
	snprintf(text, sizeof(text), "%.17g", v);
	return bind_literal(s, i, sqlite3_mprintf(strpbrk(text, ".e") ? "(%s)" : "(%s.0)", text));
}

REAL(int, sqlite3_bind_text, (sqlite3_stmt * p, int i, const char *text, int len, void (*del)(void *))) {
	Stmt *s = find_stmt(p);
	if (!s || !text || len < 0 || !memchr(text, 0, len)) {
		return __real_sqlite3_bind_text(p, i, text, len, del);
	}
	sqlite3_str *hex = sqlite3_str_new(0); /* the extension passes no destructor */
	sqlite3_str_appendall(hex, "CAST(x'");
	for (int k = 0; k < len; k++) {
		sqlite3_str_appendf(hex, "%02x", (unsigned char)text[k]);
	}
	sqlite3_str_appendall(hex, "' AS TEXT)");
	return bind_literal(s, i, sqlite3_str_finish(hex));
}

REAL(int, sqlite3_reset, (sqlite3_stmt * p)) {
	Stmt *s = find_stmt(p);
	if (s) {
		stop(s);
	}
	return __real_sqlite3_reset(p);
}

REAL(int, sqlite3_finalize, (sqlite3_stmt * p)) {
	Stmt *s = p ? find_stmt(p) : 0;
	if (s) {
		stop(s);
		ENTER();
		Stmt **at = &stmts;
		while (*at != s) {
			at = &(*at)->next;
		}
		*at = s->next;
		LEAVE();
		__real_sqlite3_finalize(s->row);
		for (int i = 0; s->literals && i <= sqlite3_bind_parameter_count(p); i++) {
			sqlite3_free(s->literals[i]);
		}
		free(s->literals);
		free(s->buf);
		unref(s->db);
		free(s);
	}
	return __real_sqlite3_finalize(p);
}

static int refresh_schema(Db *d);

REAL(int, sqlite3_prepare_v2, (sqlite3 * p, const char *sql, int n, sqlite3_stmt **out, const char **tail)) {
	Db *d = find_db(p);
	int rc;
	if (!d) {
		return __real_sqlite3_prepare_v2(p, sql, n, out, tail);
	}
	*out = 0;
	d->err[0] = 0;
	/* A connection must be able to roll back, even if the host has lost it. */
	if (!starts_with(sql, "ROLLBACK") && (rc = refresh_schema(d)) != SQLITE_OK) {
		return rc;
	}
	rc = __real_sqlite3_prepare_v2(p, sql, n, out, tail);
	if (rc != SQLITE_OK || !*out) {
		return rc;
	}
	Stmt *s = calloc(1, sizeof(*s));
	int columns = sqlite3_column_count(*out);
	if (!s) {
		goto nomem;
	}
	s->shadow = *out;
	s->db = d;
	if (columns) {
		sqlite3_str *q = sqlite3_str_new(0);
		for (int i = 0; i < columns; i++) {
			sqlite3_str_appendall(q, i ? ",?" : "SELECT ?");
		}
		char *text = sqlite3_str_finish(q);
		if (text) {
			__real_sqlite3_prepare_v2(p, text, -1, &s->row, 0);
		}
		sqlite3_free(text);
		if (!s->row) {
			free(s);
			goto nomem;
		}
	}
	ENTER();
	d->refs++;
	s->next = stmts;
	stmts = s;
	LEAVE();
	return rc;
nomem:
	__real_sqlite3_finalize(*out);
	*out = 0;
	return SQLITE_NOMEM;
}

REAL(int, sqlite3_exec, (sqlite3 * p, const char *sql, sqlite3_callback cb, void *arg, char **err)) {
	int rc = SQLITE_OK;
	if (!find_db(p)) {
		return __real_sqlite3_exec(p, sql, cb, arg, err);
	}
	while (*sql && rc == SQLITE_OK) { /* the extension passes no callback */
		sqlite3_stmt *stmt;
		rc = __wrap_sqlite3_prepare_v2(p, sql, -1, &stmt, &sql);
		if (rc != SQLITE_OK || !stmt) {
			break;
		}
		while ((rc = __wrap_sqlite3_step(stmt)) == SQLITE_ROW) {
		}
		__wrap_sqlite3_finalize(stmt);
		rc = rc == SQLITE_DONE ? SQLITE_OK : rc;
	}
	return rc;
}

REAL(int, sqlite3_close_v2, (sqlite3 * p)) {
	Db *d = p ? find_db(p) : 0;
	if (d) {
		durable_exec(d->conn, DURABLE_DISCONNECT, "", 0);
		ENTER();
		Db **at = &dbs;
		while (*at != d) {
			at = &(*at)->next;
		}
		*at = d->next;
		LEAVE();
		unref(d);
	}
	return __real_sqlite3_close_v2(p);
}

/* Copies the schema, but no rows, into the shadow. */
static int load_schema(sqlite3 *p) {
	sqlite3_stmt *stmt;
	int rc = __wrap_sqlite3_prepare_v2(p,
	                                   "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' "
	                                   "AND name NOT GLOB '_cf_*' ORDER BY rowid",
	                                   -1, &stmt, 0);
	while (rc == SQLITE_OK) {
		rc = __wrap_sqlite3_step(stmt);
		if (rc == SQLITE_ROW) {
			rc = __real_sqlite3_exec(p, (const char *)sqlite3_column_text(find_stmt(stmt)->row, 0), 0, 0, 0);
		}
	}
	__wrap_sqlite3_finalize(stmt);
	return rc == SQLITE_DONE ? SQLITE_OK : rc;
}

/* Copies the schema again if another connection has changed it. */
static int refresh_schema(Db *d) {
	int version = durable_schema(d->conn), rc;
	int in_transaction = !sqlite3_get_autocommit(d->shadow);
	if (version < 0) {
		return host_failed(d, version);
	}
	if (version == d->schema) {
		return SQLITE_OK;
	}
	/* The transaction has done nothing yet, or the host would not have let the schema change. */
	if (in_transaction) {
		__real_sqlite3_exec(d->shadow, "ROLLBACK", 0, 0, 0);
	} else {
		/* Keep it from changing again while it is copied. */
		durable_exec(d->conn, DURABLE_BEGIN, "", 0);
		version = durable_schema(d->conn);
	}
	sqlite3_db_config(d->shadow, SQLITE_DBCONFIG_RESET_DATABASE, 1, 0);
	rc = __real_sqlite3_exec(d->shadow, "VACUUM", 0, 0, 0);
	sqlite3_db_config(d->shadow, SQLITE_DBCONFIG_RESET_DATABASE, 0, 0);
	if (rc == SQLITE_OK) {
		d->schema = version; /* load_schema() prepares, too */
		rc = load_schema(d->shadow);
	}
	if (rc != SQLITE_OK) {
		d->schema = 0;
	}
	if (in_transaction) {
		__real_sqlite3_exec(d->shadow, "BEGIN", 0, 0, 0);
	} else {
		durable_exec(d->conn, DURABLE_ROLLBACK, "", 0);
	}
	return rc;
}

REAL(int, sqlite3_open_v2, (const char *path, sqlite3 **out, int flags, const char *vfs)) {
	int conn = durable_open(path), rc;
	if (!conn) {
		return __real_sqlite3_open_v2(path, out, flags, vfs);
	}
	rc = __real_sqlite3_open_v2(":memory:", out, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_EXRESCODE, 0);
	if (rc != SQLITE_OK) {
		return rc;
	}
	Db *d = calloc(1, sizeof(*d));
	if (!d) {
		return SQLITE_NOMEM;
	}
	d->refs = 1;
	d->readonly = !(flags & SQLITE_OPEN_READWRITE);
	d->shadow = *out;
	d->conn = conn;
	ENTER();
	d->next = dbs;
	dbs = d;
	LEAVE();
	return refresh_schema(d);
}

REAL(const char *, sqlite3_errmsg, (sqlite3 * p)) {
	Db *d = find_db(p);
	return d && d->err[0] ? d->err : __real_sqlite3_errmsg(p);
}

REAL(sqlite3_int64, sqlite3_changes64, (sqlite3 * p)) {
	Db *d = find_db(p);
	return d ? durable_changes(d->conn) : __real_sqlite3_changes64(p);
}

#define COLUMN(ret, name)                                                  \
	REAL(ret, name, (sqlite3_stmt * p, int i)) {                           \
		Stmt *s = find_stmt(p);                                            \
		return __real_##name(s && s->state == READING ? s->row : p, i);    \
	}
COLUMN(int, sqlite3_column_type)
COLUMN(int, sqlite3_column_int)
COLUMN(int, sqlite3_column_bytes)
COLUMN(double, sqlite3_column_double)
COLUMN(sqlite3_int64, sqlite3_column_int64)
COLUMN(const void *, sqlite3_column_blob)
COLUMN(const unsigned char *, sqlite3_column_text)
COLUMN(sqlite3_value *, sqlite3_column_value)
