import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ELECTRON_STUB = 'data:text/javascript,' + encodeURIComponent(
  'export const app = {}; export const safeStorage = {}; export const BaseWindow = class {}; export const BrowserWindow = class {}; export const WebContentsView = class {}; export const session = {}; export default { app, safeStorage, BaseWindow, BrowserWindow, WebContentsView, session };',
);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: ELECTRON_STUB, shortCircuit: true };
    return next(specifier, context);
  },
});
const { runThreadsCollector } = await import('../scripts/threads-collector.mjs');
const { runFacebookCollector } = await import('../scripts/facebook-collector.mjs');
hooks.deregister();

function makeMockHost(platform, { searchUrl, searchOperation, bgOperation, payloadBody, domSnapshot }) {
  const profileId = 'csd-44444444-4444-4444-8444-444444444444';
  const dbg = new EventEmitter();
  let attached = false;
  const bodies = new Map();
  const postDataByReq = new Map();
  let currentUrl = '';

  dbg.isAttached = () => attached;
  dbg.attach = () => { attached = true; };
  dbg.detach = () => { attached = false; };
  dbg.sendCommand = async (method, params = {}) => {
    if (method === 'Network.enable') return {};
    if (method === 'Network.getRequestPostData') return { postData: postDataByReq.get(params.requestId) ?? '' };
    if (method === 'Network.getResponseBody') {
      const body = bodies.get(params.requestId);
      if (body === undefined) throw Error('NO_BODY');
      return { body, base64Encoded: false };
    }
    return {};
  };

  const wc = new EventEmitter();
  wc.id = 101;
  wc.debugger = dbg;
  wc.isDestroyed = () => false;
  wc.isDevToolsOpened = () => false;
  wc.setBackgroundThrottling = () => {};
  wc.getURL = () => currentUrl;
  wc.executeJavaScript = async script => {
    if (script.includes('EMBEDDED_SIZE_LIMIT') || script.includes('EMBEDDED_LIMIT')) return [];
    if (script.includes('scrollTo(')) return { before: 0, after: 1000, height: 1000, client: 800, root: true };
    return domSnapshot(currentUrl);
  };
  wc.loadURL = async url => {
    currentUrl = url;
    // Emit 3 long-lived background GraphQL subscription requests that NEVER finish, plus 1 real Search request!
    for (let i = 1; i <= 3; i++) {
      const id = `bg-${i}`;
      const postData = `fb_api_req_friendly_name=${bgOperation}`;
      postDataByReq.set(id, postData);
      dbg.emit('message', {}, 'Network.requestWillBeSent', {
        requestId: id,
        type: 'Fetch',
        request: { url: searchUrl, method: 'POST', postData, hasPostData: true },
      });
    }
    const searchId = 'search-1';
    const searchPost = `fb_api_req_friendly_name=${searchOperation}`;
    postDataByReq.set(searchId, searchPost);
    bodies.set(searchId, payloadBody);
    dbg.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: searchId,
      type: 'Fetch',
      request: { url: searchUrl, method: 'POST', postData: searchPost, hasPostData: true },
    });
    dbg.emit('message', {}, 'Network.responseReceived', {
      requestId: searchId,
      response: { url: searchUrl, status: 200, mimeType: 'application/json' },
    });
    dbg.emit('message', {}, 'Network.loadingFinished', {
      requestId: searchId,
      encodedDataLength: Buffer.byteLength(payloadBody),
    });
  };

  const host = {
    async list() {
      return [{ id: profileId, label: `Mock ${platform}`, platform, persistenceError: null }];
    },
    async open() {},
    async close() {},
    observerTarget() {
      return { profileId, webContentsId: wc.id, viewGeneration: 1, contents: wc };
    },
  };
  return { host, profileId };
}

