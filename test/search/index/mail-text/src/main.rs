//! mail-text DIR: the searchable text of every raw mail in DIR/xx/ID.eml, one JSON object per line on stdout.
//! Attachments are left out. Numbers go to stderr, never text.
use mail_parser::{AddressList, MessageParser};
use rayon::prelude::*;
use std::io::Write;

fn people(a: Option<AddressList>) -> String {
    a.map(|a| a.mailboxes().map(|x| format!("{} {}", x.name().unwrap_or(""), x.address().unwrap_or("")).trim().to_owned()).collect::<Vec<_>>().join(", ")).unwrap_or_default()
}

fn main() {
    let dir = std::env::args().nth(1).expect("DIR");
    let mut files: Vec<_> = (0..256).flat_map(|i| std::fs::read_dir(format!("{dir}/{i:02x}")).unwrap()).map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "eml"))
        .map(|p| (i64::from_str_radix(p.file_stem().unwrap().to_str().unwrap(), 16).unwrap(), p)).collect();
    files.sort_unstable();
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    let (mut n, mut bad, mut empty) = (0, 0, 0);
    for some in files.chunks(2048) {
        let rows: Vec<_> = some.par_iter().map(|(id, p)| {
            let raw = std::fs::read(p).unwrap();
            let Some(m) = MessageParser::default().parse(&raw) else { return (true, true, serde_json::json!({"id": format!("{id:x}")}).to_string()) };
            // The high bits of a Gmail id are the time it came in, for imported mail much later than its date.
            let came = (id >> 20) / 1000;
            let ts = m.date().map(|d| d.to_timestamp()).filter(|t| (315532800..=came + 86400).contains(t)).unwrap_or(came);
            let body = m.text_bodies().collect::<Vec<_>>().join("\n"); // HTML becomes text
            (false, body.trim().is_empty(), serde_json::json!({"id": format!("{id:x}"), "ts": ts, "subject": m.subject().unwrap_or(""), "sender": people(m.from()),
                "rcpt": ([people(m.to()), people(m.cc())].join(" ").trim()), "body": body}).to_string())
        }).collect();
        for (b, e, r) in rows { n += 1; bad += b as u32; empty += e as u32; writeln!(out, "{r}").unwrap(); }
    }
    out.flush().unwrap();
    eprintln!("{n} mails, {bad} not parsed, {empty} without text");
}
