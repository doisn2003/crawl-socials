import { isIP } from 'node:net';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { starterReleaseAsset } from '../infrastructure/managed/starter-release.js';
import { createAdmin } from './admin.js';
import { createAuth } from './auth.js';
import { backupPath, createBackup, MAX_BACKUP_FILE } from './backup.js';
import { createBilling } from './billing.js';
import { loopback, publicLeaseKey, type BackendConfig } from './config.js';
import { ApiError, bad, hex, integer, micros, rateLimit, record, string, tag, uuid } from './core.js';
import { CONTROL_SCHEMA_VERSION } from './database.js';
import { createEntitlements } from './entitlements.js';
import { createModelQueue } from './model.js';

const jsonMax = 192 * 1024;
const windowsDownloads = '/downloads/windows';
const routes = {
  '/admin': ['admin.html', 'text/html; charset=utf-8'],
  '/admin/console.js': ['admin-console.js', 'text/javascript; charset=utf-8'],
  '/admin/console.css': ['admin-console.css', 'text/css; charset=utf-8'],
} as const;

export interface BackendRequest {
  method: string;
  rawUrl: string;
  remoteAddress: string;
  header(name: string): string | undefined;
  readBytes(max: number): Promise<Buffer>;
}

export interface BackendResponse {
  status: number;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

export function createRouter(pool: Pool, config: BackendConfig, options: { transport?: typeof fetch | undefined; inlineExecution?: boolean | undefined } = {}) {
  const auth = createAuth(pool, config);
  const entitlements = createEntitlements(pool, config);
  const backups = createBackup(pool);
  const billing = createBilling(pool, config);
  const admin = createAdmin(pool, config);
  const models = createModelQueue(pool, config, options.transport, { inlineExecution: options.inlineExecution });
  const leasePublicKey = publicLeaseKey(config.leaseKey);
  let heavy = 0;

  async function withBackupIO<T>(work: () => Promise<T>) {
    if (heavy >= 2) throw new ApiError(429, 'PROJECT_BACKUP_BUSY');
    heavy++;
    try { return await work(); } finally { heavy--; }
  }

  function securityHeaders(): Record<string, string> {
    return {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      ...(config.production ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    };
  }

  function reply(value: unknown, status = 200, baseHeaders: Record<string, string>): BackendResponse {
    const content = JSON.stringify(value);
    return {
      status,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(content)),
      },
      body: content,
    };
  }

  async function jsonBody(req: BackendRequest, max = jsonMax) {
    if (req.header('content-type')?.split(';')[0]?.trim() !== 'application/json') throw new ApiError(415, 'CONTENT_TYPE_INVALID');
    const raw = await req.readBytes(max);
    try { return JSON.parse(raw.toString('utf8')) as unknown; } catch { throw bad('JSON_INVALID'); }
  }

  function bearer(req: BackendRequest) {
    return /^Bearer ([a-f0-9]{64})$/.exec(req.header('authorization') ?? '')?.[1] ?? '';
  }

