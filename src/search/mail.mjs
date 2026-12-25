// Ranked search over mail. A mail's text is its subject, people and body; an old mail keeps at least half of its score.
import { parse, score, snippets, tokenize } from "./fts.mjs";

const SHOWN = 200000; // characters of a text that are searched for its snippet

// size: {n, mean}, of the whole index
export async function search(storage, query, size, { q, limit = 10, now = new Date().toISOString().slice(0, 19) }) {
  limit = Math.min(Math.max(1, limit | 0), 50);
  now = new Date(now + "Z").toISOString().slice(0, 19);
  const phrases = parse(q), words = tokenize(storage, phrases).filter((w) => w.length);
  if (!words.length) return [];
  const hits = await score(query, { posting: "l.search_posting", docs: "l.search_doc", ...size }, words);
  const top = await query(`SELECT doc, ts::VARCHAR AS ts, bm25 * (0.5 + 0.5 / (1 + greatest(0, epoch(TIMESTAMP '${now}') - epoch(ts)) / 86400 / 90)) AS score
    FROM (${hits}) ORDER BY score DESC, doc LIMIT ${limit}`);
  if (!top.length) return [];
  const rows = new Map((await query(`SELECT doc, id, subject, sender, text[:${SHOWN}] AS text FROM l.search_text WHERE doc IN (${top.map((h) => h.doc)})`)).map((r) => [r.doc, r]));
  const shown = snippets(storage, phrases, top.map((h) => rows.get(h.doc).text));
  return top.map(({ doc, ts, score }, k) => { const { id, subject, sender } = rows.get(doc); return { id, ts, subject, sender, score, text: shown[k] ?? "" }; });
}
