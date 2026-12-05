import { createHash, generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdmin } from '../dist/backend/admin.js';
import { database, migrate, transaction } from '../dist/backend/database.js';
import { createEntitlements } from '../dist/backend/entitlements.js';
import { resolveGeminiApiKey } from '../dist/infrastructure/llm/gemini-gateway.js';
import { MICROS_PER_CREDIT_BIGINT, TINY_CAFE_OFFER } from '../dist/shared/managed.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const arg = (name, fallback) => process.argv.find(entry => entry.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

const envFile = arg('env', join(root, '.env'));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw Error('DATABASE_URL_REQUIRED');

const identityKey = (arg('identity-secret', process.env.FINDLINK_IDENTITY_SECRET?.trim()) ?? '').trim();
if (!/^[a-f0-9]{64,128}$/i.test(identityKey)) {
  throw Error('FINDLINK_IDENTITY_SECRET_REQUIRED (expected 64-128 hex chars matching Supabase Edge Function secret)');
}

const geminiKey = (process.env.FINDLINK_OPERATOR_GEMINI_API_KEY?.trim() || resolveGeminiApiKey()) ?? '';
if (!geminiKey || !/^[a-zA-Z0-9._~+/=-]{12,4096}$/.test(geminiKey)) {
  throw Error('GEMINI_API_KEY_REQUIRED');
}

const username = arg('username', 'tinycafe').trim().normalize('NFC').toLowerCase();
const password = arg('password', '12345678');
const months = Number(arg('months', String(TINY_CAFE_OFFER.months)));
const weeklyCreditsCount = Number(arg('weekly-credits', String(TINY_CAFE_OFFER.weeklyCredits)));
const priceVnd = Number(arg('price-vnd', String(TINY_CAFE_OFFER.priceVnd)));
const planLabel = arg('plan-label', TINY_CAFE_OFFER.planLabel).trim();
const resetWindow = process.argv.includes('--reset-window');

if (!username) throw Error('USERNAME_INVALID');
if (!password || password.length < 6) throw Error('PASSWORD_INVALID');
if (!Number.isSafeInteger(months) || months < 1 || months > 36) throw Error('MONTHS_INVALID');
if (!Number.isSafeInteger(weeklyCreditsCount) || weeklyCreditsCount < 1) throw Error('WEEKLY_CREDITS_INVALID');
if (!Number.isSafeInteger(priceVnd) || priceVnd < 1) throw Error('PRICE_VND_INVALID');

const weeklyMicros = BigInt(weeklyCreditsCount) * MICROS_PER_CREDIT_BIGINT;
const totalGrantEstimate = weeklyMicros * BigInt(Math.ceil((months * 31) / 7));

function hashPassword(secret) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(secret, salt, 64).toString('hex');
}

