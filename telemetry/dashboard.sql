WITH active AS (
  SELECT installation, MAX(day) AS latest, COUNT(*) AS days
  FROM activity
  WHERE day >= date('now', '-29 days')
  GROUP BY installation
)
SELECT COUNT(*) FILTER (WHERE latest = date('now')) AS today,
       COUNT(*) FILTER (WHERE latest >= date('now', '-6 days')) AS last_7_days,
       COUNT(*) AS last_30_days,
       COUNT(*) FILTER (WHERE days > 1) AS multiple_days,
       COUNT(*) FILTER (WHERE days = 1) AS one_day
FROM active;

SELECT day, COUNT(*) AS active_installations,
       COUNT(*) FILTER (WHERE history = 'firstFresh') AS first_tool_after_fresh_setup,
       COUNT(*) FILTER (WHERE history = 'firstUnknown') AS first_observed_prior_history_unknown,
       COUNT(*) FILTER (WHERE history = 'returning') AS returning_installations,
       COUNT(*) FILTER (WHERE history IS NULL OR history = 'unknown') AS history_unknown
FROM activity WHERE day >= date('now', '-29 days') GROUP BY day ORDER BY day DESC;

SELECT kind, name, outcome, reason, duration, SUM(calls) AS observations
FROM daily_counts WHERE kind IN ('tool', 'auth') AND day >= date('now', '-29 days')
GROUP BY kind, name, outcome, reason, duration ORDER BY kind DESC, name, outcome, reason, duration;

SELECT client, os, node_major, protocol, version, SUM(calls) AS tool_calls
FROM daily_counts WHERE kind = 'tool' AND day >= date('now', '-29 days')
GROUP BY client, os, node_major, protocol, version ORDER BY tool_calls DESC;

SELECT day, kind, name, SUM(calls) AS observations,
       SUM(CASE WHEN outcome = 'pending' THEN calls ELSE 0 END) AS pending,
       SUM(CASE WHEN outcome = 'error' THEN calls ELSE 0 END) AS failed,
       ROUND(100.0 * SUM(CASE WHEN outcome = 'success' THEN calls ELSE 0 END)
         / NULLIF(SUM(CASE WHEN outcome IN ('success', 'error') THEN calls ELSE 0 END), 0), 1) AS success_pct
FROM daily_counts
WHERE day >= date('now', '-29 days') AND (kind = 'tool' OR name = 'signIn')
GROUP BY day, kind, name ORDER BY day DESC, observations DESC;

SELECT school, SUM(calls) AS tool_calls FROM report_counts
WHERE school IS NOT NULL AND kind = 'tool' AND day >= date('now', '-29 days')
GROUP BY school ORDER BY tool_calls DESC, school;

SELECT arch AS node_architecture, SUM(calls) AS tool_calls FROM report_counts
WHERE arch IS NOT NULL AND kind = 'tool' AND day >= date('now', '-29 days')
GROUP BY arch ORDER BY tool_calls DESC, arch;

SELECT school, name AS tool, SUM(calls) AS tool_calls FROM report_counts
WHERE school IS NOT NULL AND kind = 'tool' AND day >= date('now', '-29 days')
GROUP BY school, name ORDER BY school, tool_calls DESC, name;

SELECT school, SUM(calls) AS attempts, SUM(calls * (outcome = 'success')) AS successes,
       SUM(calls * (outcome = 'error')) AS errors, SUM(calls * (outcome = 'pending')) AS waiting_for_approval,
       ROUND(100.0 * SUM(calls * (outcome = 'success'))
         / NULLIF(SUM(calls * (outcome IN ('success', 'error'))), 0), 1) AS success_pct
FROM report_counts WHERE school IS NOT NULL AND kind = 'auth' AND name = 'signIn' AND day >= date('now', '-29 days')
GROUP BY school ORDER BY attempts DESC, school;

SELECT name AS login_method, outcome, SUM(calls) AS attempts FROM report_counts
WHERE kind = 'method' AND day >= date('now', '-29 days')
GROUP BY name, outcome ORDER BY attempts DESC;

SELECT mode AS server_mode, install_method, access_method, client, SUM(calls) AS tool_calls FROM report_counts
WHERE mode IS NOT NULL AND kind = 'tool' AND day >= date('now', '-29 days')
GROUP BY mode, install_method, access_method, client ORDER BY tool_calls DESC;

