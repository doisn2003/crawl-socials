import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { BackendConfig } from './config.js';
import { ApiError } from './core.js';
import { createRouter } from './router.js';

async function bytes(req: IncomingMessage, max: number) {
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw new ApiError(415, 'CONTENT_ENCODING_UNSUPPORTED');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > max) throw new ApiError(413, 'PAYLOAD_TOO_LARGE');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new ApiError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createBackend(pool: Pool, config: BackendConfig, options: { transport?: typeof fetch | undefined; workers?: boolean; inlineExecution?: boolean | undefined } = {}) {
  const router = createRouter(pool, config, { transport: options.transport, inlineExecution: options.inlineExecution });

  async function writeResponse(req: IncomingMessage, res: ServerResponse) {
    const result = await router.dispatch({
      method: req.method ?? 'GET',
      rawUrl: req.url ?? '',
      remoteAddress: req.socket.remoteAddress || 'unknown',
      header(name) {
        const value = req.headers[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : value;
      },
      readBytes: max => bytes(req, max),
    });
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    res.writeHead(result.status, result.headers);
    if (result.body === undefined || req.method === 'HEAD') {
      res.end();
      return;
    }
    if (result.body instanceof Uint8Array && !(typeof result.body === 'string')) {
      await new Promise<void>(resolve => {
        res.once('close', resolve);
        res.end(result.body, resolve);
      });
      return;
    }
    res.end(result.body);
  }

  const server = createServer({ requestTimeout: 120_000, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 16_384 },
    (req, res) => void writeResponse(req, res).catch(() => {
      if (res.headersSent || res.destroyed) return res.destroy();
      req.resume();
      const body = JSON.stringify({ code: 'BACKEND_UNAVAILABLE' });
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    }));
  server.maxConnections = 128;
  server.setTimeout(125_000, socket => socket.destroy());

  let closing = false, timer: ReturnType<typeof setInterval> | undefined;
  const active = new Set<Promise<unknown>>();
  let lastMaintenance = 0;
  function workerTick() {
    if (closing) return;
    while (active.size < 2) {
      const job = router.models.workOnce().catch(() => process.stderr.write('FINDLINK_AI_WORKER_FAILED\n')).finally(() => active.delete(job));
      active.add(job);
    }
    if (Date.now() - lastMaintenance > 60_000) {
      lastMaintenance = Date.now();
      void router.maintain();
    }
  }
  if (options.workers !== false) {
    server.once('listening', () => { timer = setInterval(workerTick, 350); timer.unref(); workerTick(); });
  }
  return {
    server, models: router.models,
    async close() {
      closing = true;
      if (timer) clearInterval(timer);
      await new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.allSettled(active);
    },
  };
}