test('threads-collector ignores non-Search GraphQL subscriptions and drains cleanly with zero CAPTURE_DRAIN_TIMEOUT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-threads-drain-'));
  try {
    const payload = JSON.stringify({
      data: {
        searchResults: {
          edges: [{
            node: {
              thread: {
                thread_items: [{
                  post: {
                    pk: '3975566122833663174',
                    code: 'CarPost1',
                    user: { username: 'carbuyer', full_name: 'Car Buyer', text_post_app_is_private: false },
                    caption: { text: 'Tài chính 600 triệu nên mua ô tô Vios hay Accent?' },
                    taken_at: Math.floor(Date.now() / 1000) - 3600,
                    like_count: 5,
                    text_post_app_info: { is_reply: false, direct_reply_count: 2 },
                  },
                }],
              },
            },
          }],
          page_info: { has_next_page: false },
        },
      },
    });
    const { host, profileId } = makeMockHost('threads', {
      searchUrl: 'https://www.threads.com/graphql/query',
      searchOperation: 'BarcelonaSearchResultsRefetchableQuery',
      bgOperation: 'useBarcelonaBatchedDynamicPostCountsSubscriptionQuery',
      payloadBody: payload,
      domSnapshot: url => ({
        url,
        text: 'Tài chính 600 triệu nên mua ô tô Vios hay Accent?',
        login: false,
        alerts: '',
        links: ['https://www.threads.com/@carbuyer/post/CarPost1'],
      }),
    });

    const started = Date.now();
    const receipt = await runThreadsCollector({
      host,
      profileId,
      config: {
        runId: 'threads-drain-check',
        output: dir,
        queries: ['mua ô tô Vios'],
        modes: ['top'],
        maxScrollsPerQuery: 1,
        maxMinutes: 5,
        targetTotal: 100,
        settleMs: 2000,
        includeContextCandidates: true,
      },
    });
    const elapsed = Date.now() - started;

    assert.equal(receipt.stop_reason, 'SOURCE_EXHAUSTED');
    assert.equal(receipt.summary.unique, 1);
    assert.ok(elapsed < 8000, `expected fast drain (<8s) without 35s timeout, took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('facebook-collector ignores background Subscription/Presence GraphQL traffic and supports >240 queries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-fb-drain-'));
  try {
    const { host, profileId } = makeMockHost('facebook', {
      searchUrl: 'https://www.facebook.com/api/graphql/',
      searchOperation: 'SearchCometResultsPaginatedResultsQuery',
      bgOperation: 'CometHeartbeatPresenceSubscription',
      payloadBody: JSON.stringify({ data: {} }),
      domSnapshot: url => ({
        url,
        title: 'Search',
        ready: 'complete',
        visibility: 'visible',
        focused: false,
        barrier: false,
        alert: '',
        scrollY: 0,
        root: { tag: 'HTML', top: 0, height: 1000, client: 800 },
        mainText: '',
        scrollers: [],
        blocks: 0,
      }),
    });

    // Verify >240 queries passes validation (config validation accepts up to 1000) and stops immediately on USER_STOP.
    await assert.rejects(() => runFacebookCollector({
      host,
      profileId,
      shouldStop: () => true,
      config: {
        runId: 'fb-limit-300',
        output: dir,
        queries: Array.from({ length: 300 }, (_, i) => `mua xe ${i}`),
        maxScrollsPerQuery: 1,
        maxMinutes: 5,
        targetNewRecords: 100,
        settleMs: 2000,
      },
    }), /USER_STOP/);

    // Verify single query drains quickly despite 3 hanging background CometHeartbeatPresenceSubscription requests.
    const started = Date.now();
    const receipt = await runFacebookCollector({
      host,
      profileId,
      config: {
        runId: 'fb-drain-check',
        output: dir,
        queries: ['mua ô tô cũ'],
        maxScrollsPerQuery: 0,
        maxMinutes: 5,
        targetNewRecords: 100,
        settleMs: 2000,
      },
    });
    const elapsed = Date.now() - started;

    assert.equal(receipt.stop_reason, 'QUERY_BUDGET_COMPLETE');
    assert.ok(elapsed < 8000, `expected fast drain (<8s) without 35s timeout, took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('threads-collector logs the underlying error message on CAPTURE_FAILED instead of swallowing it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-threads-err-'));
  try {
    const payload = JSON.stringify({
      data: {
        searchResults: {
          edges: [{
            node: {
              thread: {
                thread_items: [{
                  post: {
                    pk: '3975566122833663999',
                    code: 'BhntPost1',
                    user: { username: 'buyer1', full_name: 'Buyer One', text_post_app_is_private: false },
                    caption: { text: 'Cần tư vấn mua bảo hiểm nhân thọ cho bé' },
                    taken_at: Math.floor(Date.now() / 1000) - 3600,
                    like_count: 2,
                    text_post_app_info: { is_reply: false, direct_reply_count: 1 },
                  },
                }],
              },
            },
          }],
          page_info: { has_next_page: false },
        },
      },
    });
    const { host, profileId } = makeMockHost('threads', {
      searchUrl: 'https://www.threads.com/graphql/query',
      searchOperation: 'BarcelonaSearchResultsRefetchableQuery',
      bgOperation: 'useBarcelonaBatchedDynamicPostCountsSubscriptionQuery',
      payloadBody: payload,
      domSnapshot: url => ({
        url,
        text: 'Cần tư vấn mua bảo hiểm nhân thọ cho bé',
        login: false,
        alerts: '',
        links: ['https://www.threads.com/@buyer1/post/BhntPost1'],
      }),
    });
    const receipt = await runThreadsCollector({
      host,
      profileId,
      onRecords: async () => { throw Object.assign(new Error('EPERM: simulated lock on run-state.json'), { code: 'EPERM' }); },
      config: {
        runId: 'threads-err-code',
        output: dir,
        queries: ['mua bhnt'],
        modes: ['top'],
        maxScrollsPerQuery: 0,
        maxMinutes: 5,
        targetTotal: 100,
        settleMs: 2000,
        includeContextCandidates: true,
      },
    });
    assert.equal(receipt.stop_reason, 'CAPTURE_FAILED');
    const events = readFileSync(join(dir, 'runs', 'threads-err-code', 'events.jsonl'), 'utf8');
    assert.match(events, /EPERM: simulated lock on run-state\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
