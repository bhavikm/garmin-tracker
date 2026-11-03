-- One installation owns one Garmin account. Secrets never enter this database.
CREATE TABLE IF NOT EXISTS jobs (
  kind TEXT NOT NULL, key TEXT NOT NULL, cycle TEXT NOT NULL,
  available INTEGER NOT NULL DEFAULT 0, lease TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT, done INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(kind, key)
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(done, available);
CREATE TABLE IF NOT EXISTS samples (
  kind TEXT NOT NULL, key TEXT NOT NULL, fetched TEXT NOT NULL,
  object TEXT, display TEXT NOT NULL, PRIMARY KEY(kind, key)
);
CREATE INDEX IF NOT EXISTS samples_calendar ON samples(key,kind);
CREATE TABLE IF NOT EXISTS originals (
  object TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS revisions (
  kind TEXT NOT NULL, key TEXT NOT NULL, object TEXT NOT NULL,
  PRIMARY KEY(kind, key, object)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
