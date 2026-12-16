import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { POST_EVIDENCE_VERSION, postEvidenceWireSchema, postEvidenceWireSystem } from '../src/application/opportunity-post-classifier.js';
import type { BackendConfig } from '../src/backend/config.js';
import { entitlement, requireAction, weeklyCycleWindow } from '../src/backend/entitlements.js';
import { createModelQueue } from '../src/backend/model.js';
import { encryptCredential } from '../src/backend/model-credentials.js';
import { createWebBackend } from '../src/backend/web-handler.js';
import { managedOrigin } from '../src/infrastructure/managed/client.js';
import { CREDITS_PER_USD, MICROS_PER_CREDIT, TINY_CAFE_OFFER } from '../src/shared/managed.js';
import { managedPauseMessage } from '../src/shared/model-status.js';

function testConfig(): BackendConfig {
  return {
    databaseUrl: 'postgres://unused:unused@127.0.0.1:5432/unused',
    origin: 'https://demo.supabase.co',
    host: '127.0.0.1',
    port: 9070,
    leaseKey: generateKeyPairSync('ed25519').privateKey,
    identityKey: randomBytes(32).toString('hex'),
    trialGeminiKey: 'mock-trial-key-1234',
    trialDeepseekKey: null,
    admin: null,
    sepay: null,
    trustLocalProxy: false,
    production: true,
  };
}

test('credit constants align 1 USD = 10,000 credits and Tiny Cafe 6-month weekly offer (15,000 credits/week)', () => {
  assert.equal(CREDITS_PER_USD, 10_000);
  assert.equal(MICROS_PER_CREDIT, 100_000);
  assert.equal(TINY_CAFE_OFFER.priceVnd, 1_500_000);
  assert.equal(TINY_CAFE_OFFER.months, 6);
  assert.equal(TINY_CAFE_OFFER.weeklyCredits, 15_000);
});

