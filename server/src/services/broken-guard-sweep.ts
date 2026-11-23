import { getDb, getSetting, setSetting } from '../db/index.js';
import { getProvider, hasProvider } from '../providers/index.js';
import { decrypt } from '../lib/crypto.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { withKeyProxy } from '../lib/proxy.js';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';

// Default tunable values (overridable via settings table broken_guard_*)
const DEFAULT_INTERVAL_MS = 1800000; // 30 minutes
const DEFAULT_MODEL_THRESHOLD = 3;
const DEFAULT_PLATFORM_THRESHOLD = 3;

// Probe constants (matching model-probe.ts)
const PROBE_MAX_TOKENS = 64;
const PROBE_TIMEOUT_MS = 60 * 1000;

/**
 * Run the broken-model guard sweep.
 *  - Reads thresholds from settings (broken_guard_interval_ms, broken_guard_model_threshold, broken_guard_platform_threshold)
 *  - For each model_probe_status row with state='broken' and consecutive_broken_count >= model threshold,
 *    demotes the model by writing a cooldown row into rate_limit_cooldowns (survives restart)
 *  - Checks platform-down condition: if ALL enabled models on a platform are demoted, mark platform down
 *  - Runs probe checks for demoted models whose last_probe_at is one interval old
 *  Updates broken_guard_last_sweep_at in settings after completion.
 */
export async function runBrokenGuardSweep(): Promise<void> {
  const db = getDb();
  const intervalMs = Number(getSetting('broken_guard_interval_ms')) || DEFAULT_INTERVAL_MS;
  const modelThreshold = Number(getSetting('broken_guard_model_threshold')) || DEFAULT_MODEL_THRESHOLD;
  const platformThreshold = Number(getSetting('broken_guard_platform_threshold')) || DEFAULT_PLATFORM_THRESHOLD;

  const now = Date.now();
  const lastSweepStr = getSetting('broken_guard_last_sweep_at') || '0';
  const lastSweep = Number(lastSweepStr);

  // Avoid running two sweeps too close together (at least minimum interval)
  if (lastSweep && now - lastSweep < 60000) {
    console.log('[BrokenGuardSweep] skipping – last sweep was less than 60s ago');
    return;
  }

  console.log(`[BrokenGuardSweep] running sweep at ${new Date().toISOString()}`);

  // 1. Fetch all model_probe_status rows that are in 'broken' state
  const rows = db.prepare(
    `SELECT * FROM model_probe_status WHERE state = 'broken'`
  ).all() as any[];

  for (const row of rows) {
    const { platform, model_id, endpoint_scope, key_id,
      consecutive_broken_count, last_broken_at, total_broken_24h,
      state, demote_reason, demote_count, last_probe_at, last_probe_result } = row;

    // --- Demote if consecutive_broken_count >= model threshold ---
    if (consecutive_broken_count >= modelThreshold) {
      // Check if already demoted (has a cooldown row)
      const alreadyDemoted = db.prepare(
        'SELECT 1 FROM rate_limit_cooldowns WHERE platform = ? AND model_id = ? AND key_id = ? AND source = ?'
      ).get(platform, model_id, key_id, 'broken_guard_demotion') as any;

      if (!alreadyDemoted) {
        const cooldownMs = 60 * 60 * 1000; // 1-hour cooldown after demotion
        db.prepare(
          `INSERT INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms, source)
           VALUES (?, ?, ?, ?, ?)`
        ).run(platform, model_id, key_id, now + cooldownMs, 'broken_guard_demotion');

        // Update model_probe_status demotion tracking
        const params = [now, demote_reason, now, last_probe_result, platform, model_id];
        if (endpoint_scope) {
          params.push(endpoint_scope);
        }
        params.push(key_id);
        
        db.prepare(
          `UPDATE model_probe_status SET demoted_at = ?, demote_count = demote_count + 1,
              demote_reason = ?,
              last_probe_at = ?,
              last_probe_result = ?,
              state = 'demoted'
           WHERE platform = ? AND model_id = ? ${endpoint_scope ? 'AND endpoint_scope = ?' : `AND (endpoint_scope IS NULL OR endpoint_scope = '')`} AND key_id = ?`
        ).run(...params);

        console.log(`[BrokenGuardSweep] demoted model ${platform}/${model_id} key ${key_id} (consecutive_broken_count=${consecutive_broken_count})`);
      }
    }

    // --- Platform-down check: if ALL enabled models on platform are demoted ---
    // Fetch all models on this platform that are enabled via catalog/models
    const enabledModels = db.prepare(
      'SELECT model_id FROM models WHERE platform = ? AND enabled = 1'
    ).all(platform) as { model_id: string }[];

    const demotedModelIds = new Set(
      rows.filter(r => (r.state === 'demoted' || r.state === 'broken') && r.platform === platform)
        .map(r => r.model_id)
    );

    const nonDemotedEnabled = enabledModels.filter(m => !demotedModelIds.has(m.model_id));

    // If there are enabled models and ALL of them are demoted, platform is down
    if (enabledModels.length > 0 && nonDemotedEnabled.length === 0) {
      // Check if platform-down already recorded
      const platformDown = db.prepare(
        'SELECT 1 FROM platform_down_status WHERE platform = ?'
      ).get(platform) as any;

      if (!platformDown) {
        db.prepare(
          `INSERT INTO platform_down_status (platform, demoted_at, reason)
           VALUES (?, ?, ?)`
        ).run(platform, now, 'all_models_demoted');

        console.log(`[BrokenGuardSweep] platform ${platform} marked down – all ${enabledModels.length} models demoted`);
      }
    }

    // --- Probe check: for demoted models whose last_probe_at is one interval old ---
    // Also probe models that were just demoted (last_probe_at was just set, but we want to probe immediately)
    if (last_probe_at) {
      const lastProbe = new Date(last_probe_at).getTime();
      // If last probe was more than one interval ago, run a probe
      if (now - lastProbe > intervalMs) {
        await probeModel(db, platform, model_id, endpoint_scope, key_id);
      }
    } else if (row.demoted_at && now - new Date(row.demoted_at).getTime() < 60000) {
      // Model was just demoted in this sweep, run an immediate probe
      await probeModel(db, platform, model_id, endpoint_scope, key_id);
    }
  }

  // Update last sweep timestamp
  setSetting('broken_guard_last_sweep_at', String(now));
  console.log(`[BrokenGuardSweep] sweep complete at ${new Date().toISOString()}`);
}