SELECT day, version, SUM(calls) AS tool_calls,
       ROUND(100.0 * SUM(calls) / SUM(SUM(calls)) OVER (PARTITION BY day), 1) AS daily_call_share_pct
FROM report_counts WHERE kind = 'tool' AND mode IS NOT NULL AND day >= date('now', '-29 days')
GROUP BY day, version ORDER BY day DESC, tool_calls DESC;

SELECT name AS tool, SUM(calls) AS files_saved, ROUND(SUM(units) / 16.0, 2) AS approx_mib
FROM report_counts WHERE kind = 'file' AND day >= date('now', '-29 days')
GROUP BY name ORDER BY files_saved DESC;

SELECT name AS session_duration, SUM(calls) AS sessions FROM report_counts
WHERE kind = 'session' AND day >= date('now', '-29 days') GROUP BY name ORDER BY sessions DESC;

WITH setup AS (
  SELECT day, SUM(calls * (name IN ('fresh', 'started'))) AS starts,
         SUM(calls * (name = 'fresh')) AS fresh_setups, SUM(calls * (name = 'completed')) AS completions
  FROM report_counts WHERE kind = 'setup' AND day >= date('now', '-29 days') GROUP BY day
)
SELECT day AS setup_day, starts, fresh_setups, completions,
       ROUND(100.0 * completions / NULLIF(starts, 0), 1) AS completion_pct
FROM setup ORDER BY day DESC;

WITH milestones(days) AS (VALUES (1), (7), (30)), retention AS (
  SELECT first_day, observed, fresh, days, date(first_day, '+' || days || ' days') < date('now') AS mature,
         CASE days WHEN 1 THEN d1 WHEN 7 THEN d7 ELSE d30 END AS returned
  FROM cohorts CROSS JOIN milestones WHERE first_day >= date('now', '-59 days')
)
SELECT first_day AS first_observed_tool_day, fresh AS after_fresh_setup, observed AS cohort_size,
       days AS return_day, CASE WHEN mature THEN 'Yes' ELSE 'No' END AS mature,
       CASE WHEN mature THEN observed END AS denominator,
       CASE WHEN mature THEN returned END AS returned,
       CASE WHEN mature AND returned <= observed THEN ROUND(100.0 * returned / NULLIF(observed, 0), 1) END AS retained_pct
FROM retention ORDER BY first_day DESC, days;

SELECT tool, os, version, event, outcome, reason, stage, operation, mode, size_range, size_source, size_limit,
       SUM(observations) AS observations
FROM diagnostics WHERE day >= date('now', '-29 days')
GROUP BY tool, os, version, event, outcome, reason, stage, operation, mode, size_range, size_source, size_limit
ORDER BY outcome = 'success', observations DESC, tool, os, version;

WITH linked AS (
  SELECT a.installation AS digest, a.day, a.history, r.school, r.arch, r.os, r.client, r.version, json_extract(r.details, '$.telemetryInstallation') AS setup_label,
         json_extract(c.value, '$.name') AS tool,
         json_extract(c.value, '$.outcome') AS outcome, json_extract(c.value, '$.count') AS calls
  FROM reports r JOIN activity a ON r.day = a.day AND r.installation_hash = a.installation,
       json_each(r.counters) AS c
  WHERE r.day >= date('now', '-29 days') AND json_extract(c.value, '$.kind') = 'tool'
)
SELECT substr(hex(digest), 1, 12) AS installation_label,
       CASE WHEN MIN(setup_label) = MAX(setup_label) THEN MIN(setup_label) ELSE 'unknown' END AS original_setup,
       day, CASE MAX(history) WHEN 'firstFresh' THEN 'First tool after fresh setup'
         WHEN 'firstUnknown' THEN 'First observed, earlier history unknown'
         WHEN 'returning' THEN 'Returning' ELSE 'Unknown' END AS activity,
       school, arch, os, client, version, tool, SUM(calls) AS tool_calls,
       SUM(calls * (outcome = 'success')) AS successes, SUM(calls * (outcome = 'error')) AS errors,
       SUM(calls * (outcome = 'pending')) AS pending, SUM(calls * (outcome = 'unknown')) AS unknown
FROM linked GROUP BY digest, day, school, arch, os, client, version, tool ORDER BY installation_label, day DESC, tool;
