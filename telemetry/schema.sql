CREATE TABLE IF NOT EXISTS reports (
  batch TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  version TEXT NOT NULL,
  client TEXT NOT NULL,
  protocol TEXT NOT NULL,
  node_major INTEGER NOT NULL,
  os TEXT NOT NULL,
  counters TEXT NOT NULL,
  school TEXT,
  arch TEXT,
  details TEXT,
  installation_hash BLOB
);

CREATE INDEX IF NOT EXISTS reports_day ON reports(day);

CREATE TABLE IF NOT EXISTS activity (
  day TEXT NOT NULL,
  installation TEXT NOT NULL,
  history TEXT,
  PRIMARY KEY (day, installation)
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS daily_counts AS
SELECT day, client, os, version, protocol, node_major,
       json_extract(counter.value, '$.kind') AS kind,
       json_extract(counter.value, '$.name') AS name,
       CASE WHEN json_extract(counter.value, '$.outcome') = 'error'
            AND json_extract(counter.value, '$.reason') IN ('mfaPending', 'automaticPending', 'inProgress')
         THEN 'pending' ELSE json_extract(counter.value, '$.outcome') END AS outcome,
       json_extract(counter.value, '$.reason') AS reason,
       json_extract(counter.value, '$.duration') AS duration,
       SUM(json_extract(counter.value, '$.count')) AS calls
FROM reports, json_each(reports.counters) AS counter
GROUP BY day, client, os, version, protocol, node_major, kind, name, outcome, reason, duration;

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
       CASE WHEN json_extract(counter.value, '$.outcome') = 'error'
            AND json_extract(counter.value, '$.reason') IN ('mfaPending', 'automaticPending', 'inProgress')
         THEN 'pending' ELSE json_extract(counter.value, '$.outcome') END AS outcome,
       json_extract(counter.value, '$.count') AS calls,
       json_extract(counter.value, '$.units') AS units
FROM reports, json_each(reports.counters) AS counter;

CREATE TABLE IF NOT EXISTS diagnostics (
  day TEXT NOT NULL,
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  tool TEXT NOT NULL,
  operation TEXT NOT NULL,
  stage TEXT NOT NULL,
  outcome TEXT NOT NULL,
  event TEXT NOT NULL,
  reason TEXT NOT NULL,
  mode TEXT NOT NULL,
  size_range TEXT NOT NULL,
  size_source TEXT NOT NULL,
  size_limit TEXT NOT NULL,
  observations INTEGER NOT NULL,
  PRIMARY KEY (day, version, os, tool, operation, stage, outcome, event, reason, mode, size_range, size_source, size_limit)
) WITHOUT ROWID;
