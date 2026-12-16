import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Platform, ProductionState } from '../shared/production-api.js';
import type { ProjectWorkspaceState } from '../shared/projects.js';

export const DEFAULT_LOCAL_BRIDGE_PORT = 45789;
const MAX_BODY_BYTES = 1_048_576; // 1 MiB

export interface LocalBridgeDescriptor {
  schemaVersion: 1;
  host: '127.0.0.1';
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: string;
}

export interface LocalBridgeDeps {
  userDataDirectory: string;
  version: string;
  preferredPort?: number;
  isBusy: () => boolean;
  getProjectState: () => ProjectWorkspaceState;
  getProductionState: () => Promise<ProductionState>;
  getSelectedProfiles?: () => { platform: Platform; profileId: string }[];
  importExternalPlan: (input: unknown) => Promise<ProductionState>;
  stopRun: () => Promise<ProductionState>;
  onStarted?: () => void;
}

export interface LocalBridgeHandle {
  readonly port: number;
  readonly token: string;
  readonly descriptorFile: string;
  close(): Promise<void>;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function safeCode(error: unknown): string {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{1,100}$/u.test(error.message) ? error.message : 'LOCAL_BRIDGE_ERROR';
}

function statusForCode(code: string): number {
  if (code === 'COLLECTION_BUSY' || code === 'PROJECT_BUSY' || code === 'GEMINI_KEY_BUSY') return 409;
  if (code === 'LOGIN_REQUIRED') return 412;
  if (code.endsWith('_INVALID') || code.endsWith('_REQUIRED') || code === 'KEYWORDS_REQUIRED' || code === 'JSON_INVALID') return 400;
  return 500;
}

function writeSecretJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) {
      try { unlinkSync(temp); } catch { /* ignore cleanup error */ }
    }
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(Error('JSON_INVALID')); }
    });
    req.on('error', () => reject(Error('BODY_READ_FAILED')));
  });
}

function verifyBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const candidate = header.slice('Bearer '.length).trim();
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function summarizeContext(
  projectState: ProjectWorkspaceState,
  state: ProductionState,
  selectedProfiles: { platform: Platform; profileId: string }[] = [],
) {
  const activeProject = projectState.projects.find(p => p.id === projectState.activeProjectId) ?? null;
  const opp = state.config.opportunity;
  const run = state.run;
  const isRunning = run?.state === 'RUNNING' || run?.state === 'STOPPING'
    || run?.opportunity?.watchActive === true || run?.opportunity?.assessmentActive === true;
  const selectedIds = new Set(selectedProfiles.map(p => p.profileId));
  return {
    ok: true,
    version: state.version,
    project: activeProject ? { id: activeProject.id, name: activeProject.name } : { id: projectState.activeProjectId, name: 'Default' },
    busy: isRunning,
    config: {
      filterMode: opp?.filterMode ?? 'OFF',
      filterPercent: state.config.filterPercent ?? null,
      timeRange: opp?.timeRange ?? 'ALL',
      languageScope: opp?.languageScope ?? 'VIETNAMESE',
      totalTarget: opp?.totalTarget ?? state.config.minimumPosts,
      rawCap: opp?.rawCap ?? state.config.minimumPosts,
      budgetUsd: opp?.budgetUsd ?? 0,
      commentsEnabled: opp?.commentsEnabled ?? false,
      prompt: opp?.prompt ?? '',
      brandContext: opp?.brandContext ?? '',
      keywordsCount: state.config.keywords.length,
    },
    accounts: state.accounts.map(account => ({
      id: account.id,
      platform: account.platform,
      label: account.label,
      authenticated: account.authenticated,
      ready: account.authenticated && !account.persistenceError,
      selected: selectedIds.has(account.id),
    })),
    authenticatedPlatforms: [...new Set(state.accounts.filter(a => a.authenticated && !a.persistenceError).map(a => a.platform))],
    selectedPlatforms: [...new Set(selectedProfiles.map(p => p.platform))],
    run: run ? {
      id: run.id,
      state: run.state,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      keywordsCount: run.keywords.length,
      platforms: run.platforms.map(p => ({ platform: p.platform, state: p.state, count: p.count, reason: p.reason })),
      ...(run.opportunity ? {
        filterMode: run.opportunity.filterMode,
        phase: run.opportunity.phase,
        counts: run.opportunity.counts,
        costUsd: run.opportunity.costUsd,
      } : {}),
    } : null,
  };
}

