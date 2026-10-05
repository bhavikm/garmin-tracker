-- Run: sqlite3 data/analysis.sqlite < analysis.sql
.headers on
.mode column

-- Available FIT message types, including proprietary numeric types.
SELECT message_type, COUNT(*) AS messages
FROM fit_messages GROUP BY message_type ORDER BY messages DESC;

-- These summaries populate after API collection.
SELECT * FROM daily_summary ORDER BY day DESC LIMIT 14;
SELECT * FROM sleep_summary ORDER BY day DESC LIMIT 14;
SELECT activity_id, sport, start_local, distance_m, duration_seconds
FROM activities ORDER BY start_local DESC LIMIT 20;
