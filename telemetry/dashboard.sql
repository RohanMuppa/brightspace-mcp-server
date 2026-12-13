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

WITH visits AS (
  SELECT day, MIN(day) OVER (PARTITION BY installation) AS first_seen
  FROM activity WHERE day >= date('now', '-29 days')
)
SELECT day, COUNT(*) AS active_installations, SUM(first_seen = day) AS first_in_window,
       SUM(first_seen < day) AS returning_installations
FROM visits GROUP BY day ORDER BY day DESC;

SELECT kind, name, outcome, reason, duration, SUM(calls) AS observations
FROM daily_counts WHERE day >= date('now', '-29 days')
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
