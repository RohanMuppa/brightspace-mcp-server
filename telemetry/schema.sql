CREATE TABLE IF NOT EXISTS reports (
  batch TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  version TEXT NOT NULL,
  client TEXT NOT NULL,
  protocol TEXT NOT NULL,
  node_major INTEGER NOT NULL,
  os TEXT NOT NULL,
  counters TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS reports_day ON reports(day);

CREATE TABLE IF NOT EXISTS activity (
  day TEXT NOT NULL,
  installation TEXT NOT NULL,
  PRIMARY KEY (day, installation)
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS daily_counts AS
SELECT day, client, os, version, protocol, node_major,
       json_extract(counter.value, '$.kind') AS kind,
       json_extract(counter.value, '$.name') AS name,
       json_extract(counter.value, '$.outcome') AS outcome,
       json_extract(counter.value, '$.reason') AS reason,
       json_extract(counter.value, '$.duration') AS duration,
       SUM(json_extract(counter.value, '$.count')) AS calls
FROM reports, json_each(reports.counters) AS counter
GROUP BY day, client, os, version, protocol, node_major, kind, name, outcome, reason, duration;
