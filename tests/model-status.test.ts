import test from 'node:test';
import assert from 'node:assert/strict';
import { modelPauseMessage } from '../src/shared/model-status.js';

test('AI transport failure explains saved data in plain Vietnamese', () => {
  assert.match(modelPauseMessage('MODEL_NETWORK_USAGE_UNKNOWN')!, /Mạng vừa bị chập chờn/);
  assert.match(modelPauseMessage('MODEL_NETWORK_USAGE_UNKNOWN')!, /lưu an toàn/);
});

test('model stop explanations use plain non-tech messages and exact weekly credits exhausted text', () => {
  assert.match(modelPauseMessage('MODEL_CALL_LIMIT_REACHED')!, /phiên bản trước.*Tiếp tục/);
  assert.equal(modelPauseMessage('WEEKLY_CREDITS_EXHAUSTED'), 'Hết credits! Bạn đã dùng hết credits trong tuần này');
  assert.equal(modelPauseMessage('MODEL_GLOBAL_BUDGET_EXHAUSTED'), 'Hết credits! Bạn đã dùng hết credits trong tuần này');
  assert.equal(modelPauseMessage('MODEL_BUDGET_EXHAUSTED'), 'Hết credits! Bạn đã dùng hết credits trong tuần này');
  assert.equal(modelPauseMessage('MODEL_BILLING_EMPTY'), 'Hết credits! Bạn đã dùng hết credits trong tuần này');
  assert.match(modelPauseMessage('MODEL_BUDGET_BUSY')!, /tính nốt số credits/);
  assert.match(modelPauseMessage('MODEL_HTTP_429')!, /đông người dùng/);
  assert.equal(modelPauseMessage('SOURCE_EXHAUSTED'), null);
});
