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
  const found = [];
  for (const [i, words] of phrases.entries()) found.push(new Set(words).size > 2 ? await narrow(query, posting, words, `_phrase${i}`) : occurrences(posting, words));
  const idf = (i) => `(SELECT CASE WHEN ${n} - count(*) <= count(*) THEN 1e-6 ELSE ln((${n} - count(*) + 0.5) / (count(*) + 0.5)) END FROM p${i})`;
  const bm25 = (_, i) => `${idf(i)} * (p${i}.tf * 2.2 / (p${i}.tf + 1.2 * (0.25 + 0.75 * d.len / ${mean})))`;
  return `WITH ${found.map((sql, i) => `p${i} AS MATERIALIZED (${sql})`)}
    SELECT d.*, ${phrases.map(bm25).join(" + ")} AS bm25 FROM ${phrases.map((_, i) => `p${i}`).join(" JOIN ").replace(/JOIN (p\d+)/g, "JOIN $1 USING (doc)")} JOIN ${docs} d USING (doc)`;
}
