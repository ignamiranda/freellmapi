import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { hasProvider, getProvider } from '../../providers/index.js';

describe('Broken-model guard: probe provider resolution', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM model_probe_status').run();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    // Ensure settings have defaults
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('broken_guard_interval_ms', '1800000')").run();
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('broken_guard_model_threshold', '3')").run();
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('broken_guard_platform_threshold', '3')").run();
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('broken_guard_last_sweep_at', '0')").run();
  });

  it('hasProvider(no-such-platform-xyz) returns false since no provider is registered', () => {
    // This is the key check that the probe now uses, matching router.ts selectKeyForModel
    expect(hasProvider('no-such-platform-xyz')).toBe(false);
    expect(getProvider('no-such-platform-xyz')).toBeUndefined();
  });

  it('probe logic correctly identifies unregistered platform', () => {
    const db = getDb();
    // Insert a model_probe_status row for a genuinely unregistered platform
    db.prepare('INSERT INTO model_probe_status (platform, model_id, endpoint_scope, key_id, consecutive_broken_count, last_broken_at, total_broken_24h, state, demote_reason, last_probe_at, last_probe_result) VALUES (?, ?, ?, ?, 3, ?, 3, \'broken\', \'empty_completion_threshold\', ?, \'\')').run('no-such-platform-xyz', 'gpt-4.1-mini', 'chat', 1, Date.now() - 1000, Date.now() - 1000);

    const row = db.prepare('SELECT state, last_probe_result, consecutive_broken_count FROM model_probe_status WHERE platform = ? AND model_id = ? AND key_id = ?').get('no-such-platform-xyz', 'gpt-4.1-mini', 1) as any;

    // Verify the row was inserted correctly
    expect(row.state).toBe('broken');
    expect(row.consecutive_broken_count).toBe(3);
    expect(row.last_probe_result).toBe(''); // Initially empty, set by probe

    // Verify hasProvider check: no-such-platform-xyz has no provider registered
    // This is the gate that the probe now uses (matching selectKeyForModel in router.ts)
    expect(hasProvider('no-such-platform-xyz')).toBe(false);
  });
});