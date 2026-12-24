"""Zipf-distributed words with log-normal text lengths; deterministic."""
import random, sqlite3, datetime, itertools
R = random.Random(7); N = 100_000
syl = "ba co di fu ge ha ji ko lu me ni po qua ro si tu ve wa xi zo".split()
V = ["".join(R.choices(syl, k=R.randint(2, 5))) for _ in range(60_000)]
for i, w in {40: "error", 300: "docker", 900: "nginx", 5000: "parquet", 20000: "avahi"}.items(): V[i] = w
cum = list(itertools.accumulate(1 / (i + 3) for i in range(len(V))))
db = sqlite3.connect("search.db"); db.executescript("""PRAGMA page_size=4096;
CREATE VIRTUAL TABLE word USING fts5(text, content='', contentless_delete=1, tokenize='porter unicode61');
CREATE TABLE doc(rowid INTEGER PRIMARY KEY, host TEXT, n INT, ts TEXT, weight REAL);""")
t0 = datetime.datetime(2026, 1, 1)
with open("raw.tsv", "w") as f:
    f.write("n\thost\trole\tmodel\tts\ttokens\ttext\n")
    for n in range(N):
        k = min(4000, max(3, int(R.lognormvariate(4.0, 1.2)))); text = " ".join(R.choices(V, cum_weights=cum, k=k))
        ts = (t0 + datetime.timedelta(minutes=3 * n)).isoformat(" "); role = R.choice(("user", "assistant", "tool"))
        f.write(f"{n}\thost{n % 5}\t{role}\tmodel{R.randint(0, 9)}\t{ts}\t{k * 2}\t{text}\n")
        db.execute("INSERT INTO word(rowid, text) VALUES(?,?)", (n + 1, text)); db.execute("INSERT INTO doc VALUES(?,?,?,?,?)", (n + 1, f"host{n % 5}", n, ts, 1.0 if role == "tool" else 10.0))
db.execute("INSERT INTO word(word) VALUES('optimize')"); db.commit(); db.execute("VACUUM")
