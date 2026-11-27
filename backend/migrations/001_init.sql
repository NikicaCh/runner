CREATE TABLE IF NOT EXISTS activities (
  activity_id        INTEGER PRIMARY KEY,
  start_time_utc     TEXT NOT NULL,
  start_time_local   TEXT,
  time_zone          TEXT,
  activity_type      TEXT NOT NULL,
  event_type         TEXT,
  distance_m         REAL,
  duration_s         REAL,
  moving_duration_s  REAL,
  elapsed_duration_s REAL,
  avg_speed_mps      REAL,
  max_speed_mps      REAL,
  elevation_gain_m   REAL,
  elevation_loss_m   REAL,
  avg_hr             REAL,
  max_hr             REAL,
  avg_cadence_spm    REAL,
  calories           REAL,
  aerobic_te         REAL,
  anaerobic_te       REAL,
  training_load      REAL,
  summary_json       TEXT NOT NULL,
  fit_decoded_at     TEXT,
  fit_error          TEXT,
  synced_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activities_start ON activities (start_time_utc DESC, activity_id DESC);

CREATE TABLE IF NOT EXISTS activity_laps (
  activity_id      INTEGER NOT NULL REFERENCES activities (activity_id) ON DELETE CASCADE,
  lap_index        INTEGER NOT NULL,
  start_time_utc   TEXT,
  distance_m       REAL,
  duration_s       REAL,
  avg_speed_mps    REAL,
  avg_hr           REAL,
  max_hr           REAL,
  avg_cadence_spm  REAL,
  ascent_m         REAL,
  descent_m        REAL,
  PRIMARY KEY (activity_id, lap_index)
);

CREATE TABLE IF NOT EXISTS activity_hr_zone_time (
  activity_id INTEGER NOT NULL REFERENCES activities (activity_id) ON DELETE CASCADE,
  zone        INTEGER NOT NULL CHECK (zone BETWEEN 1 AND 5),
  seconds     REAL NOT NULL,
  PRIMARY KEY (activity_id, zone)
);

CREATE TABLE IF NOT EXISTS sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