  async function dispatch(req: BackendRequest): Promise<BackendResponse> {
    const baseHeaders = securityHeaders();
    try {
      if (!req.rawUrl.startsWith('/') || req.rawUrl.startsWith('//') || req.rawUrl.length > 4096) throw bad('PATH_INVALID');
      const url = new URL(req.rawUrl, config.origin);
      const path = url.pathname;
      const method = req.method;
      const jsonReply = (value: unknown, status = 200) => reply(value, status, baseHeaders);
      const body = (max?: number) => jsonBody(req, max);

      if ((method === 'GET' || method === 'HEAD') && (path === windowsDownloads || path.startsWith(windowsDownloads + '/'))) {
        const release = config.starterRelease;
        const filename = path.slice(windowsDownloads.length + 1);
        const asset = release && starterReleaseAsset(release.version, filename);
        if (!release || !asset) throw new ApiError(404, 'STARTER_RELEASE_UNAVAILABLE');
        const location = `https://github.com/${release.repository}/releases/download/findlink-starter-v${asset.version}/${asset.filename}`;
        return { status: 307, headers: { ...baseHeaders, Location: location } };
      }
      if (method === 'GET' && path === '/healthz') {
        const ready = await pool.query('SELECT version FROM findlink_control.migrations WHERE version=$1', [CONTROL_SCHEMA_VERSION]);
        if (!ready.rowCount) throw new ApiError(503, 'BACKEND_MIGRATION_REQUIRED');
        return jsonReply({ ok: true });
      }
      if (method === 'GET' && path === '/v1/config') return jsonReply({ protocol: 1, leasePublicKey });
      const asset = method === 'GET' ? routes[path as keyof typeof routes] : undefined;
      if (asset && config.admin) {
        const content = await readFile(new URL('./' + asset[0], import.meta.url));
        return { status: 200, headers: { ...baseHeaders, 'Content-Type': asset[1], 'Content-Length': String(content.length) }, body: content };
      }

      const peer = req.remoteAddress || 'unknown';
      const forwarded = req.header('x-real-ip');
      const trustedProxy = config.trustRailwayProxy || (config.trustLocalProxy && loopback(peer));
      const ip = trustedProxy && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer;
      const ipTag = tag(config.identityKey, 'ip', ip);

      if (path === '/v1/billing/webhooks/sepay' && method === 'POST') {
        await rateLimit(pool, 'sepay:ip:' + ipTag, 120, 60);
        if (req.header('content-type')?.split(';')[0] !== 'application/json') throw new ApiError(415, 'CONTENT_TYPE_INVALID');
        await billing.webhook(await req.readBytes(32_768), req.header('x-sepay-timestamp'), req.header('x-sepay-signature'));
        return jsonReply({ success: true }, 201);
      }

      if (path.startsWith('/v1/admin/')) {
        if (method === 'POST' && path === '/v1/admin/session') return jsonReply(await admin.login(await body(), ipTag));
        await admin.authorize(bearer(req));
        await rateLimit(pool, 'admin:api:' + ipTag, 120, 60);
        if (method === 'POST' && path === '/v1/admin/logout') { await admin.logout(bearer(req)); return jsonReply({ ok: true }); }
        if (method === 'GET' && path === '/v1/admin/overview') return jsonReply(await admin.overview());
        if (method === 'POST' && path === '/v1/admin/invites') return jsonReply(await admin.invite(await body()), 201);
        if (method === 'PUT' && path === '/v1/admin/policy') return jsonReply(await admin.savePolicy(await body()));
        if (method === 'POST' && path === '/v1/admin/tariffs') return jsonReply(await admin.saveTariff(await body()), 201);
        const review = /^\/v1\/admin\/reviews\/([^/]+)$/.exec(path);
        if (method === 'POST' && review) { await admin.review(uuid(review[1]), await body()); return jsonReply({ ok: true }); }
        const account = /^\/v1\/admin\/accounts\/([^/]+)$/.exec(path);
        if (method === 'POST' && account) { await admin.accountAction(uuid(account[1]), await body()); return jsonReply({ ok: true }); }
        const adjustment = /^\/v1\/admin\/accounts\/([^/]+)\/credits$/.exec(path);
        if (method === 'POST' && adjustment) { await admin.creditAction(uuid(adjustment[1]), await body()); return jsonReply({ ok: true }); }
        const credential = /^\/v1\/admin\/accounts\/([^/]+)\/model-credential$/.exec(path);
        if (method === 'PUT' && credential) { await admin.modelCredentialAction(uuid(credential[1]), await body()); return jsonReply({ ok: true }); }
        const payment = /^\/v1\/admin\/payments\/([0-9]{1,16})\/(reconcile|refund)$/.exec(path);
        if (method === 'POST' && payment) {
          const value = record(await body()), reason = string(value.reason, 1000, 4);
          if (payment[2] === 'refund') await billing.refund(payment[1]!, reason);
          else await billing.reviewPayment(payment[1]!, uuid(value.orderId), reason);
          return jsonReply({ ok: true });
        }
        if (method === 'POST' && path === '/v1/admin/ai/reconcile') {
          const value = record(await body());
          await models.reconcile(uuid(value.accountId), hex(value.id), micros(value.cost), string(value.evidence, 1000, 4));
          return jsonReply({ ok: true });
        }
        throw new ApiError(404, 'NOT_FOUND');
      }

      if (!path.startsWith('/v1/')) throw new ApiError(404, 'NOT_FOUND');
      await rateLimit(pool, 'api:ip:' + ipTag, 1800, 60);
      if (method === 'POST' && path === '/v1/auth/recover') {
        await auth.recover(await body(), ipTag);
        return jsonReply({ ok: true });
      }
      const device = req.header('x-findlink-device');
      if (method === 'POST' && (path === '/v1/auth/login' || path === '/v1/auth/register')) {
        return jsonReply(await auth.login(await body(), hex(device), ipTag, path.endsWith('register')));
      }
      if (method === 'POST' && path === '/v1/auth/refresh') return jsonReply(await auth.refresh(await body(), hex(device)));
      const actor = await auth.principal(bearer(req), device);
      await rateLimit(pool, 'api:account:' + actor.accountId, 1200, 60);
      if (method === 'POST' && path === '/v1/auth/logout') { await auth.logout(actor); return jsonReply({ ok: true }); }
      if (method === 'GET' && path === '/v1/auth/session') return jsonReply({ id: actor.accountId, username: actor.username });
      if (method === 'GET' && path === '/v1/me/entitlements') return jsonReply(await entitlements.status(actor));
      if (method === 'GET' && path === '/v1/wallet') {
        const status = await entitlements.status(actor);
        const ledger = await pool.query(`SELECT id,action,amount,operation_id,at FROM findlink_control.credit_ledger
          WHERE account_id=$1 ORDER BY id DESC LIMIT 100`, [actor.accountId]);
        return jsonReply({ ...status, ledger: ledger.rows });
      }
      if (method === 'POST' && path === '/v1/trial/activate') {
        await rateLimit(pool, 'trial:' + actor.deviceTag, 10, 900);
        const hasBody = Number(req.header('content-length')) > 0 || !!req.header('transfer-encoding');
        const value = hasBody ? record(await body(1024)) : {};
        const installationTag = value.installationTag === undefined ? undefined : hex(value.installationTag);
        return jsonReply(await entitlements.activate(actor, installationTag));
      }
      if (method === 'POST' && path === '/v1/runs/authorize') {
        await rateLimit(pool, 'lease:' + actor.accountId, 30, 60);
        return jsonReply(await entitlements.issue(actor, await body()));
      }
      const lease = /^\/v1\/runs\/leases\/([^/]+)\/(renew|release|raw)$/.exec(path);
      if (method === 'POST' && lease) {
        const id = uuid(lease[1]);
        if (lease[2] === 'renew') return jsonReply(await entitlements.renew(actor, id));
        if (lease[2] === 'raw') return jsonReply(await entitlements.reportRaw(actor, id, await body()));
        await entitlements.release(actor, id);
        return jsonReply({ ok: true });
      }
      if (method === 'POST' && path === '/v1/ai/operations') {
        await rateLimit(pool, 'ai:' + actor.accountId, 60, 60);
        return jsonReply(await models.enqueue(actor, await body()), options.inlineExecution ? 200 : 202);
      }
      const operation = /^\/v1\/ai\/operations\/([a-f0-9]{64})$/.exec(path);
      if (method === 'GET' && operation) return jsonReply(await models.get(actor, operation[1]!));
      if (method === 'POST' && path === '/v1/billing/orders') {
        await rateLimit(pool, 'order:' + actor.accountId, 15, 900);
        return jsonReply(await billing.createOrder(actor, await body()), 201);
      }
      const order = /^\/v1\/billing\/orders\/([^/]+)$/.exec(path);
      if (method === 'GET' && order) return jsonReply(await billing.order(actor, uuid(order[1])));
      if (method === 'GET' && path === '/v1/projects') return jsonReply(await backups.list(actor));
      if (method === 'POST' && path === '/v1/projects/claim') {
        await rateLimit(pool, 'claim:' + actor.accountId, 15, 900);
        await backups.claim(actor, await body());
        return jsonReply({ ok: true });
      }
      if (method === 'POST' && path === '/v1/projects/backups') {
        await rateLimit(pool, 'backup:' + actor.accountId, 30, 60);
        return jsonReply(await backups.start(actor, await body(10 * 1024 * 1024)));
      }
      const stage = /^\/v1\/projects\/backups\/([^/]+)\/(file|commit)$/.exec(path);
      if (stage && method === 'PUT' && stage[2] === 'file') {
        const id = uuid(stage[1]), name = backupPath(url.searchParams.get('path'));
        await withBackupIO(async () => backups.write(actor, id, name, await req.readBytes(MAX_BACKUP_FILE)));
        return jsonReply({ ok: true });
      }
      if (stage && method === 'POST' && stage[2] === 'commit') return jsonReply(await withBackupIO(() => backups.commit(actor, uuid(stage[1]))));
      const project = /^\/v1\/projects\/([^/]+)\/(manifest|file)$/.exec(path);
      if (method === 'GET' && project) {
        const id = uuid(project[1]), revision = integer(Number(url.searchParams.get('revision')), 1, Number.MAX_SAFE_INTEGER);
        if (project[2] === 'manifest') return jsonReply(await backups.manifest(actor, id, revision));
        return withBackupIO(async () => {
          const file = await backups.file(actor, id, revision, backupPath(url.searchParams.get('path')));
          return { status: 200, headers: { ...baseHeaders, 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.length) }, body: file };
        });
      }
      throw new ApiError(404, 'NOT_FOUND');
    } catch (error) {
      if (error instanceof ApiError) return reply({ code: error.code }, error.status, baseHeaders);
      const code = error instanceof Error ? error.message : '';
      if (/^PROJECT_(?:ACCESS_DENIED|BACKUP_CONFLICT|BACKUP_CORRUPT|BACKUP_PATH_INVALID)$/.test(code)) {
        return reply({ code }, code === 'PROJECT_ACCESS_DENIED' ? 403 : 409, baseHeaders);
      }
      const pgCode = (error as { code?: string })?.code ?? '';
      process.stderr.write('FINDLINK_HTTP_FAILED' + (/^[0-9A-Z]{5}$/.test(pgCode) ? ' ' + pgCode : '') + '\n');
      return reply({ code: 'BACKEND_UNAVAILABLE' }, 500, baseHeaders);
    }
  }

  async function maintain() {
    await models.recover().catch(() => process.stderr.write('FINDLINK_RECONCILIATION_FAILED\n'));
    await entitlements.pruneInstallationTags().catch(() => process.stderr.write('FINDLINK_MAINTENANCE_FAILED\n'));
    await pool.query(`DELETE FROM findlink_control.rate_buckets WHERE expires_at<now()-interval '1 day';
      DELETE FROM findlink_control.admin_sessions WHERE expires_at<now();
      DELETE FROM findlink_control.admin_otp WHERE used_at<now()-interval '1 day';
      DELETE FROM findlink_control.refresh_replays WHERE until_at<now();
      DELETE FROM findlink_control.sessions WHERE refresh_until<now();
      DELETE FROM findlink_control.backup_stages WHERE expires_at<now();`).catch(() => process.stderr.write('FINDLINK_MAINTENANCE_FAILED\n'));
  }

  return { models, entitlements, dispatch, maintain };
}
