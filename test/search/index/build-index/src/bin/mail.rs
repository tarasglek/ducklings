//! mail MAIL_DB LAKE [BATCH]: a new lake with only search tables, from the table mail-text's output was loaded into.
//! Prints numbers only, never text.
use anyhow::{Context, Result, ensure};
use duckdb::Connection;
use lake_terms::Index;
use std::{fs, time::Instant};

/// Mails whose texts are read together
const BLOCK: i64 = 256;

fn peak() -> Result<u64> {
    let s = fs::read_to_string("/proc/self/status")?;
    Ok(s.lines().find(|l| l.starts_with("VmHWM")).context("VmHWM")?.split_whitespace().nth(1).context("VmHWM")?.parse::<u64>()? / 1024)
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let (src, d) = (&args[0], &args[1]);
    let batch: i64 = args.get(2).map_or(Ok(10000), |s| s.parse())?;
    ensure!(!d.contains('\'') && !src.contains('\''), "bad path");
    fs::create_dir(d)?;
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(&format!("LOAD ducklake; LOAD sqlite; LOAD httpfs; SET memory_limit='10GB'; SET temp_directory='{d}/tmp'; SET temp_file_encryption=true;
        ATTACH '{src}' AS src (READ_ONLY);
        ATTACH 'ducklake:sqlite:{d}/cat.db' AS l (DATA_PATH '{d}/data/', ENCRYPTED, DATA_INLINING_ROW_LIMIT 0);
        CREATE TABLE l.search_doc(doc BIGINT, len BIGINT, ts TIMESTAMP);
        CREATE TABLE l.search_text(doc BIGINT, id VARCHAR, subject VARCHAR, sender VARCHAR, text VARCHAR);
        CREATE TEMP TABLE texts AS FROM l.search_text;
        CREATE TEMP VIEW live AS SELECT doc, len FROM l.search_doc"))?;
    let index = Index::new("search", "l.search_doc", "live", 1)?;
    let tx = db.transaction()?;
    index.init(&tx)?;
    tx.commit()?;
    for (t, rows) in [("search_doc", "32768"), ("search_posting", "32768"), ("search_text", "2048")] {
        for (o, v) in [("compression", "zstd"), ("version", "2"), ("row_group_size", rows)] {
            db.execute_batch(&format!("CALL l.set_option('parquet_{o}','{v}', table_name => '{t}')"))?;
        }
    }
    let last: i64 = db.query_row("SELECT max(slot) FROM src.doc", [], |r| r.get(0))?;
    let (t, mut low) = (Instant::now(), 0);
    while low < last {
        let tx = db.transaction()?;
        tx.execute_batch(&format!("CREATE OR REPLACE TEMP TABLE part AS FROM src.doc WHERE slot > {low} AND slot <= {}; CREATE OR REPLACE TEMP TABLE fresh AS SELECT slot, text FROM part", low + batch))?;
        index.append(&tx, "fresh", "mapped")?;
        tx.execute_batch("INSERT INTO l.search_doc SELECT doc, len, ts FROM mapped JOIN part USING (slot) ORDER BY doc;
            INSERT INTO texts SELECT doc, id, subject, sender, text FROM mapped JOIN part USING (slot) ORDER BY doc")?;
        tx.commit()?;
        low += batch;
    }
    // A reader unpacks whole row groups, and DuckDB makes none under 2048 rows, unless each is a run of its own.
    let n: i64 = db.query_row("SELECT max(rowid) FROM texts", [], |r| r.get(0))?;
    let blocks = (0..=n).step_by(BLOCK as usize).map(|a| format!("SELECT * FROM texts WHERE rowid >= {a} AND rowid < {}", a + BLOCK)).collect::<Vec<_>>().join(" UNION ALL ");
    db.execute_batch(&format!("SET preserve_insertion_order=false; INSERT INTO l.search_text {blocks}; SET preserve_insertion_order=true"))?;
    println!("{last} mails, index {:.1}s peak {} MB", t.elapsed().as_secs_f64(), peak()?);
    let t = Instant::now();
    for t in ["search_doc", "search_posting"] { db.execute_batch(&format!("CALL ducklake_merge_adjacent_files('l','{t}')"))?; }
    println!("merge {:.1}s peak {} MB", t.elapsed().as_secs_f64(), peak()?);
    for t in ["search_doc", "search_posting", "search_text"] {
        let (n, mb): (i64, f64) = db.query_row(&format!("SELECT count(*), sum(data_file_size_bytes)/1e6 FROM ducklake_list_files('l','{t}')"), [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        println!("{t}: {n} files {mb:.1} MB");
    }
    Ok(())
}