function deterministicUuid(seed) {
  const digest = createHash('sha256').update(seed).digest();
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const h = digest.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const accountId = deterministicUuid('findlink:account:' + username);
const orderId = deterministicUuid('findlink:order:' + username);
const requestId = deterministicUuid('findlink:request:' + username);
const subscriptionId = deterministicUuid('findlink:subscription:' + username);
const orderCode = 'FLTINYCAFE01';
const emailAddress = `${username}@findlink.local`;

const config = {
  production: false,
  databaseUrl,
  origin: process.env.FINDLINK_PUBLIC_URL?.trim() || 'http://127.0.0.1:9070',
  host: '127.0.0.1',
  port: 9070,
  leaseKey: generateKeyPairSync('ed25519').privateKey,
  identityKey,
  trialGeminiKey: null,
  trialDeepseekKey: null,
  admin: null,
  sepay: null,
  trustLocalProxy: false,
};

const pool = database(databaseUrl, 4);
try {
  await migrate(pool);

  await transaction(pool, async db => {
    const digest = hashPassword(password);
    const existingUser = (await db.query('SELECT id FROM csd_backup.users WHERE username=$1', [username])).rows[0];
    const targetAccountId = existingUser ? existingUser.id : accountId;

    if (existingUser) {
      await db.query('UPDATE csd_backup.users SET password_hash=$2 WHERE id=$1', [targetAccountId, digest]);
    } else {
      await db.query('INSERT INTO csd_backup.users(id,username,password_hash) VALUES($1,$2,$3)', [targetAccountId, username, digest]);
    }

    await db.query(
      `INSERT INTO findlink_control.accounts(id,email,email_verified_at,suspended)
       VALUES($1,$2,now(),false)
       ON CONFLICT(id) DO UPDATE SET email=excluded.email,email_verified_at=coalesce(findlink_control.accounts.email_verified_at,now()),suspended=false`,
      [targetAccountId, emailAddress],
    );

    const { rows: [clock] } = await db.query('SELECT clock_timestamp() AS now');
    const startsAt = clock.now;
    const endsAt = new Date(startsAt);
    endsAt.setUTCMonth(endsAt.getUTCMonth() + months);

    const actualOrderId = existingUser ? deterministicUuid('findlink:order:' + targetAccountId) : orderId;
    const actualReqId = existingUser ? deterministicUuid('findlink:request:' + targetAccountId) : requestId;
    const actualSubId = existingUser ? deterministicUuid('findlink:subscription:' + targetAccountId) : subscriptionId;

    await db.query(
      `INSERT INTO findlink_control.orders(id,account_id,code,kind,plan_version,amount_vnd,credits,expires_at,paid_at,request_id)
       VALUES($1,$2,$3,'STARTER',1,$4,$5,$6,$7,$8)
       ON CONFLICT(account_id,request_id) DO UPDATE SET amount_vnd=excluded.amount_vnd,credits=excluded.credits,paid_at=coalesce(findlink_control.orders.paid_at,excluded.paid_at)`,
      [actualOrderId, targetAccountId, orderCode, priceVnd, totalGrantEstimate.toString(), endsAt, startsAt, actualReqId],
    );

    if (resetWindow) {
      await db.query(`DELETE FROM findlink_control.subscriptions WHERE account_id=$1`, [targetAccountId]);
    }

    await db.query(
      `INSERT INTO findlink_control.subscriptions(id,account_id,order_id,starts_at,ends_at,revoked_at,weekly_credits,plan_label)
       VALUES($1,$2,$3,$4,$5,NULL,$6,$7)
       ON CONFLICT(order_id) DO UPDATE SET
         ends_at=excluded.ends_at,
         revoked_at=NULL,
         weekly_credits=excluded.weekly_credits,
         plan_label=excluded.plan_label`,
      [actualSubId, targetAccountId, actualOrderId, startsAt, endsAt, weeklyMicros.toString(), planLabel],
    );

    await db.query(
      `UPDATE findlink_control.policy SET
         pause_ai=false,
         paid_daily_cost=greatest(paid_daily_cost,$1),
         paid_total_cost=greatest(paid_total_cost,$2)
       WHERE id=true`,
      ['2000000000', '30000000000'],
    );

    await db.query(
      `INSERT INTO findlink_control.audit(actor,action,target,details) VALUES('operator','TINY_CAFE_PROVISIONED',$1,$2)`,
      [targetAccountId, JSON.stringify({ username, months, weeklyCreditsCount, priceVnd, planLabel })],
    );
  });

  const resolvedId = (await pool.query('SELECT id FROM csd_backup.users WHERE username=$1', [username])).rows[0].id;
  const admin = createAdmin(pool, config);
  await admin.modelCredentialAction(resolvedId, {
    provider: 'gemini',
    action: 'set',
    key: geminiKey,
    reason: 'Tiny Cafe 1st order operator root Gemini key',
  });

  const entitlements = createEntitlements(pool, config);
  const status = await entitlements.status({
    accountId: resolvedId,
    username,
    deviceId: resolvedId,
    deviceTag: resolvedId,
    sessionId: resolvedId,
  });

  console.log(JSON.stringify({
    provisioned: true,
    username,
    accountId: resolvedId,
    planLabel: status.planLabel ?? planLabel,
    state: status.state,
    reason: status.reason,
    aiReason: status.aiReason ?? null,
    weeklyCredits: status.weeklyCredits ?? null,
    available: status.available,
    resetsAt: status.resetsAt ?? null,
    until: status.until,
    geminiKeyConfigured: true,
  }, null, 2));
} finally {
  await pool.end();
}