test('weeklyCycleWindow computes 7-day boundaries and clamps to subscription end', () => {
  const start = new Date('2026-12-01T00:00:00.000Z');
  const end = new Date('2026-12-18T00:00:00.000Z');
  const w0 = weeklyCycleWindow(start, end, new Date('2026-12-07T23:59:59.000Z'));
  assert.equal(w0.weekIndex, 0);
  assert.equal(w0.cycleStart.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(w0.cycleEnd.toISOString(), '2026-12-08T00:00:00.000Z');

  const w1 = weeklyCycleWindow(start, end, new Date('2026-12-08T00:00:00.000Z'));
  assert.equal(w1.weekIndex, 1);
  assert.equal(w1.cycleStart.toISOString(), '2026-12-08T00:00:00.000Z');
  assert.equal(w1.cycleEnd.toISOString(), '2026-12-15T00:00:00.000Z');

  const w2 = weeklyCycleWindow(start, end, new Date('2026-12-15T00:00:00.000Z'));
  assert.equal(w2.weekIndex, 2);
  assert.equal(w2.cycleEnd.toISOString(), end.toISOString());
});

test('weekly non-rollover credits reset after 7 days and lock all modes including OFF at zero', async () => {
  const subStart = new Date('2026-12-01T00:00:00.000Z');
  const subEnd = new Date('2027-06-01T00:00:00.000Z');
  const weeklyAmount = BigInt(TINY_CAFE_OFFER.weeklyCredits) * BigInt(MICROS_PER_CREDIT);
  let now = new Date('2026-12-01T00:00:00.000Z');
  const grants: Array<{ id: string; account_id: string; kind: string; origin: string; starts_at: Date; ends_at: Date; amount: bigint; spent: bigint; held: bigint }> = [];
  const ledger: string[] = [];

  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('SELECT * FROM findlink_control.accounts')) return { rows: [{ id: params[0], suspended: false, email_verified_at: subStart, epoch: 0 }], rowCount: 1 };
      if (sql.includes('SELECT clock_timestamp() AS now')) return { rows: [{ now }], rowCount: 1 };
      if (sql.includes('FROM findlink_control.subscriptions WHERE account_id=$1\n    AND revoked_at IS NULL')) {
        return { rows: [{ id: 'sub-1', starts_at: subStart, ends_at: subEnd, weekly_credits: weeklyAmount.toString(), plan_label: TINY_CAFE_OFFER.planLabel }], rowCount: 1 };
      }
      if (sql.includes('SELECT 1 FROM findlink_control.subscriptions WHERE account_id=$1 LIMIT 1')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql.includes('FROM findlink_control.trial_subjects')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO findlink_control.grants')) {
        const [id, accountId, origin, startsAt, endsAt, amount] = params as [string, string, string, Date, Date, string];
        if (grants.some(g => g.origin === origin)) return { rows: [], rowCount: 0 };
        grants.push({ id, account_id: accountId, kind: 'STARTER', origin, starts_at: startsAt, ends_at: endsAt, amount: BigInt(amount), spent: 0n, held: 0n });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO findlink_control.credit_ledger')) {
        ledger.push(String(params[2]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.grants WHERE account_id=$1')) {
        const checkNow = params[1] as Date;
        const active = grants.filter(g => g.account_id === params[0] && g.starts_at <= checkNow && g.ends_at > checkNow);
        const available = active.reduce((sum, g) => sum + (g.amount - g.spent - g.held), 0n);
        const spent = active.reduce((sum, g) => sum + g.spent, 0n);
        const held = active.reduce((sum, g) => sum + g.held, 0n);
        return { rows: [{ available: available.toString(), spent: spent.toString(), held: held.toString() }], rowCount: 1 };
      }
      throw Error('UNEXPECTED_SQL: ' + sql);
    },
  } as unknown as Parameters<typeof entitlement>[0];

  const actor = { accountId: 'acc-1', deviceTag: 'dev-1' };
  const controls = { trial_enabled: false, pause_trial: true, pause_ai: false };

  // Week 0 begins with full 10,000 credits (1_000_000_000 nanodollars)
  const w0 = await entitlement(db, 'acc-1', controls);
  assert.equal(w0.status.available, weeklyAmount.toString());
  assert.equal(w0.status.weeklyCredits, weeklyAmount.toString());
  assert.equal(w0.status.resetsAt, '2026-12-08T00:00:00.000Z');
  assert.equal(w0.status.reason, null);
  assert.deepEqual(ledger, ['weekly:sub-1:0']);

  // Leave x/4 remaining in week 0: COLLECT (OFF mode) is allowed while > 0
  grants[0]!.spent = (weeklyAmount * 3n) / 4n;
  const offOk = await requireAction(db, actor, controls, 'COLLECT');
  assert.equal(offOk.status.available, (weeklyAmount / 4n).toString());

  // Spend all remaining credits -> 0 remaining -> ALL modes including OFF are blocked!
  grants[0]!.spent = weeklyAmount;
  for (const scope of ['PLAN', 'COLLECT', 'COLLECT_AI', 'ASSESS'] as const) {
    await assert.rejects(() => requireAction(db, actor, controls, scope), { status: 403, code: 'WEEKLY_CREDITS_EXHAUSTED' });
  }

  // While a hold is in progress (available = 0, held > 0), ownHold can settle, new runs are blocked
  grants[0]!.spent = weeklyAmount - 100n;
  grants[0]!.held = 100n;
  await assert.rejects(() => requireAction(db, actor, controls, 'COLLECT'), { status: 403, code: 'WEEKLY_CREDITS_HELD' });
  const settleOk = await requireAction(db, actor, controls, 'COLLECT_AI', { ownHold: true });
  assert.equal(settleOk.status.reason, 'WEEKLY_CREDITS_HELD');

  // Simulate returning x/4 before week ends, then advancing into week 1: no rollover -> exactly x credits!
  grants[0]!.spent = (weeklyAmount * 3n) / 4n;
  grants[0]!.held = 0n;
  now = new Date('2026-12-08T00:00:01.000Z');
  const w1 = await entitlement(db, 'acc-1', controls);
  assert.equal(w1.status.available, weeklyAmount.toString());
  assert.equal(w1.status.resetsAt, '2026-12-15T00:00:00.000Z');
  assert.equal(w1.status.reason, null);
  assert.deepEqual(ledger, ['weekly:sub-1:0', 'weekly:sub-1:1']);
});

test('weekly exhausted messages show exact plain Vietnamese text for Tiny Cafe users', () => {
  assert.equal(managedPauseMessage('WEEKLY_CREDITS_EXHAUSTED'), 'Hết credits! Bạn đã dùng hết credits trong tuần này');
  assert.match(managedPauseMessage('WEEKLY_CREDITS_HELD')!, /tính nốt số credits/);
});