function listenOnPort(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') { reject(Error('LOCAL_BRIDGE_BIND_FAILED')); return; }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function startLocalBridge(deps: LocalBridgeDeps): Promise<LocalBridgeHandle> {
  const token = randomBytes(32).toString('hex');
  const descriptorFile = join(deps.userDataDirectory, 'local-bridge.json');

  const server = http.createServer(async (req, res) => {
    try {
      const remote = req.socket.remoteAddress ?? '';
      if (!LOOPBACK.has(remote)) {
        sendJson(res, 403, { ok: false, error: 'LOOPBACK_ONLY' });
        return;
      }
      if (req.headers.origin !== undefined) {
        sendJson(res, 403, { ok: false, error: 'ORIGIN_FORBIDDEN' });
        return;
      }
      if (!verifyBearer(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' });
        return;
      }

      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/local/health') {
        sendJson(res, 200, { ok: true, version: deps.version, pid: process.pid });
        return;
      }
      if (method === 'GET' && pathname === '/local/context') {
        if (deps.isBusy()) { sendJson(res, 409, { ok: false, error: 'PROJECT_BUSY' }); return; }
        const [projectState, state] = [deps.getProjectState(), await deps.getProductionState()];
        sendJson(res, 200, summarizeContext(projectState, state, deps.getSelectedProfiles?.() ?? []));
        return;
      }
      if (method === 'POST' && (pathname === '/local/plan' || pathname === '/local/start')) {
        if (deps.isBusy()) { sendJson(res, 409, { ok: false, error: 'PROJECT_BUSY' }); return; }
        let body: unknown;
        try { body = await readJsonBody(req); }
        catch (error) {
          const code = safeCode(error);
          sendJson(res, code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { ok: false, error: code });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'EXTERNAL_PLAN_INVALID' });
          return;
        }
        const autoStart = pathname === '/local/start';
        const nextState = await deps.importExternalPlan({ ...(body as Record<string, unknown>), autoStart });
        if (autoStart) deps.onStarted?.();
        sendJson(res, 200, {
          ok: true,
          started: autoStart,
          runId: nextState.run?.id ?? nextState.campaignDraft?.runId ?? null,
          keywordsCount: nextState.config.keywords.length,
          totalTarget: nextState.config.opportunity?.totalTarget ?? nextState.config.minimumPosts,
          rawCap: nextState.config.opportunity?.rawCap ?? nextState.config.minimumPosts,
          filterMode: nextState.config.opportunity?.filterMode ?? 'OFF',
          timeRange: nextState.config.opportunity?.timeRange ?? 'ALL',
          platforms: nextState.run?.platforms.map(p => p.platform) ?? [],
          state: nextState.run?.state ?? 'READY',
        });
        return;
      }
      if (method === 'POST' && pathname === '/local/stop') {
        if (deps.isBusy()) { sendJson(res, 409, { ok: false, error: 'PROJECT_BUSY' }); return; }
        const nextState = await deps.stopRun();
        sendJson(res, 200, { ok: true, runId: nextState.run?.id ?? null, state: nextState.run?.state ?? 'IDLE' });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    } catch (error) {
      const code = safeCode(error);
      sendJson(res, statusForCode(code), { ok: false, error: code });
    }
  });

  const requestedPort = deps.preferredPort ?? (
    process.env.FINDLINK_LOCAL_PORT && /^\d+$/.test(process.env.FINDLINK_LOCAL_PORT)
      ? Number(process.env.FINDLINK_LOCAL_PORT)
      : DEFAULT_LOCAL_BRIDGE_PORT
  );

  let boundPort: number;
  try {
    boundPort = await listenOnPort(server, requestedPort);
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    if (requestedPort !== 0 && (errCode === 'EADDRINUSE' || errCode === 'EACCES')) {
      boundPort = await listenOnPort(server, 0);
    } else {
      throw error;
    }
  }

  const descriptor: LocalBridgeDescriptor = {
    schemaVersion: 1,
    host: '127.0.0.1',
    port: boundPort,
    token,
    pid: process.pid,
    version: deps.version,
    startedAt: new Date().toISOString(),
  };
  writeSecretJson(descriptorFile, descriptor);

  let closed = false;
  return {
    port: boundPort,
    token,
    descriptorFile,
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (existsSync(descriptorFile)) {
          const current = JSON.parse(readFileSync(descriptorFile, 'utf8')) as Partial<LocalBridgeDescriptor>;
          if (current.token === token && current.pid === process.pid) unlinkSync(descriptorFile);
        }
      } catch { /* ignore descriptor cleanup failures */ }
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
