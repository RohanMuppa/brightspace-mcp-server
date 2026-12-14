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
