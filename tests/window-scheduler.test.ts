import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWindowScheduler } from '../src/application/window-scheduler.js';

// Exact non-secret memory samples from the two zero-attempt demo runs.
for (const freeBytes of [1532497920, 1709322240]) {
  test(`demo machine with ${freeBytes} free bytes starts one window instead of starving`, async () => {
    const windows = createWindowScheduler({ staggerMs: 0,
      sample: () => ({ freeBytes, totalBytes: 12674457600, cpuBusy: .15 }) });
    let stopped = false;
    const first = windows.acquire('facebook', false, () => stopped, 'first');
    const outcome = await Promise.race([first.then(lease => ({ lease })), sleep(150).then(() => null)]);
    stopped = true;
    if (outcome) outcome.lease.release();
    await first.catch(() => undefined);
    assert.ok(outcome, 'zero active windows must not wait forever on the percentage RAM reserve');
    assert.equal(windows.status().active, 0);
  });
}

for (const all of [false, true]) {
  test(`low-memory admission is serial across accounts even with ALL=${all}`, async () => {
    const windows = createWindowScheduler({ staggerMs: 0,
      sample: () => ({ freeBytes: 1532497920, totalBytes: 12674457600, cpuBusy: .1 }) });
    let active = 0, peak = 0;
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const lease = await windows.acquire(i % 2 ? 'facebook' : 'threads', all, () => false, 'account-' + (i % 3));
      peak = Math.max(peak, ++active);
      try { assert.equal(windows.status().admission, 'SERIAL_MEMORY'); await sleep(1); }
      finally { active--; lease.release(); }
    }));
    assert.equal(peak, 1); assert.equal(windows.status().active, 0); assert.equal(windows.status().queued, 0);
  });
}

test('critical memory waits visibly, cancels promptly and recovers without restarting the pool', async () => {
  let clock = 10000, freeBytes = 100e6, stopped = false;
  const windows = createWindowScheduler({ now: () => clock, staggerMs: 0,
    sample: () => ({ freeBytes, totalBytes: 12674457600, cpuBusy: .1 }) });
  const pending = windows.acquire('facebook', false, () => stopped);
  const canceled = assert.rejects(pending, /USER_STOP/);
  assert.equal(windows.status().admission, 'WAITING_MEMORY'); assert.equal(windows.status().active, 0);
  stopped = true; await canceled;
  // Recovery into the 12%-20% band used to leave the CPU limit latched at zero.
  freeBytes = 1709322240; clock += 2000;
  const lease = await windows.acquire('threads', false, () => false);
  assert.equal(windows.status().active, 1); lease.release();
});

test('less than OS headroom plus one loading window cannot be admitted; one-minute wait is bounded', async () => {
  let clock = 10000;
  const windows = createWindowScheduler({ now: () => clock, staggerMs: 0,
    sample: () => ({ freeBytes: 800 * 1024 * 1024, totalBytes: 12674457600, cpuBusy: .1 }) });
  const first = assert.rejects(windows.acquire('facebook', false, () => false), /RESOURCE_MEMORY_WAIT/);
  clock += 59_999;
  assert.equal(windows.status().memoryWaitMs, 59_999); assert.equal(windows.status().active, 0);
  clock++;
  const second = assert.rejects(windows.acquire('threads', true, () => false), /RESOURCE_MEMORY_WAIT/);
  await Promise.all([first, second]);
  assert.equal(windows.status().queued, 0); assert.equal(windows.status().active, 0);
});

test('warmup reservation prevents burst oversubscription before OS free memory reflects newly opened windows', async () => {
  let clock = 10_000;
  const windows = createWindowScheduler({
    now: () => clock, staggerMs: 0, warmupMs: 15_000,
    sample: () => ({ freeBytes: 3e9, totalBytes: 12e9, cpuBusy: 0.1 }),
  });
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const lease = await windows.acquire(i % 2 ? 'facebook' : 'threads', true, () => false, 'account-' + (i % 3));
    peak = Math.max(peak, ++active);
    await sleep(5);
    active--;
    lease.release();
  }));
  assert.ok(peak <= 3, `expected bounded peak <= 3, got ${peak}`);
  assert.equal(windows.status().active, 0);
  assert.equal(windows.status().queued, 0);
});

test('learned per-window renderer footprint lowers parallel capacity when real tabs use more RAM', async () => {
  let clock = 10_000, rendererMemoryBytes = 0, rendererCount = 0;
  const windows = createWindowScheduler({
    now: () => clock, staggerMs: 0, warmupMs: 5_000,
    sample: () => ({ freeBytes: 3e9, totalBytes: 12e9, cpuBusy: 0.1, rendererMemoryBytes, rendererCount }),
  });
  const first = await windows.acquire('facebook', true, () => false, 'p1');
  clock += 6_000;
  rendererCount = 2;
  rendererMemoryBytes = 2 * 900 * 1024 * 1024;
  const second = await windows.acquire('threads', true, () => false, 'p2');
  const thirdPending = windows.acquire('facebook', true, () => false, 'p3');
  let thirdAdmitted = false;
  void thirdPending.then(() => { thirdAdmitted = true; });
  await sleep(20);
  assert.equal(thirdAdmitted, false, 'learned 900 MiB footprint must cap concurrency at 2 on 3 GB free');
  first.release();
  second.release();
  const third = await thirdPending;
  third.release();
});

