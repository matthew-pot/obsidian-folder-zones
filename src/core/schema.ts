/** 状態の表（§3.2）。制約の素通りを DB の側でも塞ぐ */
export const DDL = `
PRAGMA foreign_keys = ON;
CREATE TABLE objects (
  obj_id        TEXT PRIMARY KEY CHECK (length(obj_id) = 36),
  kind          TEXT NOT NULL DEFAULT 'NOTE' CHECK (kind IN ('NOTE','FOLDER')),
  title         TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('INBOX','PROJECT','AREA','RESOURCE','MEMBER','ARCHIVE')),
  archived_from TEXT CHECK (archived_from IN ('PROJECT','AREA','RESOURCE','MEMBER')),
  lease_until   INTEGER,
  exit_criteria TEXT,
  next_step     TEXT,
  prev_container TEXT,
  archived_at   INTEGER,
  frozen_hash   BLOB CHECK (frozen_hash IS NULL OR length(frozen_hash) = 32),
  hydration     TEXT NOT NULL DEFAULT 'HYDRATED' CHECK (hydration IN ('HYDRATED','STUB')),
  last_op       TEXT NOT NULL,
  discarded_at  INTEGER,
  discarded_op  TEXT,
  purged_at     INTEGER,
  CONSTRAINT project_invariants CHECK (
    state <> 'PROJECT' OR purged_at IS NOT NULL OR (
      lease_until IS NOT NULL AND exit_criteria IS NOT NULL
      AND length(trim(exit_criteria, ' ' || char(9,10,13,12288))) > 0)),
  CONSTRAINT archive_invariants CHECK (
    (state = 'ARCHIVE') =
    (archived_from IS NOT NULL AND archived_at IS NOT NULL AND frozen_hash IS NOT NULL)),
  CONSTRAINT discard_invariants CHECK (
    (discarded_at IS NULL) = (discarded_op IS NULL)
    AND (purged_at IS NULL OR discarded_at IS NOT NULL)),
  CONSTRAINT stub_only_archive CHECK (hydration = 'HYDRATED' OR state = 'ARCHIVE')
) STRICT;
CREATE INDEX objects_by_discard ON objects(discarded_op) WHERE discarded_op IS NOT NULL;

CREATE TABLE edges (
  src_id     TEXT NOT NULL REFERENCES objects(obj_id),
  dst_id     TEXT NOT NULL REFERENCES objects(obj_id),
  rel_type   TEXT NOT NULL CHECK (rel_type IN ('PART_OF','GOVERNED_BY','DEPENDS_ON','FORKED_FROM')),
  created_op TEXT NOT NULL,
  PRIMARY KEY (src_id, dst_id, rel_type),
  CHECK (src_id <> dst_id)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX one_container ON edges(src_id) WHERE rel_type = 'PART_OF';
CREATE UNIQUE INDEX one_area      ON edges(src_id) WHERE rel_type = 'GOVERNED_BY';
CREATE INDEX edges_by_dst ON edges(dst_id, rel_type);

CREATE TABLE archive_snapshots (
  snap_op       TEXT PRIMARY KEY,
  obj_id        TEXT NOT NULL REFERENCES objects(obj_id),
  archived_from TEXT NOT NULL CHECK (archived_from IN ('PROJECT','AREA','RESOURCE','MEMBER')),
  archived_at   INTEGER NOT NULL,
  frozen_hash   BLOB NOT NULL CHECK (length(frozen_hash) = 32),
  outcome       TEXT CHECK (outcome IN ('DONE','DROPPED')),
  erased_op     TEXT,
  reopened_op   TEXT,
  CHECK ((archived_from = 'PROJECT') = (outcome IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_open_snapshot ON archive_snapshots(obj_id) WHERE reopened_op IS NULL;
CREATE INDEX snapshots_by_obj ON archive_snapshots(obj_id);

CREATE TABLE pins (
  snap_op     TEXT NOT NULL REFERENCES archive_snapshots(snap_op),
  target_id   TEXT NOT NULL REFERENCES objects(obj_id),
  target_hash BLOB NOT NULL CHECK (length(target_hash) = 32),
  via         TEXT NOT NULL CHECK (via IN ('EDGE','BODY_LINK','EMBED')),
  depth       INTEGER NOT NULL CHECK (depth >= 1),
  PRIMARY KEY (snap_op, target_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE project_spells (
  start_op   TEXT PRIMARY KEY,
  obj_id     TEXT NOT NULL REFERENCES objects(obj_id),
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  ended_by   TEXT CHECK (ended_by IN ('DONE','DROPPED','LEFT')),
  CHECK ((ended_at IS NULL) = (ended_by IS NULL))
) STRICT;
CREATE INDEX spells_by_obj ON project_spells(obj_id);

CREATE TABLE severed_edges (
  op_id    TEXT NOT NULL,
  src_id   TEXT NOT NULL,
  dst_id   TEXT NOT NULL,
  rel_type TEXT NOT NULL,
  PRIMARY KEY (op_id, src_id, dst_id, rel_type)
) STRICT, WITHOUT ROWID;

CREATE TABLE fork_bases (
  fork_id   TEXT PRIMARY KEY REFERENCES objects(obj_id),
  base_hash BLOB NOT NULL CHECK (length(base_hash) = 32),
  set_op    TEXT NOT NULL
) STRICT;

CREATE TABLE devices (
  dev       TEXT PRIMARY KEY,
  joined_op TEXT NOT NULL,
  cut_seq   INTEGER,
  max_rules INTEGER NOT NULL
) STRICT;
CREATE TABLE attestations (
  manifest_hash BLOB NOT NULL CHECK (length(manifest_hash) = 32),
  dev           TEXT NOT NULL REFERENCES devices(dev),
  verified_at   INTEGER NOT NULL,
  PRIMARY KEY (manifest_hash, dev)
) STRICT, WITHOUT ROWID;

CREATE TABLE rejected_ops (
  op_id  TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  detail TEXT
) STRICT;

-- 活性の元になる日次の編集量（UTC の日。checkpoint に含める）
CREATE TABLE edit_days (
  obj_id TEXT NOT NULL REFERENCES objects(obj_id),
  day    INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  PRIMARY KEY (obj_id, day)
) STRICT, WITHOUT ROWID;
-- 作成と、STALE の猶予期間の起点（PROJECT になった時刻か、最後の更新）
CREATE TABLE clocks (
  obj_id     TEXT PRIMARY KEY REFERENCES objects(obj_id),
  created_at INTEGER NOT NULL,
  grace_from INTEGER NOT NULL
) STRICT;
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
INSERT INTO meta VALUES ('rules', '1');

-- 端末ローカルの派生値（複製しない）
CREATE TABLE activity (
  obj_id    TEXT PRIMARY KEY REFERENCES objects(obj_id),
  energy    REAL NOT NULL DEFAULT 0 CHECK (energy >= 0),
  energy_at INTEGER NOT NULL
) STRICT;

CREATE VIEW effective_state AS
SELECT o.obj_id,
       CASE WHEN o.state = 'MEMBER' THEN c.state ELSE o.state END AS state,
       e.dst_id AS container_id
FROM objects o
LEFT JOIN edges   e ON e.src_id = o.obj_id AND e.rel_type = 'PART_OF'
LEFT JOIN objects c ON c.obj_id = e.dst_id;
`;

