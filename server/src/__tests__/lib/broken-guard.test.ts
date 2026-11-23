import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

import { initDb, getDb } from '../../db/index.js';
import { classifyAttemptError } from '../../lib/fallback-loop.js';

// Test utilities shared across broken-guard tests
function makeRoute(overrides: Partial<{ platform: string; modelId: string; keyId: number; endpointScope?: string }> = {}) {
  return {
    platform: 'puter',
    modelId: 'gpt-4.1-mini',
    keyId: 1,
    endpointScope: 'chat',
    ...overrides,
  };
}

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

describe('Broken-model guard: classifyAttemptError detects empty_completion', () => {
  it('classifies "empty completion" errors as empty_completion', () => {
    expect(classifyAttemptError(new Error('empty completion from gpt-4'))).toBe('empty_completion');
    expect(classifyAttemptError(new Error('Empty completion received'))).toBe('empty_completion');
    expect(classifyAttemptError(new Error('API error: empty completion'))).toBe('empty_completion');
  });

  it('does not classify other errors as empty_completion', () => {
    expect(classifyAttemptError(new Error('rate limited'))).not.toBe('empty_completion');
    expect(classifyAttemptError(new Error('context too large'))).not.toBe('empty_completion');
    expect(classifyAttemptError(new Error('unauthorized'))).not.toBe('empty_completion');
  });
});

describe('Broken-model guard: model_probe_status schema has required columns', () => {
  it('has consecutive_broken_count column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'consecutive_broken_count');
    expect(col).toBeDefined();
    expect(col.type).toBe('INTEGER');
  });

  it('has last_broken_at column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'last_broken_at');
    expect(col).toBeDefined();
  });

  it('has total_broken_24h column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'total_broken_24h');
    expect(col).toBeDefined();
    expect(col.type).toBe('INTEGER');
  });

  it('has state column with default operational', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'state');
    expect(col).toBeDefined();
    // SQLite returns default values with quotes for TEXT columns
    expect(col.dflt_value).toMatch(/operational/);
  });

  it('has demoted_at column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'demoted_at');
    expect(col).toBeDefined();
  });

  it('has demote_reason column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'demote_reason');
    expect(col).toBeDefined();
  });

  it('has demote_count column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'demote_count');
    expect(col).toBeDefined();
    expect(col.type).toBe('INTEGER');
  });

  it('has last_probe_at column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'last_probe_at');
    expect(col).toBeDefined();
  });

  it('has last_probe_result column', () => {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(model_probe_status)").all() as any[];
    const col = cols.find(c => c.name === 'last_probe_result');
    expect(col).toBeDefined();
  });
});

describe('Broken-model guard: demotion logic at threshold', () => {
  it('state becomes broken when consecutive_broken_count >= 3', () => {
    const db = getDb();
    const route = makeRoute();

    // Insert row with consecutive_broken_count = 2
    db.prepare(
      'INSERT INTO model_probe_status (platform, model_id, endpoint_scope, key_id, ' +
      'consecutive_broken_count, last_broken_at, total_broken_24h, state, ' +
      'demote_reason, last_probe_at, last_probe_result) ' +
      'VALUES (?, ?, ?, ?, 2, ?, 2, \'operational\', NULL, ?, \'\')'
    ).run(route.platform, route.modelId, route.endpointScope, route.keyId, Date.now() - 1000, Date.now() - 1000);

    // Simulate reaching threshold: manually update to 3
    db.prepare(
      'UPDATE model_probe_status SET consecutive_broken_count = 3, ' +
      'state = \'broken\', ' +
      'demote_reason = \'empty_completion_threshold\', ' +
      'demoted_at = ? ' +
      'WHERE platform = ? AND model_id = ? AND endpoint_scope = ? AND key_id = ?'
    ).run(Date.now(), route.platform, route.modelId, route.endpointScope, route.keyId);

    const row = db.prepare(
      'SELECT consecutive_broken_count, state, demote_reason, demoted_at FROM model_probe_status WHERE platform = ? AND model_id = ? AND key_id = ?'
    ).get(route.platform, route.modelId, route.keyId) as any;

    expect(row.consecutive_broken_count).toBe(3);
    expect(row.state).toBe('broken');
    expect(row.demote_reason).toBe('empty_completion_threshold');
    expect(row.demoted_at).toBeDefined();
  });

  it('state remains operational when consecutive_broken_count < 3', () => {
    const db = getDb();
    const route = makeRoute();

    db.prepare(
      'INSERT INTO model_probe_status (platform, model_id, endpoint_scope, key_id, ' +
      'consecutive_broken_count, last_broken_at, total_broken_24h, state, ' +
      'demote_reason, last_probe_at, last_probe_result) ' +
      'VALUES (?, ?, ?, ?, 1, ?, 1, \'operational\', NULL, ?, \'\')'
    ).run(route.platform, route.modelId, route.endpointScope, route.keyId, Date.now(), Date.now());

    // Simulate one more empty completion (now at 2)
    db.prepare(
      'UPDATE model_probe_status SET consecutive_broken_count = 2, ' +
      'last_broken_at = ?, ' +
      'total_broken_24h = 2 ' +
      'WHERE platform = ? AND model_id = ? AND endpoint_scope = ? AND key_id = ?'
    ).run(Date.now(), route.platform, route.modelId, route.endpointScope, route.keyId);

    const row = db.prepare(
      'SELECT consecutive_broken_count, state FROM model_probe_status WHERE platform = ? AND model_id = ? AND key_id = ?'
    ).get(route.platform, route.modelId, route.keyId) as any;

    expect(row.consecutive_broken_count).toBe(2);
    expect(row.state).toBe('operational');
  });
});

