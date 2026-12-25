// Ranked search over pilake's sessions; the same rules as pilake/src/search.rs.
import { parse, score, snippets, tokenize } from "./fts.mjs";

const SHOWN = 200000; // characters of a text that are searched for its snippet
// The wasm C API ends a string at a NUL.

// Best hit of each session. An old hit keeps at least half of its score.
const best = (hits, now, limit) => `SELECT session, max(score) AS score, arg_max(doc, (score, -doc)) AS doc, arg_max(ts, (score, -doc))::VARCHAR AS ts FROM (
    SELECT session, doc, ts, bm25 * weight * (0.5 + 0.5 / (1 + greatest(0, epoch(TIMESTAMP '${now}') - coalesce(epoch(ts), 0)) / 86400 / 90)) AS score FROM (${hits}))
  GROUP BY session ORDER BY score DESC, doc LIMIT ${limit}`;

// size: {n, mean}, of the whole index
export async function search(storage, query, size, { q, limit = 10, now = new Date().toISOString().slice(0, 19) }) {
  limit = Math.min(Math.max(1, limit | 0), 50);
  now = new Date(now + "Z").toISOString().slice(0, 19);
  const phrases = parse(q), words = tokenize(storage, phrases).filter((w) => w.length);
  if (!words.length) return [];
  const hits = await score(query, { posting: "l.search_posting", docs: "l.search_doc", ...size }, words);
  // A forked session repeats entries; they count once. Only the entry's id tells, so look at more until there are enough.
  let top = [];
  for (let look = limit + 5; ; look *= 4) {
    const found = await query(best(hits, now, look));
    if (!found.length) return [];
    const rows = await query(`SELECT doc, n, id, replace(text[:${SHOWN}], chr(0), ' ') AS text FROM l.search_text WHERE doc IN (${found.map((h) => h.doc)})`);
    const at = new Map(rows.map((r) => [r.doc, r])), seen = new Set();
    top = found.map((h) => ({ ...h, ...at.get(h.doc) })).filter((h) => { const k = h.id ?? h.session; return !seen.has(k) && seen.add(k); }).slice(0, limit);
    if (top.length === limit || found.length < look) break;
  }
  const names = new Map((await query(`FROM l.search_session WHERE session IN (${top.map((h) => h.session)})`)).map((s) => [s.session, s]));
  const shown = snippets(storage, phrases, top.map((h) => h.text));
  return top.map((h, k) => { const { host, file } = names.get(h.session); return { host, file, n: h.n, ts: h.ts, score: h.score, text: shown[k] ?? "" }; });
}
