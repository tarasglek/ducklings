# Search index builders

What built the indexes for `src/search/`. They need [fts5-ducklake](https://github.com/tarasglek/fts5-ducklake)'s `lake-terms` with `absolute-positions.patch`: phrase search intersects positions, so they are stored as they are, not as differences. That makes the index larger.

- `build-index/`: adds `search_*` tables to a copy of a lake of chat sessions.
- `mail-text/`: subject, people and body of raw mails as JSON lines, without attachments.
- `mail.sql`: turns those lines into the table that was indexed. Links are cut to 80 characters.

Kept as a record. Only for copies: `build-index` writes to the lake that it is given.
