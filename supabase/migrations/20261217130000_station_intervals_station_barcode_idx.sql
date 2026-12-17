-- rpt.station_performance joins each visit of the period back to all passes
-- of the same station and element (visits CTE: on station_no and barcode).
-- With only (station_no, start_at) and (barcode, start_at) to choose from,
-- the planner can AND two bitmaps per visit, reading every pass of the
-- station each time. One index on both columns makes it a direct lookup.
-- Measured on the fixture data (analyzed): station_performance over 28 days
-- 64 -> 33 ms, over a year 205 -> 105 ms, month_report 56 -> 34 ms.
--
-- Not concurrently: scripts/migrate.mjs runs each file in a transaction. The
-- build holds a write lock on core.station_intervals while it is built (the
-- sync cron waits for it).
create index if not exists station_intervals_station_barcode_idx
  on core.station_intervals (station_no, barcode);
