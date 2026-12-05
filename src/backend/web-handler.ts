import type { Pool } from 'pg';
import type { BackendConfig } from './config.js';
import { ApiError } from './core.js';
import { createRouter } from './router.js';

const defaultPrefix = /^\/(?:functions\/v1\/)?findlink-api(?=\/|$)/;

function normalizePath(rawUrl: string, functionSlug?: string): string {
  const url = new URL(rawUrl);
  let pathname = url.pathname;
  if (functionSlug) {
    const escaped = functionSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const custom = new RegExp(`^\\/(?:functions\\/v1\\/)?${escaped}(?=\\/|$)`);
    pathname = pathname.replace(custom, '') || '/';
  } else {
    pathname = pathname.replace(defaultPrefix, '') || '/';
  }
  if (!pathname.startsWith('/')) pathname = '/' + pathname;
  return pathname + url.search;
}

async function readWebBytes(req: Request, max: number): Promise<Buffer> {
  const encoding = req.headers.get('content-encoding');
  if (encoding && encoding !== 'identity') throw new ApiError(415, 'CONTENT_ENCODING_UNSUPPORTED');
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > max) throw new ApiError(413, 'PAYLOAD_TOO_LARGE');
  const reader = req.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new ApiError(413, 'PAYLOAD_TOO_LARGE');
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createWebBackend(pool: Pool, config: BackendConfig,
  options: { transport?: typeof fetch; inlineExecution?: boolean; functionSlug?: string } = {}) {
  const router = createRouter(pool, config, {
    transport: options.transport,
    inlineExecution: options.inlineExecution ?? true,
  });

  async function handle(req: Request, meta?: { remoteAddress?: string }): Promise<Response> {
    const result = await router.dispatch({
      method: req.method || 'GET',
      rawUrl: normalizePath(req.url, options.functionSlug),
      remoteAddress: meta?.remoteAddress ?? req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown',
      header: name => req.headers.get(name) ?? undefined,
      readBytes: max => readWebBytes(req, max),
    });
    const body = result.body === undefined || req.method === 'HEAD'
      ? null
      : typeof result.body === 'string'
        ? result.body
        : new Uint8Array(result.body);
    return new Response(body, { status: result.status, headers: result.headers });
  }

  return { handle, models: router.models, maintain: router.maintain };
}
