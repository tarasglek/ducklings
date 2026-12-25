// Search over the tables that lake-terms writes (DuckLake: posting(term, doc, tf, pos), but with absolute positions), from a Durable Object.
// The object's own SQLite splits words and makes snippets, with the same FTS5 tokenizer that built the index.
// DuckDB finds and ranks. The SQL is lake-terms/src/score.rs.
const SCHEMA = `CREATE VIRTUAL TABLE _fts_text USING fts5(text, tokenize='porter unicode61');
CREATE VIRTUAL TABLE _fts_vocab USING fts5vocab(_fts_text, 'instance')`;

// Puts texts into a scratch table for f, and drops it again in the same step, so that DuckLake never sees it.
// A Durable Object has no temporary tables, and undoing the creation of an FTS5 table fails.
function scratch(storage, texts, f) {
  return storage.transactionSync(() => {
    storage.sql.exec(SCHEMA);
    texts.forEach((t, i) => storage.sql.exec("INSERT INTO _fts_text(rowid, text) VALUES (?, ?)", i + 1, t.replaceAll("\0", " ")));
    const result = f((sql, ...args) => storage.sql.exec(sql, ...args).toArray());
    storage.sql.exec("DROP TABLE _fts_vocab; DROP TABLE _fts_text");
    return result;
  });
}

// [phrase, ...] -> [[word, ...], ...], as the index has them
export const tokenize = (storage, phrases) => scratch(storage, phrases, (run) => {
  const out = phrases.map(() => []);
  for (const { term, doc } of run("SELECT term, doc FROM _fts_vocab ORDER BY doc, offset")) out[doc - 1].push(term);
  return out;
});

const match = (phrases) => phrases.map((p) => `"${p.replaceAll('"', '""').replaceAll("\0", " ")}"`).join(" ");

export const snippets = (storage, phrases, texts) => scratch(storage, texts, (run) => {
  const out = texts.map(() => null);
  for (const r of run("SELECT rowid AS i, snippet(_fts_text, 0, '[', ']', '…', 24) AS s FROM _fts_text WHERE _fts_text MATCH ?", match(phrases))) out[r.i - 1] = r.s;
  return out;
});

// What people type: words, and "a phrase" in quotes. Nothing in it is a search operator.
export const parse = (q) => q.split('"').flatMap((s, i) => (i % 2 ? [s] : s.split(/\s+/))).filter((s) => /[\p{L}\p{N}]/u.test(s));

const quote = (s) => `'${s.replaceAll("'", "''")}'`;

// Rows (doc, tf) of the documents that contain the words next to each other
function occurrences(posting, words) {
  if (words.length === 1) return `SELECT doc, tf FROM ${posting} WHERE term = ${quote(words[0])}`;
  // Positions take the most memory, so read only those of documents that have all of the words.
  const terms = [...new Set(words)], mine = `${posting} WHERE term IN (${terms.map(quote)})`, at = (w) => `w${terms.indexOf(w)}`;
  const starts = words.reduce((found, w, i) => (i ? `list_intersect(${found}, list_transform(${at(w)}, lambda p: p - ${i}))` : at(w)), "");
  return `SELECT doc, len(${starts}) AS tf FROM (
      SELECT doc, ${terms.map((t, i) => `any_value(pos) FILTER (term = ${quote(t)}) AS w${i}`)} FROM ${mine}
        AND doc IN (SELECT doc FROM ${mine} GROUP BY doc HAVING count(*) = ${terms.length}) GROUP BY doc) WHERE tf > 0`;
}

