//! build-index LAKE [BATCH]: add search tables to a private copy of a pilake lake. Never the live one.
//! Prints numbers only, never text.
use anyhow::{Context, Result, ensure};
use duckdb::Connection;
use lake_terms::Index;
use std::{fs, time::Instant};

const PATHS: &str = "(starts_with(path, 'message.content.arguments') OR path IN ('message.content','message.content.text','message.content.thinking','message.errorMessage','content','content.text','summary','name','label'))";

fn peak() -> Result<u64> {
    let s = fs::read_to_string("/proc/self/status")?;
    Ok(s.lines().find(|l| l.starts_with("VmHWM")).context("VmHWM")?.split_whitespace().nth(1).context("VmHWM")?.parse::<u64>()? / 1024)
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let d = &args[0];
    let batch: i64 = args.get(1).map_or(Ok(20000), |s| s.parse())?;
    ensure!(!d.contains('\'') && !d.contains(".local/state"), "use a copy");
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(&format!("LOAD ducklake; LOAD sqlite; LOAD httpfs; SET memory_limit='8GB'; SET temp_directory='{d}/tmp'; SET temp_file_encryption=true;
        ATTACH 'ducklake:sqlite:{d}/cat.db' AS l (DATA_PATH '{d}/data/', OVERRIDE_DATA_PATH true, ENCRYPTED, DATA_INLINING_ROW_LIMIT 0);
        CREATE TABLE l.search_doc(doc BIGINT, len BIGINT, session INTEGER, ts TIMESTAMP, weight FLOAT);
        CREATE TABLE l.search_text(doc BIGINT, n BIGINT, i INTEGER, id VARCHAR, text VARCHAR);
        CREATE TABLE l.search_session(session INTEGER, host VARCHAR, file VARCHAR, gen INTEGER);
        CREATE TEMP VIEW live AS SELECT doc, len FROM l.search_doc"))?;
    let index = Index::new("search", "l.search_doc", "live", 1)?;
    let tx = db.transaction()?;
    index.init(&tx)?;
    tx.commit()?;
    for (t, rows) in [("search_doc", "32768"), ("search_posting", "32768"), ("search_text", "1024")] {
        for (o, v) in [("compression", "zstd"), ("version", "2"), ("row_group_size", rows)] {
            db.execute_batch(&format!("CALL l.set_option('parquet_{o}','{v}', table_name => '{t}')"))?;
        }
    }
    let t = Instant::now();
    db.execute_batch(&format!("
        INSERT INTO l.search_session SELECT row_number() OVER (ORDER BY host, file), host, file, max(gen) FROM l.entry GROUP BY host, file;
        CREATE TEMP TABLE src AS SELECT row_number() OVER (ORDER BY session, b.n, i) AS slot, session, b.n, i, ts, id,
            (CASE WHEN role = 'toolResult' OR starts_with(path, 'message.content.arguments') THEN 1 WHEN path LIKE '%.thinking' THEN 3 ELSE 10 END)::FLOAT AS weight, text
        FROM l.block b JOIN l.search_session USING (host, file, gen) JOIN l.entry e USING (host, file, gen, n) WHERE text <> '' AND {PATHS}"))?;
    let last: i64 = db.query_row("SELECT count(*) FROM src", [], |r| r.get(0))?;
    println!("{last} texts staged in {:.1}s", t.elapsed().as_secs_f64());
    let t = Instant::now();
    let mut low = 0;
    while low < last {
        let tx = db.transaction()?;
        tx.execute_batch(&format!("CREATE OR REPLACE TEMP TABLE fresh AS SELECT slot, text FROM src WHERE slot > {low} AND slot <= {}", low + batch))?;
        index.append(&tx, "fresh", "mapped")?;
        tx.execute_batch("INSERT INTO l.search_doc SELECT doc, len, session, ts, weight FROM mapped JOIN src USING (slot) ORDER BY doc;
            INSERT INTO l.search_text SELECT doc, n, i, id, text FROM mapped JOIN src USING (slot) ORDER BY doc")?;
        tx.commit()?;
        low += batch;
    }
    println!("index {:.1}s peak {} MB", t.elapsed().as_secs_f64(), peak()?);
    let t = Instant::now();
    db.execute_batch("CALL ducklake_merge_adjacent_files('l','search_doc'); CALL ducklake_merge_adjacent_files('l','search_posting'); CALL ducklake_merge_adjacent_files('l','search_text')")?;
    println!("merge {:.1}s peak {} MB", t.elapsed().as_secs_f64(), peak()?);
    for t in ["search_doc", "search_posting", "search_session", "search_text"] {
        let (n, mb): (i64, f64) = db.query_row(&format!("SELECT count(*), sum(data_file_size_bytes)/1e6 FROM ducklake_list_files('l','{t}')"), [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        println!("{t}: {n} files {mb:.1} MB");
    }
    Ok(())
}