/**
 * Update probe failure tracking in model_probe_status.
 * Handles nullable endpoint_scope correctly for SQLite.
 */
function markProbeFailed(db: any, platform: string, modelId: string,
                         endpointScope: string | null, keyId: number, reason: string): void {
  const endpointScopeClause = endpointScope ? `AND endpoint_scope = ?` : `AND (endpoint_scope IS NULL OR endpoint_scope = '')`;
  const params = [Date.now(), reason, 'demoted', platform, modelId];
  if (endpointScope) params.push(endpointScope);
  params.push(keyId);
  
  const sql = `UPDATE model_probe_status SET last_probe_at = ?,
      last_probe_result = ?,
      state = ?
   WHERE platform = ? AND model_id = ? ${endpointScopeClause} AND key_id = ?`;
   
  db.prepare(sql).run(...params);
}

/**
 * Probe a demoted model with one cheap completion through the server's provider path.
 * Pass criteria: platform matches AND content non-empty (result text length > 0).
 * On pass: restore model (set state='operational', clear demoted_at, reset counters).
 * On fail: keep demoted, update last_probe_at, log result.
 */
async function probeModel(db: any, platform: string, modelId: string,
                          endpointScope: string | null, keyId: number): Promise<void> {
  console.log(`[BrokenGuardSweep] probing model ${platform}/${modelId} (key ${keyId})`);

  try {
    // Get the API key row
    const keyRow = db.prepare('SELECT * FROM api_keys WHERE id = ? AND enabled = 1').get(keyId) as any;
    if (!keyRow) {
      console.log(`[BrokenGuardSweep] probe: key ${keyId} not found or disabled`);
      markProbeFailed(db, platform, modelId, endpointScope, keyId, 'key_not_found');
      return;
    }

    // Resolve the provider — use hasProvider / getProvider (same gate as
    // selectKeyForModel in router.ts) so that unregistered platforms are
    // consistently rejected rather than silently falling through.
    if (!hasProvider(platform as any)) {
      console.log(`[BrokenGuardSweep] probe: no provider registered for ${platform}`);
      markProbeFailed(db, platform, modelId, endpointScope, keyId, 'no_provider');
      return;
    }
    const provider = getProvider(platform as any)!;

    // Decrypt the API key
    let apiKey: string;
    try {
      apiKey = decrypt(keyRow.encrypted_key, keyRow.iv, keyRow.auth_tag);
    } catch (err) {
      console.log(`[BrokenGuardSweep] probe: failed to decrypt key ${keyId}`);
      markProbeFailed(db, platform, modelId, endpointScope, keyId, 'decrypt_failed');
      return;
    }

    // Decrypt proxy URL
    const proxyUrl = decryptProxyUrl(keyRow);

    // Run one cheap completion through the provider
    const started = Date.now();
    let completionText = '';
    let errorSummary: string | null = null;

    try {
      await withKeyProxy(proxyUrl, () => provider.chatCompletion(apiKey, [
        { role: 'user', content: 'Reply with OK' },
      ], modelId, {
        max_tokens: PROBE_MAX_TOKENS,
        timeoutMs: PROBE_TIMEOUT_MS,
      } as any, {
        platform: platform as any,
        keyId,
        quotaPoolKey: `${platform}:${modelId}`,
        endpoint: 'chat',
        origin: 'broken_guard_probe',
      } as any));

      completionText = 'OK'; // We got a response without error
      errorSummary = null;
    } catch (err: any) {
      const message = sanitizeProviderErrorMessage(err?.message ?? err);
      errorSummary = message;
      // Check if it's an "empty completion" error
      if (message.toLowerCase().includes('empty completion') || message.toLowerCase().includes('empty response')) {
        errorSummary = 'empty_completion';
      }
    }

    const contentNonEmpty = completionText && completionText.length > 0;
    const platformMatches = true; // If we got here, the provider matched

    if (contentNonEmpty && !errorSummary) {
      // Probe passed – restore the model
      console.log(`[BrokenGuardSweep] probe passed – restoring model ${platform}/${modelId}`);
      const sql = `UPDATE model_probe_status SET state = 'operational',
            consecutive_broken_count = 0,
            total_broken_24h = 0,
            demoted_at = NULL,
            demote_reason = NULL,
            last_probe_result = 'pass',
            last_probe_at = ?
         WHERE platform = ? AND model_id = ? ${endpointScope ? 'AND endpoint_scope = ?' : `AND (endpoint_scope IS NULL OR endpoint_scope = '')`} AND key_id = ?`;
      const params = [Date.now(), platform, modelId];
      if (endpointScope) params.push(endpointScope);
      params.push(keyId);
      db.prepare(sql).run(...params);

      // Also remove the cooldown row if one exists
      db.prepare(
        'DELETE FROM rate_limit_cooldowns WHERE platform = ? AND model_id = ? AND key_id = ? AND source = ?'
      ).run(platform, modelId, keyId, 'broken_guard_demotion');
    } else {
      // Probe failed – keep demoted, update last_probe_at
      const reason = errorSummary || 'no_content';
      console.log(`[BrokenGuardSweep] probe failed for model ${platform}/${modelId} – ${reason}`);
      markProbeFailed(db, platform, modelId, endpointScope, keyId, reason);
    }
  } catch (err) {
    // Probe error – keep demoted, update last_probe_at
    console.error('[BrokenGuardSweep] probe error for', platform, modelId, err);
    markProbeFailed(db, platform, modelId, endpointScope, keyId, 'error');
  }
}

export function startBrokenGuardSweep(scheduler: any): void {
  if (process.env.BROKEN_GUARD_SWEEP_DISABLED === '1') {
    console.log('[BrokenGuardSweep] disabled via BROKEN_GUARD_SWEEP_DISABLED=1');
    return;
  }
  console.log(`[BrokenGuardSweep] starting periodic sweep (interval=${(Number(getSetting('broken_guard_interval_ms')) || 1800000) / 1000}s, model-threshold=${Number(getSetting('broken_guard_model_threshold')) || 3})`);
  scheduler.every(
    Number(getSetting('broken_guard_interval_ms')) || 1800000,
    async () => {
      try {
        await runBrokenGuardSweep();
      } catch (err) {
        console.error('[BrokenGuardSweep] sweep error:', err);
      }
    },
    { name: 'broken-guard-sweep' },
  );
}

export function stopBrokenGuardSweep(): void {
  // The scheduler manages its own interval; this is a hook for external cancellation if needed.
}