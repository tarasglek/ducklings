/* What the DuckLake suite does not reach in durable_sqlite.c. */
#include "sqlite3.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(x)                                                                  \
	do {                                                                          \
		if (!(x)) {                                                               \
			printf("adapter_test.c:%d: %s: %s\n", __LINE__, #x, sqlite3_errmsg(a)); \
			failed = 1;                                                           \
		}                                                                         \
	} while (0)
#define RUN(db, sql) sqlite3_exec(db, sql, 0, 0, 0)

static int failed;

static sqlite3_int64 number(sqlite3 *db, const char *sql) {
	sqlite3_stmt *s;
	sqlite3_int64 v = -999;
	if (sqlite3_prepare_v2(db, sql, -1, &s, 0) == SQLITE_OK && sqlite3_step(s) == SQLITE_ROW) {
		v = sqlite3_column_int64(s, 0);
	}
	sqlite3_finalize(s);
	return v;
}

int main(int argc, char **argv) {
	const char *path = argc > 1 ? argv[1] : "adapter_test";
	const int rw = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
	const sqlite3_int64 integers[] = {-2, 0, 9007199254740993, (-9223372036854775807 - 1)};
	const double reals[] = {-0.1, 1.0, 5e-324, 1.7976931348623157e308, 0.1 + 0.2, INFINITY, -INFINITY};
	sqlite3 *a, *b, *r;
	sqlite3_stmt *s;

	CHECK(sqlite3_open_v2(path, &a, rw, 0) == SQLITE_OK);
	CHECK(sqlite3_open_v2(path, &b, rw, 0) == SQLITE_OK);
	CHECK(RUN(a, "CREATE TABLE t(x)") == SQLITE_OK);

	/* values */
	CHECK(sqlite3_prepare_v2(a, "SELECT 7-? AS x", -1, &s, 0) == SQLITE_OK);
	sqlite3_bind_int64(s, 1, -2);
	CHECK(sqlite3_step(s) == SQLITE_ROW && sqlite3_column_int64(s, 0) == 9);
	sqlite3_finalize(s);
	CHECK(sqlite3_prepare_v2(a, "SELECT ?", -1, &s, 0) == SQLITE_OK);
	for (unsigned i = 0; i < sizeof(integers) / sizeof(*integers); i++) {
		sqlite3_bind_int64(s, 1, integers[i]);
		CHECK(sqlite3_step(s) == SQLITE_ROW && sqlite3_column_type(s, 0) == SQLITE_INTEGER);
		CHECK(sqlite3_column_int64(s, 0) == integers[i]);
		sqlite3_reset(s);
	}
	for (unsigned i = 0; i < sizeof(reals) / sizeof(*reals); i++) {
		sqlite3_bind_double(s, 1, reals[i]);
		CHECK(sqlite3_step(s) == SQLITE_ROW && sqlite3_column_type(s, 0) == SQLITE_FLOAT);
		CHECK(sqlite3_column_double(s, 0) == reals[i]);
		sqlite3_reset(s);
	}
	sqlite3_bind_text(s, 1, "it's\0\xc3\xa9", 7, SQLITE_STATIC);
	CHECK(sqlite3_step(s) == SQLITE_ROW && sqlite3_column_bytes(s, 0) == 7);
	CHECK(!memcmp(sqlite3_column_text(s, 0), "it's\0\xc3\xa9", 7));
	sqlite3_finalize(s);

	/* a refused statement does not lose earlier writes */
	CHECK(RUN(a, "BEGIN") == SQLITE_OK);
	CHECK(RUN(a, "INSERT INTO t VALUES (1)") == SQLITE_OK);
	CHECK(RUN(a, "BEGIN") != SQLITE_OK);
	CHECK(RUN(a, "SAVEPOINT p") != SQLITE_OK);
	CHECK(RUN(a, "ROLLBACK TO p") != SQLITE_OK);
	CHECK(number(b, "SELECT count(*) FROM t") == 0);
	CHECK(RUN(b, "INSERT INTO t VALUES (2)") == SQLITE_BUSY);
	CHECK(RUN(a, "COMMIT") == SQLITE_OK);
	CHECK(sqlite3_changes64(a) == 1);
	CHECK(RUN(a, "COMMIT") != SQLITE_OK);
	CHECK(number(b, "SELECT count(*) FROM t") == 1);

	/* a failed commit leaves nothing behind */
	CHECK(RUN(a, "CREATE TABLE u(x UNIQUE)") == SQLITE_OK);
	CHECK(RUN(a, "BEGIN") == SQLITE_OK);
	CHECK(RUN(a, "INSERT INTO u VALUES (1)") == SQLITE_OK);
	CHECK(RUN(a, "INSERT INTO u VALUES (1)") == SQLITE_OK);
	CHECK(RUN(a, "COMMIT") != SQLITE_OK);
	CHECK(RUN(a, "ROLLBACK") == SQLITE_OK);
	CHECK(number(a, "SELECT count(*) FROM u") == 0);

	/* what a transaction has read stays */
	CHECK(RUN(a, "BEGIN") == SQLITE_OK);
	CHECK(number(a, "SELECT count(*) FROM t") == 1);
	CHECK(RUN(b, "INSERT INTO t VALUES (2)") == SQLITE_BUSY);
	CHECK(RUN(b, "ALTER TABLE t ADD y") == SQLITE_BUSY);
	CHECK(number(a, "SELECT count(*) FROM t") == 1);
	CHECK(RUN(a, "COMMIT") == SQLITE_OK);

	/* each connection counts its own changes */
	CHECK(RUN(b, "INSERT INTO t VALUES (2), (3)") == SQLITE_OK);
	CHECK(sqlite3_changes64(b) == 2);
	CHECK(RUN(a, "UPDATE t SET x = 5 WHERE x = 1") == SQLITE_OK);
	CHECK(sqlite3_changes64(a) == 1 && sqlite3_changes64(b) == 2);

	/* a schema change reaches other connections, also right after BEGIN */
	CHECK(RUN(a, "BEGIN") == SQLITE_OK);
	CHECK(RUN(b, "ALTER TABLE t ADD y") == SQLITE_OK);
	CHECK(number(a, "SELECT count(*) FROM pragma_table_info('t')") == 2);
	CHECK(RUN(a, "ALTER TABLE t ADD z") == SQLITE_OK);
	CHECK(RUN(a, "ROLLBACK") == SQLITE_OK);
	CHECK(RUN(a, "SELECT z FROM t") != SQLITE_OK);
	CHECK(RUN(a, "SELECT y FROM t") == SQLITE_OK);

	CHECK(sqlite3_open_v2(path, &r, SQLITE_OPEN_READONLY, 0) == SQLITE_OK);
	CHECK(RUN(r, "DELETE FROM t") == SQLITE_READONLY);
	CHECK(number(r, "SELECT count(*) FROM t") == 3);
	sqlite3_close_v2(r);

	/* an error after the first batch of rows */
	CHECK(sqlite3_prepare_v2(a,
	                         "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) "
	                         "SELECT abs(CASE i WHEN 20000 THEN -9223372036854775807 - 1 ELSE i END) FROM n",
	                         -1, &s, 0) == SQLITE_OK);
	int rows = 0, rc;
	while ((rc = sqlite3_step(s)) == SQLITE_ROW) {
		rows++;
	}
	CHECK(rc == SQLITE_ERROR && rows > 1000);
	sqlite3_finalize(s);

	/* a statement outlives close_v2, but its connection is gone */
	CHECK(sqlite3_prepare_v2(b, "SELECT 1", -1, &s, 0) == SQLITE_OK);
	sqlite3_close_v2(b);
	CHECK(sqlite3_step(s) == SQLITE_ERROR);
	sqlite3_finalize(s);
	sqlite3_close_v2(a);
	return failed;
}