test('managedOrigin accepts Supabase Edge Function path URLs and rejects invalid URLs', () => {
  assert.equal(managedOrigin('https://demo.supabase.co/functions/v1/findlink-api/'), 'https://demo.supabase.co/functions/v1/findlink-api');
  assert.equal(managedOrigin('http://127.0.0.1:9070/', true), 'http://127.0.0.1:9070');
  assert.throws(() => managedOrigin('http://demo.supabase.co/functions/v1/findlink-api', false), /MANAGED_ORIGIN_INVALID/);
  assert.throws(() => managedOrigin('https://demo.supabase.co/functions/../admin'), /MANAGED_ORIGIN_INVALID/);
  assert.throws(() => managedOrigin('https://demo.supabase.co/functions/v1/findlink-api?foo=1'), /MANAGED_ORIGIN_INVALID/);
});

test('createWebBackend strips Edge Function base path for health and config endpoints', async () => {
  const pool = {
    async query(sql: string) {
      if (sql.includes('findlink_control.migrations')) return { rows: [{ version: 5 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;
  const web = createWebBackend(pool, testConfig(), { functionSlug: 'findlink-api' });

  const cfgRes = await web.handle(new Request('https://demo.supabase.co/functions/v1/findlink-api/v1/config'));
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json() as { protocol: number; leasePublicKey: string };
  assert.equal(cfg.protocol, 1);
  assert.ok(cfg.leasePublicKey.length > 20);

  const healthRes = await web.handle(new Request('https://demo.supabase.co/findlink-api/healthz'));
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true });
});

test('createModelQueue with inlineExecution settles DONE synchronously inside enqueue', async () => {
  const opId = 'a'.repeat(64);
  const leaseId = '11111111-1111-4111-8111-111111111111';
  const accountId = '22222222-2222-4222-8222-222222222222';
  const deviceId = '33333333-3333-4333-8333-333333333333';
  const now = new Date('2026-12-05T10:00:00.000Z');
  const expiresAt = new Date('2026-12-05T10:02:00.000Z');
  const price = { input_per_million: 0.25, output_per_million: 1.5, cached_input_per_million: 0.025, observed_at: '2026-10-30', source: 'fixture' };
  const grant = { id: 'grant-1', amount: '1000000000', spent: '0', held: '0', ends_at: new Date('2026-12-12T00:00:00.000Z') };
  let operation: Record<string, any> | null = null;

  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT * FROM findlink_control.accounts')) return { rows: [{ id: accountId, suspended: false, email_verified_at: now, epoch: 0 }], rowCount: 1 };
      if (sql.includes('SELECT clock_timestamp() AS now')) return { rows: [{ now }], rowCount: 1 };
      if (sql.includes('FROM findlink_control.leases l')) {
        return {
          rows: [{ id: leaseId, account_id: accountId, run_id: 'run-1', device_id: deviceId, scope: 'COLLECT_AI', epoch: 0, ended_at: null, expires_at: expiresAt, route_id: 1, budget: '1000000000', model: 'gemini-3.1-flash-lite', price }],
          rowCount: 1,
        };
      }
      if ((sql.includes('FROM findlink_control.ai_operations WHERE account_id=$1 AND id=$2') || sql.includes('FROM findlink_control.ai_operations o JOIN findlink_control.leases l')) && !sql.trimStart().startsWith('UPDATE')) {
        return {
          rows: operation ? [{ ...operation, scope: 'COLLECT_AI', epoch: 0, ended_at: null, expires_at: expiresAt, key_hash: 'dev-tag', revoked_at: null, session_active: true, model: 'gemini-3.1-flash-lite', price, budget: '1000000000' }] : [],
          rowCount: operation ? 1 : 0,
        };
      }
      if (sql.includes("state='UNKNOWN' LIMIT 1")) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM findlink_control.policy p')) {
        return {
          rows: [{ id: true, trial_enabled: true, pause_grants: false, pause_trial: false, pause_ai: false, trial_daily_cost: '5000000000', trial_total_cost: '50000000000', paid_daily_cost: '5000000000', paid_total_cost: '50000000000', route_model: 'gemini-3.1-flash-lite', trial_route_model: 'gemini-3.1-flash-lite' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM findlink_control.subscriptions WHERE account_id=$1\n    AND revoked_at IS NULL')) {
        return { rows: [{ id: 'sub-1', starts_at: now, ends_at: new Date('2027-06-05T00:00:00.000Z'), weekly_credits: null, plan_label: null }], rowCount: 1 };
      }
      if (sql.includes('SELECT 1 FROM findlink_control.subscriptions')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql.includes('FROM findlink_control.trial_subjects')) return { rows: [], rowCount: 0 };
      if (sql.includes('coalesce(sum(amount-spent-held),0)::text AS available')) {
        const avail = BigInt(grant.amount) - BigInt(grant.spent) - BigInt(grant.held);
        return { rows: [{ available: avail.toString(), spent: grant.spent, held: grant.held }], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.ai_operations WHERE (funding=$1')) {
        return { rows: [{ total: '0', daily: '0', run: '0' }], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.grants WHERE account_id=$1 AND starts_at<=$2')) {
        return { rows: [grant], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO findlink_control.ai_operations')) {
        assert.equal(params[10], 'DISPATCHING');
        operation = {
          account_id: params[0], id: params[1], run_id: params[2], lease_id: params[3], route_id: params[4],
          purpose: params[5], request_hash: params[6], wire: JSON.parse(String(params[7])), bound: params[8], funding: params[9],
          state: String(params[10]), budget_day: params[11], cost: null, charge: null, result: null, error: null, started_at: now,
        };
        return { rows: [operation], rowCount: 1 };
      }
      if (sql.includes('UPDATE findlink_control.grants SET held=held+$2')) {
        grant.held = (BigInt(grant.held) + BigInt(String(params[1]))).toString();
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO findlink_control.ai_allocations') || sql.includes('INSERT INTO findlink_control.credit_ledger')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE findlink_control.ai_operations SET state='DISPATCHING'")) {
        operation = { ...operation!, state: 'DISPATCHING', started_at: now };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.ai_allocations a')) {
        return { rows: [{ grant_id: grant.id, amount: operation!.bound }], rowCount: 1 };
      }
      if (sql.includes('UPDATE findlink_control.grants SET held=held-$2,spent=spent+$3')) {
        grant.held = (BigInt(grant.held) - BigInt(String(params[1]))).toString();
        grant.spent = (BigInt(grant.spent) + BigInt(String(params[2]))).toString();
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE findlink_control.ai_operations SET state=$3')) {
        operation = { ...operation!, state: params[2], cost: params[3], charge: params[4], result: params[5] ? JSON.parse(String(params[5])) : null, error: params[6] };
        return { rows: [], rowCount: 1 };
      }
      throw Error('UNEXPECTED_MODEL_SQL: ' + sql);
    },
    release() {},
  };

  const pool = { async connect() { return db; }, async query(sql: string, params: unknown[]) { return db.query(sql, params); } } as unknown as Pool;
  const mockTransport: typeof fetch = async () => Response.json({
    modelVersion: 'gemini-3.1-flash-lite',
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify([{ i: 0, e0: 0, ev: [] }]) }] } }],
    usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 0, candidatesTokenCount: 100, thoughtsTokenCount: 0, totalTokenCount: 1100 },
  });

  const config = testConfig();
  const queue = createModelQueue(pool, { ...config, trialGeminiKey: 'unused-trial-key' }, mockTransport, { inlineExecution: true });
  // TRIAL funding bypasses DB encrypted key lookup cleanly when testing inlineExecution transport
  const originalQuery = db.query.bind(db);
  db.query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM findlink_control.subscriptions WHERE account_id=$1\n    AND revoked_at IS NULL')) return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT 1 FROM findlink_control.subscriptions')) return { rows: [], rowCount: 0 };
    if (sql.includes('FROM findlink_control.trial_subjects')) return { rows: [{ id: 't1', device_tag: 'dev-tag', expires_at: expiresAt, revoked: false, raw_count: 0 }], rowCount: 1 };
    return originalQuery(sql, params);
  };

  const result = await queue.enqueue({ accountId, username: 'tinycafe', deviceId, deviceTag: 'dev-tag', sessionId: 'sess-1' }, {
    id: opId, leaseId,
    request: {
      purpose: POST_EVIDENCE_VERSION,
      system: postEvidenceWireSystem(false, false),
      input: {
        goal: { topic: 'cà phê' },
        as_of: '2026-12-05T00:00:00.000Z',
        posts: [{ i: 0, evidence_scope: 'POST_ONLY_V1', published_at: null, spans: [{ e: 0, text: 'Xin gợi ý quán cà phê yên tĩnh.' }] }],
      },
      schema: postEvidenceWireSchema([1]),
      max_output_tokens: 608,
    },
  });

  assert.equal(result.state, 'DONE');
  assert.ok(result.result);
  assert.equal(result.cost, '400000');
  assert.equal(grant.held, '0');
  assert.equal(grant.spent, '400000');
});

