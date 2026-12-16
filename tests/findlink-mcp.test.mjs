import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import readline from 'node:readline';

function startMcpClient(env = {}) {
  const child = spawn(process.execPath, [resolve('scripts/findlink-mcp.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolveFn = pending.get(msg.id);
      pending.delete(msg.id);
      resolveFn(msg);
    }
  });
  let seq = 1;
  return {
    rpc(method, params = {}) {
      const id = seq++;
      const promise = new Promise((resolveFn, rejectFn) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectFn(Error(`MCP timeout waiting for ${method}`));
        }, 5000);
        pending.set(id, msg => { clearTimeout(timer); resolveFn(msg); });
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return promise;
    },
    close() {
      rl.close();
      child.kill();
    },
  };
}

test('findlink-mcp.mjs serves MCP tools, /findlink prompt, and calls local bridge cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-mcp-test-'));
  const token = 'test-secret-token-123456';
  let receivedStart = null;

  const mockBridge = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    if (req.method === 'GET' && req.url === '/local/context') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, project: { id: 'p1', name: 'Demo' }, config: { filterMode: 'STANDARD', timeRange: '3M' } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/local/start') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        receivedStart = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, started: true, runId: 'crawl-33333333-3333-4333-8333-333333333333', keywordsCount: receivedStart.queries.length }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise(resolveFn => mockBridge.listen(0, '127.0.0.1', resolveFn));
  const { port } = mockBridge.address();
  const bridgeFile = join(dir, 'local-bridge.json');
  writeFileSync(bridgeFile, JSON.stringify({ port, token, pid: process.pid }), 'utf8');

  const client = startMcpClient({ FINDLINK_BRIDGE_FILE: bridgeFile });
  try {
    const init = await client.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'findlink-personal');

    const tools = await client.rpc('tools/list');
    const toolNames = tools.result.tools.map(t => t.name);
    assert.deepEqual(toolNames, ['findlink_get_context', 'findlink_start_crawl', 'findlink_preview_plan']);
    const startSchema = tools.result.tools.find(t => t.name === 'findlink_start_crawl').inputSchema.properties;
    assert.ok(startSchema.localPrefilter, 'MCP schema must expose localPrefilter');
    assert.ok(startSchema.distribution, 'MCP schema must expose distribution');
    assert.ok(startSchema.queries.items.oneOf[1].properties.priority, 'MCP schema must expose queries[].priority');

    const prompts = await client.rpc('prompts/list');
    assert.equal(prompts.result.prompts[0].name, 'findlink');

    const promptRes = await client.rpc('prompts/get', { name: 'findlink', arguments: { request: 'Tìm người mua xe 150cc lướt' } });
    assert.match(promptRes.result.messages[0].content.text, /HOTKEY "OK"/);

    const ctx = await client.rpc('tools/call', { name: 'findlink_get_context', arguments: {} });
    assert.equal(ctx.result.isError, false);
    const ctxPayload = JSON.parse(ctx.result.content[0].text);
    assert.equal(ctxPayload.project.name, 'Demo');

    const started = await client.rpc('tools/call', {
      name: 'findlink_start_crawl',
      arguments: { queries: ['r15 v3 cũ', 'cbr150 lướt'], prompt: 'Mua xe 150cc lướt' },
    });
    assert.equal(started.result.isError, false);
    const startPayload = JSON.parse(started.result.content[0].text);
    assert.equal(startPayload.started, true);
    assert.equal(startPayload.keywordsCount, 2);
    assert.deepEqual(receivedStart.queries, ['r15 v3 cũ', 'cbr150 lướt']);
  } finally {
    client.close();
    await new Promise(resolveFn => mockBridge.close(resolveFn));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findlink-mcp.mjs reports friendly Vietnamese error when FindLink is not running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-mcp-offline-'));
  const client = startMcpClient({ FINDLINK_BRIDGE_FILE: join(dir, 'missing.json') });
  try {
    await client.rpc('initialize', { protocolVersion: '2025-03-26' });
    const ctx = await client.rpc('tools/call', { name: 'findlink_get_context', arguments: {} });
    assert.equal(ctx.result.isError, true);
    const payload = JSON.parse(ctx.result.content[0].text);
    assert.equal(payload.error, 'FINDLINK_NOT_RUNNING');
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