// The same for a long phrase, such as a path, as a temporary table: one word after the other, the rarest first.
// All of its common words at once take more memory than a Durable Object has.
async function narrow(query, posting, words, table) {
  const terms = [...new Set(words)];
  const count = await query(`SELECT term, count(*) AS n FROM ${posting} WHERE term IN (${terms.map(quote)}) GROUP BY term ORDER BY n, term`);
  if (count.length < terms.length) return "SELECT 0::BIGINT AS doc, 0 AS tf WHERE false";
  // where the phrase starts, according to each place of the word in it
  const starts = (term) => words.flatMap((w, i) => (w === term ? [`list_transform(pos, lambda p: p - ${i})`] : [])).reduce((a, b) => `list_intersect(${a}, ${b})`);
  let from = `(SELECT doc, ${starts(count[0].term)} AS s FROM ${posting} WHERE term = ${quote(count[0].term)})`;
  for (const [k, { term }] of count.slice(1).entries()) {
    await query(`CREATE OR REPLACE TEMP TABLE ${table}_${k % 2} AS SELECT * FROM (SELECT doc, list_intersect(f.s, ${starts(term)}) AS s FROM ${from} f JOIN ${posting} USING (doc) WHERE term = ${quote(term)}) WHERE len(s) > 0`);
    from = `${table}_${k % 2}`;
  }
  return `SELECT doc, len(s) AS tf FROM ${from}`;
}

// Rows of docs(doc, len, ...) that contain every phrase, with bm25. All of its rows must be searchable, so that
// the number of rows (n) and their mean length can be read once and given here.
export async function score(query, { posting, docs, n, mean }, phrases) {
  // Temporary tables of the search before this one
  for (const { t } of await query("SELECT table_name AS t FROM duckdb_tables() WHERE temporary AND starts_with(table_name, '_')")) await query(`DROP TABLE temp."${t}"`);
  const found = [];
  for (const [i, words] of phrases.entries()) found.push(new Set(words).size > 2 ? await narrow(query, posting, words, `_phrase${i}`) : occurrences(posting, words));
  const idf = (count) => `CASE WHEN ${n} - ${count} <= ${count} THEN 1e-6 ELSE ln((${n} - ${count} + 0.5) / (${count} + 0.5)) END`;
  const bm25 = (idf, tf) => `(${idf}) * (${tf} * 2.2 / (${tf} + 1.2 * (0.25 + 0.75 * d.len / ${mean})))`;
  if (phrases.length < 4 && phrases.filter((w) => w.length > 1).length < 2) return `WITH ${found.map((sql, i) => `p${i} AS MATERIALIZED (${sql})`)}
    SELECT d.*, ${found.map((_, i) => bm25(`SELECT ${idf("count(*)")} FROM p${i}`, `p${i}.tf`)).join(" + ")} AS bm25 FROM p0 ${found.slice(1).map((_, i) => `JOIN p${i + 1} USING (doc)`).join(" ")} JOIN ${docs} d USING (doc)`;
  // Many words or phrases: one after the other, the rarest first, because of the memory
  const single = phrases.filter((w) => w.length === 1).map(([w]) => quote(w));
  const counts = new Map(single.length ? (await query(`SELECT term, count(*) AS n FROM ${posting} WHERE term IN (${single}) GROUP BY term`)).map((r) => [r.term, Number(r.n)]) : []);
  const parts = [];
  for (const [i, words] of phrases.entries()) {
    if (words.length === 1) { parts.push({ i, sql: found[i], count: counts.get(words[0]) ?? 0 }); continue; }
    await query(`CREATE TEMP TABLE _part${i} AS ${found[i]}`);
    parts.push({ i, sql: `FROM _part${i}`, count: Number((await query(`SELECT count(*) AS n FROM _part${i}`))[0].n) });
  }
  parts.sort((a, b) => a.count - b.count || a.i - b.i);
  let from = `(SELECT doc, tf AS tf${parts[0].i} FROM (${parts[0].sql}))`;
  for (const [k, { i, sql }] of parts.slice(1).entries()) {
    await query(`CREATE OR REPLACE TEMP TABLE _all${k % 2} AS SELECT f.*, p.tf AS tf${i} FROM ${from} f JOIN (${sql}) p USING (doc)`);
    from = `_all${k % 2}`;
  }
  return `SELECT d.*, ${parts.map(({ i, count }) => bm25(idf(count), `f.tf${i}`)).join(" + ")} AS bm25 FROM ${from} f JOIN ${docs} d USING (doc)`;
}
