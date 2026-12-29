-- Sign-in steps that wait for the user are not failures. Older clients reported them as errors.
-- Views only: no table or row changes.

DROP VIEW IF EXISTS daily_counts;
CREATE VIEW daily_counts AS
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

DROP VIEW IF EXISTS report_counts;
CREATE VIEW report_counts AS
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
