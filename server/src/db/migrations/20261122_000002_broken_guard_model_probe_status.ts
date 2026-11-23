// model_probe_status — per-model broken-state tracking (Stage 3).
// 9 new columns added to the existing model_probe_status table.
// This migration must be idempotent: columns may already exist on a
// production DB from a newer app build, so each ALTER is guarded by a
// hasColumn() check matching the convention established by
// 20260726_000001_cooldown_probe_provenance.ts.
import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'model_probe_status', 'consecutive_broken_count')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN consecutive_broken_count INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'last_broken_at')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN last_broken_at TEXT').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'total_broken_24h')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN total_broken_24h INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'state')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN state TEXT NOT NULL DEFAULT \'operational\'').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'demoted_at')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN demoted_at TEXT').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'demote_reason')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN demote_reason TEXT').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'demote_count')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN demote_count INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'last_probe_at')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN last_probe_at TEXT').run();
  }
  if (!hasColumn(db, 'model_probe_status', 'last_probe_result')) {
    db.prepare('ALTER TABLE model_probe_status ADD COLUMN last_probe_result TEXT').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'model_probe_status', 'last_probe_result')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN last_probe_result').run();
  }
  if (hasColumn(db, 'model_probe_status', 'last_probe_at')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN last_probe_at').run();
  }
  if (hasColumn(db, 'model_probe_status', 'demote_count')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN demote_count').run();
  }
  if (hasColumn(db, 'model_probe_status', 'demote_reason')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN demote_reason').run();
  }
  if (hasColumn(db, 'model_probe_status', 'demoted_at')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN demoted_at').run();
  }
  if (hasColumn(db, 'model_probe_status', 'state')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN state').run();
  }
  if (hasColumn(db, 'model_probe_status', 'total_broken_24h')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN total_broken_24h').run();
  }
  if (hasColumn(db, 'model_probe_status', 'last_broken_at')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN last_broken_at').run();
  }
  if (hasColumn(db, 'model_probe_status', 'consecutive_broken_count')) {
    db.prepare('ALTER TABLE model_probe_status DROP COLUMN consecutive_broken_count').run();
  }
}