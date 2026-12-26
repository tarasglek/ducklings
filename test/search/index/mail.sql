CREATE TABLE mail AS FROM read_json('mail.jsonl.zst', columns={id:'VARCHAR',ts:'BIGINT',subject:'VARCHAR',sender:'VARCHAR',rcpt:'VARCHAR',body:'VARCHAR'}, format='newline_delimited', maximum_object_size=200000000);
CREATE OR REPLACE TABLE doc AS SELECT row_number() OVER (ORDER BY id) AS slot, id, make_timestamp(ts*1000000) AS ts, subject, sender[:300] AS sender,
  replace(subject || chr(10) || sender || chr(10) || rcpt[:2000] || chr(10) || chr(10) || regexp_replace(body, '(https?://[^[:space:]<>)\]"?#]{1,80})[^[:space:]<>)\]"]*', '\1', 'g'), chr(0), ' ') AS text FROM mail;