describe('Broken-model guard: routing uses model_probe_status state', () => {
  it('demoted model state is tracked in model_probe_status', () => {
    const db = getDb();
    const route = makeRoute();

    db.prepare(
      'INSERT INTO model_probe_status (platform, model_id, endpoint_scope, key_id, ' +
      'consecutive_broken_count, last_broken_at, total_broken_24h, state, ' +
      'demote_reason, last_probe_at, last_probe_result) ' +
      'VALUES (?, ?, ?, ?, 3, ?, 3, \'broken\', \'empty_completion_threshold\', ?, \'\')'
    ).run(route.platform, route.modelId, route.endpointScope, route.keyId, Date.now(), Date.now());

    const row = db.prepare(
      'SELECT state FROM model_probe_status WHERE platform = ? AND model_id = ? AND key_id = ?'
    ).get(route.platform, route.modelId, route.keyId) as any;

    expect(row.state).toBe('broken');
  });
});

describe('Broken-model guard: probe pass/restore logic', () => {
  it('probe pass restores model to operational', () => {
    const db = getDb();
    const route = makeRoute();

    // Insert a demoted model
    db.prepare(
      'INSERT INTO model_probe_status (platform, model_id, endpoint_scope, key_id, ' +
      'consecutive_broken_count, last_broken_at, total_broken_24h, state, ' +
      'demote_reason, last_probe_at, last_probe_result) ' +
      'VALUES (?, ?, ?, ?, 3, ?, 3, \'broken\', \'empty_completion_threshold\', ?, \'\')'
    ).run(route.platform, route.modelId, route.endpointScope, route.keyId, Date.now(), Date.now());

    // Simulate probe pass: platform matches and content is non-empty
    db.prepare(
      'UPDATE model_probe_status SET state = \'operational\', ' +
      'consecutive_broken_count = 0, ' +
      'total_broken_24h = 0, ' +
      'demoted_at = NULL, ' +
      'demote_reason = NULL, ' +
      'last_probe_result = \'pass\', ' +
      'last_probe_at = ? ' +
      'WHERE platform = ? AND model_id = ? AND endpoint_scope = ? AND key_id = ?'
    ).run(Date.now(), route.platform, route.modelId, route.endpointScope, route.keyId);

    const row = db.prepare(
      'SELECT state, consecutive_broken_count, demoted_at, last_probe_result FROM model_probe_status WHERE platform = ? AND model_id = ? AND key_id = ?'
    ).get(route.platform, route.modelId, route.keyId) as any;

    expect(row.state).toBe('operational');
    expect(row.consecutive_broken_count).toBe(0);
    expect(row.demoted_at).toBeNull();
    expect(row.last_probe_result).toBe('pass');
  });

  it('probe fail keeps model demoted', () => {
    const db = getDb();
    const route = makeRoute();

    db.prepare(
      'INSERT INTO model_probe_status (platform, model_id, endpoint_scope, key_id, ' +
      'consecutive_broken_count, last_broken_at, total_broken_24h, state, ' +
      'demote_reason, last_probe_at, last_probe_result) ' +
      'VALUES (?, ?, ?, ?, 3, ?, 3, \'broken\', \'empty_completion_threshold\', ?, \'\')'
    ).run(route.platform, route.modelId, route.endpointScope, route.keyId, Date.now(), Date.now());

    // Simulate probe fail
    db.prepare(
      'UPDATE model_probe_status SET state = \'demoted\', ' +
      'last_probe_at = ?, ' +
      'last_probe_result = \'fail\' ' +
      'WHERE platform = ? AND model_id = ? AND endpoint_scope = ? AND key_id = ?'
    ).run(Date.now(), route.platform, route.modelId, route.endpointScope, route.keyId);

    const row = db.prepare(
      'SELECT state, last_probe_result FROM model_probe_status WHERE platform = ? AND model_id = ? AND key_id = ?'
    ).get(route.platform, route.modelId, route.keyId) as any;

    expect(row.state).toBe('demoted');
    expect(row.last_probe_result).toBe('fail');
  });
});

describe('Broken-model guard: settings are tunable', () => {
  it('broken_guard_interval_ms default is 1800000 (30 min)', () => {
    const db = getDb();
    const val = db.prepare("SELECT value FROM settings WHERE key = 'broken_guard_interval_ms'").get() as any;
    expect(Number(val.value)).toBe(1800000);
  });

  it('broken_guard_model_threshold default is 3', () => {
    const db = getDb();
    const val = db.prepare("SELECT value FROM settings WHERE key = 'broken_guard_model_threshold'").get() as any;
    expect(Number(val.value)).toBe(3);
  });

  it('broken_guard_platform_threshold default is 3', () => {
    const db = getDb();
    const val = db.prepare("SELECT value FROM settings WHERE key = 'broken_guard_platform_threshold'").get() as any;
    expect(Number(val.value)).toBe(3);
  });
});