test('createModelQueue throws WEEKLY_CREDITS_EXHAUSTED (402) when weekly remaining credits are below operation bound', async () => {
  const opId = 'b'.repeat(64);
  const leaseId = '11111111-1111-4111-8111-111111111111';
  const accountId = '22222222-2222-4222-8222-222222222222';
  const deviceId = '33333333-3333-4333-8333-333333333333';
  const now = new Date('2026-12-05T10:00:00.000Z');
  const expiresAt = new Date('2026-12-05T10:02:00.000Z');
  const price = { input_per_million: 0.25, output_per_million: 1.5, cached_input_per_million: 0.025, observed_at: '2026-10-30', source: 'fixture' };
  const tinyGrant = { id: 'grant-1', amount: '1500000000', spent: '1499999900', held: '0', ends_at: new Date('2026-12-12T00:00:00.000Z') };

  const config = testConfig();
  const encryptedKey = encryptCredential(config, accountId, 'gemini', 'mock-paid-key-1234');
  const db = {
    async query(sql: string) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT * FROM findlink_control.accounts')) return { rows: [{ id: accountId, suspended: false, email_verified_at: now, epoch: 0 }], rowCount: 1 };
      if (sql.includes('SELECT clock_timestamp() AS now')) return { rows: [{ now }], rowCount: 1 };
      if (sql.includes('FROM findlink_control.leases l')) {
        return {
          rows: [{ id: leaseId, account_id: accountId, run_id: 'run-1', device_id: deviceId, scope: 'COLLECT_AI', epoch: 0, ended_at: null, expires_at: expiresAt, route_id: 1, budget: '10000000000', model: 'gemini-3.1-flash-lite', price }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM findlink_control.ai_operations WHERE account_id=$1 AND id=$2')) return { rows: [], rowCount: 0 };
      if (sql.includes("state='UNKNOWN' LIMIT 1")) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM findlink_control.policy p')) {
        return {
          rows: [{ id: true, trial_enabled: false, pause_grants: false, pause_trial: true, pause_ai: false, trial_daily_cost: '5000000000', trial_total_cost: '50000000000', paid_daily_cost: '50000000000', paid_total_cost: '500000000000', route_model: 'gemini-3.1-flash-lite', trial_route_model: 'gemini-3.1-flash-lite' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM findlink_control.subscriptions WHERE account_id=$1\n    AND revoked_at IS NULL')) {
        return { rows: [{ id: 'sub-1', starts_at: now, ends_at: new Date('2027-06-05T00:00:00.000Z'), weekly_credits: '1500000000', plan_label: TINY_CAFE_OFFER.planLabel }], rowCount: 1 };
      }
      if (sql.includes('SELECT 1 FROM findlink_control.subscriptions')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql.includes('INSERT INTO findlink_control.grants')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM findlink_control.trial_subjects')) return { rows: [], rowCount: 0 };
      if (sql.includes('coalesce(sum(amount-spent-held),0)::text AS available')) {
        return { rows: [{ available: '100', spent: tinyGrant.spent, held: '0' }], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.ai_operations WHERE (funding=$1')) {
        return { rows: [{ total: '0', daily: '0', run: '0' }], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.grants WHERE account_id=$1 AND starts_at<=$2')) {
        return { rows: [tinyGrant], rowCount: 1 };
      }
      if (sql.includes('FROM findlink_control.model_credentials')) {
        return { rows: [{ encrypted_key: encryptedKey }], rowCount: 1 };
      }
      throw Error('UNEXPECTED_MODEL_SQL: ' + sql);
    },
    release() {},
  };

  const pool = { async connect() { return db; }, async query(sql: string) { return db.query(sql); } } as unknown as Pool;
  const queue = createModelQueue(pool, config, fetch, { inlineExecution: true });
  await assert.rejects(
    () => queue.enqueue({ accountId, username: 'tinycafe', deviceId, deviceTag: 'dev-tag', sessionId: 'sess-1' }, {
      id: opId, leaseId,
      request: {
        purpose: POST_EVIDENCE_VERSION,
        system: postEvidenceWireSystem(false, false),
        input: {
          goal: { topic: 'cà phê' },
          as_of: '2026-12-05T00:00:00.000Z',
          posts: [{ i: 0, evidence_scope: 'POST_ONLY_V1', published_at: null, spans: [{ e: 0, text: 'Xin gợi ý quán cà phê yên tĩnh.' }] }],
        },
        schema: postEvidenceWireSchema([1]),
        max_output_tokens: 608,
      },
    }),
    { status: 402, code: 'WEEKLY_CREDITS_EXHAUSTED' },
  );
});
