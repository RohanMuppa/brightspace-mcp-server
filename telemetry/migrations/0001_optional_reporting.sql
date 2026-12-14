ALTER TABLE reports ADD COLUMN school TEXT;
ALTER TABLE reports ADD COLUMN arch TEXT;
ALTER TABLE reports ADD COLUMN details TEXT;
ALTER TABLE reports ADD COLUMN installation_hash BLOB;
ALTER TABLE activity ADD COLUMN history TEXT;

CREATE TABLE IF NOT EXISTS cohorts (
  first_day TEXT PRIMARY KEY,
  observed INTEGER NOT NULL DEFAULT 0,
  fresh INTEGER NOT NULL DEFAULT 0,
  d1 INTEGER NOT NULL DEFAULT 0,
  d7 INTEGER NOT NULL DEFAULT 0,
  d30 INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS report_counts AS
SELECT day, school, arch, version, client,
       json_extract(details, '$.mode') AS mode,
       json_extract(details, '$.install') AS install_method,
       json_extract(details, '$.access') AS access_method,
       json_extract(counter.value, '$.kind') AS kind,
       json_extract(counter.value, '$.name') AS name,
       json_extract(counter.value, '$.outcome') AS outcome,
       json_extract(counter.value, '$.count') AS calls,
       json_extract(counter.value, '$.units') AS units
FROM reports, json_each(reports.counters) AS counter;
