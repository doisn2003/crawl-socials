import './node-globals.ts';
import { backendConfig } from './_dist/backend/config.js';
import { database } from './_dist/backend/database.js';
import { createWebBackend } from './_dist/backend/web-handler.js';

declare const Deno: {
  env: { toObject(): Record<string, string | undefined>; get(name: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

let app: ReturnType<typeof createWebBackend> | null = null;

function getApp() {
  if (app) return app;
  const env = Deno.env.toObject();
  const config = backendConfig({ ...env, NODE_ENV: env.NODE_ENV || 'production', FINDLINK_PORT: env.FINDLINK_PORT || '9070' });
  const pool = database(config.databaseUrl, 3);
  app = createWebBackend(pool, config, { inlineExecution: true, functionSlug: 'findlink-api' });
  return app;
}

Deno.serve(async (req: Request) => {
  try {
    return await getApp().handle(req);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'BACKEND_UNAVAILABLE';
    const safeCode = /^[A-Z0-9_]{3,80}$/.test(message) ? message : 'BACKEND_UNAVAILABLE';
    return new Response(JSON.stringify({ code: safeCode }), {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
});
