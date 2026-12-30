-- Speed measurements as hourly histograms: one row per hour, source (web = real browser visits, api = request
-- latency), metric name and log-scale bucket. Only fixed names and counts are stored: no users, URLs or ids.
-- Rows older than 8 days are deleted when new data is flushed.
-- Applied by src/db/database.js; written and read by src/services/metrics-service.js.

CREATE TABLE perf_histogram (
  hour INTEGER NOT NULL,          -- start of the hour, in ms since 1970
  source TEXT NOT NULL,           -- 'web' | 'api'
  name TEXT NOT NULL,             -- e.g. 'LCP', 'dashboard:LCP', 'GET /api/v1/notes/:videoId'
  bucket INTEGER NOT NULL,        -- see bucketOf() in metrics-service.js
  count INTEGER NOT NULL,
  errors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, source, name, bucket)
);
