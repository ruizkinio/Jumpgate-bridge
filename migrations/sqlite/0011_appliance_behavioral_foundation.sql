CREATE TABLE rec_behavioral_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL CHECK (
    length(event_id) BETWEEN 8 AND 160 AND event_id NOT GLOB '*[^A-Za-z0-9_.:-]*'
  ),
  event_kind TEXT NOT NULL CHECK (
    event_kind IN (
      'completion',
      'playback_start',
      'playback_progress',
      'playback_stop',
      'playback_error',
      'playback_rebuffer',
      'source_switch',
      'audio_track_change',
      'subtitle_track_change',
      'output_observation'
    )
  ),
  source_origin TEXT NOT NULL CHECK (
    source_origin IN ('history_completion', 'device_telemetry')
  ),
  device_id TEXT CHECK (
    device_id IS NULL OR
    (length(device_id) BETWEEN 8 AND 128 AND device_id NOT GLOB '*[^A-Za-z0-9_-]*')
  ),
  attempt_id TEXT CHECK (
    attempt_id IS NULL OR
    (length(attempt_id) = 36 AND attempt_id NOT GLOB '*[^0-9a-f-]*')
  ),
  session_id TEXT CHECK (
    session_id IS NULL OR
    (length(session_id) BETWEEN 8 AND 128 AND session_id NOT GLOB '*[^A-Za-z0-9_-]*')
  ),
  session_revision INTEGER CHECK (
    session_revision IS NULL OR session_revision BETWEEN 1 AND 9007199254740991
  ),
  history_generation INTEGER NOT NULL CHECK (
    history_generation BETWEEN 1 AND 9007199254740991
  ),
  content_key TEXT CHECK (
    content_key IS NULL OR
    (length(content_key) = 64 AND content_key NOT GLOB '*[^a-f0-9]*')
  ),
  canonical_identity TEXT CHECK (
    canonical_identity IS NULL OR
    (json_valid(canonical_identity) AND json_type(canonical_identity) = 'object' AND
      length(CAST(canonical_identity AS BLOB)) <= 16384)
  ),
  provider_id TEXT CHECK (
    provider_id IS NULL OR (length(provider_id) BETWEEN 1 AND 256)
  ),
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  outcome_class TEXT CHECK (
    outcome_class IS NULL OR outcome_class IN (
      'completed',
      'technical_playback_failure',
      'source_replacement',
      'accidental_selection',
      'intentional_abandonment',
      'interrupted_viewing',
      'unknown_outcome'
    )
  ),
  watched_ms INTEGER NOT NULL DEFAULT 0 CHECK (watched_ms >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  request_digest TEXT NOT NULL CHECK (
    length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'
  ),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND json_type(payload_json) = 'object' AND
    length(CAST(payload_json AS BLOB)) <= 32768
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (profile_id, event_id),
  CHECK (
    (source_origin = 'history_completion' AND completed = 1 AND event_kind = 'completion' AND outcome_class = 'completed') OR
    (source_origin = 'device_telemetry' AND completed = 0 AND event_kind != 'completion' AND (outcome_class IS NULL OR outcome_class != 'completed'))
  )
);
CREATE INDEX rec_behavioral_events_profile_created_idx
  ON rec_behavioral_events (profile_id, created_at DESC, id DESC);
CREATE INDEX rec_behavioral_events_profile_session_idx
  ON rec_behavioral_events (profile_id, session_id, created_at DESC);
CREATE INDEX rec_behavioral_events_profile_attempt_idx
  ON rec_behavioral_events (profile_id, attempt_id, created_at DESC);
CREATE INDEX rec_behavioral_events_profile_content_idx
  ON rec_behavioral_events (profile_id, content_key, created_at DESC);