test('RENDERER_OOM drops capacity to 1, signals excess windows to yield, and recovers after backoff', async () => {
  let clock = 10_000;
  const windows = createWindowScheduler({
    now: () => clock, staggerMs: 0, rampIntervalMs: 8_000,
    sample: () => ({ freeBytes: 12e9, totalBytes: 16e9, cpuBusy: 0.1 }),
  });
  const first = await windows.acquire('facebook', true, () => false, 'p1');
  const second = await windows.acquire('threads', true, () => false, 'p2');
  windows.reportPressure('RENDERER_OOM');
  assert.equal(first.shouldYield(), false);
  assert.equal(second.shouldYield(), true);
  const queued = windows.acquire('facebook', true, () => false, 'p3');
  let admitted = false;
  void queued.then(() => { admitted = true; });
  await sleep(20);
  assert.equal(admitted, false, 'third window must stay blocked while 2 active exceed backoff cap');
  second.release();
  await sleep(20);
  assert.equal(admitted, false, 'only 1 active window allowed during 60s OOM backoff even in ALL mode');
  first.release();
  const third = await queued;
  assert.equal(windows.status().active, 1);
  clock += 61_000;
  const fourth = await windows.acquire('threads', true, () => false, 'p4');
  assert.equal(windows.status().active, 2);
  third.release();
  fourth.release();
});

test('status reports NORMAL instead of SERIAL_MEMORY while parallel windows fill healthy RAM', async () => {
  const windows = createWindowScheduler({
    staggerMs: 0,
    sample: () => ({ freeBytes: 3e9, totalBytes: 12e9, cpuBusy: 0.1 }),
  });
  const leases = await Promise.all([
    windows.acquire('facebook', true, () => false, 'p1'),
    windows.acquire('threads', true, () => false, 'p2'),
    windows.acquire('facebook', true, () => false, 'p3'),
  ]);
  assert.equal(windows.status().active, 3);
  assert.equal(windows.status().admission, 'NORMAL');
  leases.forEach(l => l.release());
});

test('3+ profiles queued sequentially receive strict starvation-free round-robin fairness in SERIAL_MEMORY', async () => {
  const windows = createWindowScheduler({
    staggerMs: 0,
    sample: () => ({ freeBytes: 1532497920, totalBytes: 12674457600, cpuBusy: 0.1 }),
  });
  const admitted: { owner: string; seq: number }[] = [];
  const counts = new Map<string, number>();
  // Replicate exact real-world queueing order: 30 FB-DoKien, 30 Threads, 30 FB-SamNgocDoi.
  const jobs: Promise<void>[] = [];
  for (const [owner, platform] of [
    ['fb-dokien', 'facebook'],
    ['threads-1', 'threads'],
    ['fb-samngocdoi', 'facebook'],
  ] as const) {
    for (let q = 0; q < 30; q++) {
      jobs.push((async () => {
        const lease = await windows.acquire(platform, false, () => false, owner);
        admitted.push({ owner, seq: q });
        counts.set(owner, (counts.get(owner) ?? 0) + 1);
        await sleep(0);
        lease.release();
      })());
    }
  }
  await Promise.all(jobs);
  assert.equal(admitted.length, 90);
  // Check fairness at every checkpoint (after 15, 30, 60, 90 admissions): max - min <= 1.
  for (const checkpoint of [15, 30, 60, 90]) {
    const sliceCounts = new Map<string, number>();
    for (const item of admitted.slice(0, checkpoint)) {
      sliceCounts.set(item.owner, (sliceCounts.get(item.owner) ?? 0) + 1);
    }
    const vals = ['fb-dokien', 'threads-1', 'fb-samngocdoi'].map(o => sliceCounts.get(o) ?? 0);
    assert.ok(Math.max(...vals) - Math.min(...vals) <= 1,
      `starvation detected at checkpoint ${checkpoint}: ${JSON.stringify(vals)}`);
  }
  // Verify FIFO query order is preserved within each owner.
  for (const owner of ['fb-dokien', 'threads-1', 'fb-samngocdoi']) {
    const ownerSeqs = admitted.filter(a => a.owner === owner).map(a => a.seq);
    assert.deepEqual(ownerSeqs, Array.from({ length: 30 }, (_, i) => i));
  }
  assert.equal(windows.status().active, 0);
});

test('parallel NORMAL mode balances active windows across 3+ profiles and keeps search ahead of background comments', async () => {
  const windows = createWindowScheduler({
    staggerMs: 0,
    sample: () => ({ freeBytes: 8e9, totalBytes: 16e9, cpuBusy: 0.75 }),
  });
  // Saturate AUTO limit (2 active windows) so all subsequent acquires queue up together.
  const hold1 = await windows.acquire('facebook', false, () => false, 'fb-1');
  const hold2 = await windows.acquire('threads', false, () => false, 'th-1');
  const order: string[] = [];
  const bg = windows.acquire('facebook', false, () => false, 'fb-1', true).then(l => { order.push('bg-comment'); return l; });
  // Queue 3 searches across 3 different owners (including never-served fb-2 and th-2).
  const s1 = windows.acquire('facebook', false, () => false, 'fb-1').then(l => { order.push('fb-1'); return l; });
  const s2 = windows.acquire('facebook', false, () => false, 'fb-2').then(l => { order.push('fb-2'); return l; });
  const s3 = windows.acquire('threads', false, () => false, 'th-2').then(l => { order.push('th-2'); return l; });
  // Release slots one by one so admission order is strictly deterministic.
  hold1.release();
  await sleep(5);
  hold2.release();
  const [l2, l3] = await Promise.all([s2, s3]);
  l2.release();
  await sleep(5);
  const l1 = await s1;
  l1.release();
  l3.release();
  const lbg = await bg;
  lbg.release();
  // Never-served owners (fb-2, th-2) are admitted before re-serving fb-1, and background comment runs last.
  assert.equal(order[order.length - 1], 'bg-comment');
  assert.ok(order.indexOf('fb-2') < order.indexOf('fb-1'));
  assert.ok(order.indexOf('th-2') < order.indexOf('fb-1'));
  assert.equal(windows.status().active, 0);
});