/** checkpoint を読み込んだ後に作る（§4.5：トリガを通すと凍結済みの関係が拒否される） */
export const TRIGGERS = `
CREATE TRIGGER edges_immutable BEFORE UPDATE ON edges
BEGIN SELECT RAISE(ABORT, 'EDGES_IMMUTABLE'); END;
CREATE TRIGGER edges_endpoint_types BEFORE INSERT ON edges
BEGIN
  SELECT RAISE(ABORT, 'EDGE_TYPE_VIOLATION')
  WHERE NOT EXISTS (
    SELECT 1 FROM objects s, objects d
    WHERE s.obj_id = NEW.src_id AND d.obj_id = NEW.dst_id AND (
         (NEW.rel_type = 'PART_OF'     AND s.state = 'MEMBER'  AND d.kind = 'FOLDER' AND d.state <> 'MEMBER')
      OR (NEW.rel_type = 'GOVERNED_BY' AND s.state = 'PROJECT' AND d.state = 'AREA')
      OR (NEW.rel_type = 'DEPENDS_ON'  AND s.state IN ('PROJECT','AREA','MEMBER','RESOURCE')
          AND (d.state = 'RESOURCE' OR (d.state = 'MEMBER' AND EXISTS (
                 SELECT 1 FROM edges p JOIN objects c ON c.obj_id = p.dst_id
                 WHERE p.src_id = d.obj_id AND p.rel_type = 'PART_OF' AND c.state = 'RESOURCE'))))
      OR (NEW.rel_type = 'FORKED_FROM' AND s.state <> 'ARCHIVE')));
END;
CREATE TRIGGER edges_acyclic BEFORE INSERT ON edges
WHEN NEW.rel_type IN ('DEPENDS_ON','FORKED_FROM')
BEGIN
  SELECT RAISE(ABORT, 'DAG_CYCLE_DETECTED')
  WHERE EXISTS (
    WITH RECURSIVE reach(id) AS (
      SELECT NEW.dst_id
      UNION
      SELECT e.dst_id FROM edges e JOIN reach r ON e.src_id = r.id
      WHERE e.rel_type = NEW.rel_type)
    SELECT 1 FROM reach WHERE id = NEW.src_id);
END;
`;

/** checkpoint に書き出す表。activity は端末ローカルなので含めない */
export const REPLICATED = [
  "objects", "edges", "archive_snapshots", "pins", "project_spells", "severed_edges", "fork_bases",
  "devices", "attestations", "rejected_ops", "edit_days", "clocks", "meta",
] as const;