CREATE TABLE rec_feedback_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL CHECK (
    length(event_id) BETWEEN 8 AND 160 AND event_id NOT GLOB '*[^A-Za-z0-9_.:-]*'
  ),
  device_id TEXT CHECK (
    device_id IS NULL OR
    (length(device_id) BETWEEN 8 AND 128 AND device_id NOT GLOB '*[^A-Za-z0-9_-]*')
  ),
  history_generation INTEGER NOT NULL CHECK (
    history_generation BETWEEN 1 AND 9007199254740991
  ),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 256),
  canonical_identity TEXT CHECK (
    canonical_identity IS NULL OR
    (json_valid(canonical_identity) AND json_type(canonical_identity) = 'object' AND
      length(CAST(canonical_identity AS BLOB)) <= 16384)
  ),
  feedback TEXT NOT NULL CHECK (
    feedback IN ('love', 'like', 'dislike', 'not_interested')
  ),
  snapshot_id TEXT CHECK (
    snapshot_id IS NULL OR (length(snapshot_id) BETWEEN 1 AND 128)
  ),
  row_id TEXT CHECK (
    row_id IS NULL OR (length(row_id) BETWEEN 1 AND 128)
  ),
  position INTEGER CHECK (position IS NULL OR (position >= 0 AND position <= 10000)),
  request_digest TEXT NOT NULL CHECK (
    length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (profile_id, event_id)
);
CREATE INDEX rec_feedback_events_profile_created_idx
  ON rec_feedback_events (profile_id, created_at DESC, id DESC);

CREATE TABLE rec_impressions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL CHECK (
    length(event_id) BETWEEN 8 AND 160 AND event_id NOT GLOB '*[^A-Za-z0-9_.:-]*'
  ),
  device_id TEXT CHECK (
    device_id IS NULL OR
    (length(device_id) BETWEEN 8 AND 128 AND device_id NOT GLOB '*[^A-Za-z0-9_-]*')
  ),
  history_generation INTEGER NOT NULL CHECK (
    history_generation BETWEEN 1 AND 9007199254740991
  ),
  snapshot_id TEXT NOT NULL CHECK (length(snapshot_id) BETWEEN 1 AND 128),
  row_id TEXT NOT NULL CHECK (length(row_id) BETWEEN 1 AND 128),
  position INTEGER NOT NULL CHECK (position >= 0 AND position <= 10000),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 256),
  interaction TEXT NOT NULL CHECK (
    interaction IN ('exposure', 'focus', 'click', 'play_intent')
  ),
  viewed_ms INTEGER NOT NULL DEFAULT 0 CHECK (viewed_ms >= 0),
  request_digest TEXT NOT NULL CHECK (
    length(request_digest) = 64 AND request_digest NOT GLOB '*[^a-f0-9]*'
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (profile_id, event_id)
);
CREATE INDEX rec_impressions_profile_created_idx
  ON rec_impressions (profile_id, created_at DESC, id DESC);
CREATE INDEX rec_impressions_profile_snapshot_idx
  ON rec_impressions (profile_id, snapshot_id, row_id, position);

CREATE TABLE native_source_selections (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  query_id TEXT NOT NULL CHECK (
    length(query_id) BETWEEN 8 AND 128 AND query_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  candidate_id TEXT NOT NULL CHECK (
    length(candidate_id) BETWEEN 8 AND 128 AND candidate_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  device_id TEXT NOT NULL CHECK (
    length(device_id) BETWEEN 8 AND 128 AND device_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  profile_revision INTEGER NOT NULL CHECK (
    profile_revision BETWEEN 1 AND 9007199254740991
  ),
  device_generation INTEGER NOT NULL CHECK (
    device_generation BETWEEN 1 AND 9007199254740991
  ),
  provider_revision TEXT NOT NULL CHECK (length(provider_revision) BETWEEN 1 AND 128),
  playback_generation TEXT NOT NULL CHECK (length(playback_generation) BETWEEN 1 AND 128),
  provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 256),
  content_key TEXT NOT NULL CHECK (
    length(content_key) = 64 AND content_key NOT GLOB '*[^a-f0-9]*'
  ),
  attempt_id TEXT CHECK (
    attempt_id IS NULL OR
    (length(attempt_id) = 36 AND attempt_id NOT GLOB '*[^0-9a-f-]*')
  ),
  transport_envelope TEXT NOT NULL CHECK (
    json_valid(transport_envelope) AND
    length(CAST(transport_envelope AS BLOB)) <= 262144
  ),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  resolved_at INTEGER CHECK (resolved_at IS NULL OR resolved_at >= created_at),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (profile_id, query_id, candidate_id),
  UNIQUE (profile_id, device_id, attempt_id)
);
CREATE INDEX native_source_selections_expires_idx
  ON native_source_selections (expires_at);
CREATE INDEX native_source_selections_profile_device_idx
  ON native_source_selections (profile_id, device_id, created_at DESC);
