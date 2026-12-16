import { cpus, freemem, totalmem } from 'node:os';
import type { CollectionResources } from '../shared/collection-resources.js';

export interface ResourceSample {
  freeBytes: number;
  totalBytes: number;
  cpuBusy: number;
  rendererMemoryBytes?: number;
  rendererCount?: number;
}
export type PressureKind = 'RENDERER_OOM' | 'RENDERER_CRASHED' | 'MEMORY_PRESSURE';

const OS_HEADROOM = 512 * 1024 * 1024, WINDOW_ALLOWANCE = 384 * 1024 * 1024;
const PARALLEL_BASE_ALLOWANCE = 448 * 1024 * 1024, MAX_LEARNED_ALLOWANCE = 1024 * 1024 * 1024;
const MAX_WINDOWS = 20;
let previousCpu: { idle: number; total: number } | null = null;
export function sampleResources(): ResourceSample {
  const current = cpus().reduce((sum, cpu) => ({ idle: sum.idle + cpu.times.idle, total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0) }), { idle: 0, total: 0 });
  const busy = previousCpu && current.total > previousCpu.total ? 1 - (current.idle - previousCpu.idle) / (current.total - previousCpu.total) : 0;
  previousCpu = current; return { freeBytes: freemem(), totalBytes: totalmem(), cpuBusy: Math.max(0, Math.min(1, busy)) };
}
/** One FIFO admission pool across every platform. Resources limit active windows, never task coverage. */
export function createWindowScheduler(options: {
  sample?: () => ResourceSample; staggerMs?: number; now?: () => number;
  maxIdleWaitMs?: number; warmupMs?: number; rampIntervalMs?: number;
} = {}) {
  const now = options.now ?? Date.now;
  let sample = options.sample ?? sampleResources;
  const maxIdleWaitMs = options.maxIdleWaitMs ?? 60_000;
  const warmupMs = options.warmupMs ?? 15_000;
  const rampIntervalMs = options.rampIntervalMs ?? 8_000;
  if (!Number.isFinite(maxIdleWaitMs) || maxIdleWaitMs < 1) throw Error('RESOURCE_WAIT_LIMIT_INVALID');
  let limit = 2, lastSample = -Infinity, lastRamp = now(), nextStart = 0, lastPlatform = '', sequence = 0;
  let pressureSince: number | null = null, memoryWaitSince: number | null = null, backoffUntil: number | null = null;
  let learnedWindowBytes = 0;
  let metrics = sample(), timer: ReturnType<typeof setTimeout> | undefined;
  type LeaseEntry = { owner: string; admittedAt: number; baselineFree: number; allowance: number };
  const active = new Map<number, LeaseEntry>();
  const ownerLastAdmitted = new Map<string, number>();
  const activeForOwner = (owner: string): number => {
    let count = 0;
    for (const lease of active.values()) if (lease.owner === owner) count++;
    return count;
  };
  type Waiter = { platform: string; owner: string; all: boolean; background: boolean; stopped: () => boolean; resolve: (lease: { release(): void; shouldYield(): boolean }) => void; reject: (e: Error) => void };
  const queue: Waiter[] = [];

  const hardwareCap = () => Math.max(1, Math.min(MAX_WINDOWS, Math.floor(Math.max(0, metrics.totalBytes - OS_HEADROOM) / (768 * 1024 * 1024))));
  const effectiveParallelAllowance = () => Math.max(PARALLEL_BASE_ALLOWANCE, learnedWindowBytes);

  function effectiveFreeBytes(): number {
    const current = now();
    let totalReserved = 0, maxBaseline = 0;
    for (const lease of active.values()) {
      if (current - lease.admittedAt < warmupMs) {
        totalReserved += lease.allowance;
        if (lease.baselineFree > maxBaseline) maxBaseline = lease.baselineFree;
      }
    }
    if (!totalReserved) return metrics.freeBytes;
    const observedDrop = Math.max(0, maxBaseline - metrics.freeBytes);
    const unaccounted = Math.max(0, totalReserved - observedDrop);
    return Math.max(0, metrics.freeBytes - unaccounted);
  }

  function refresh() {
    if (now() - lastSample < 1000) return;
    lastSample = now(); metrics = sample();
    const current = now();
    if (metrics.rendererMemoryBytes && metrics.rendererMemoryBytes > 0 && metrics.rendererCount && metrics.rendererCount > 0) {
      let hasWarmed = false;
      for (const lease of active.values()) {
        if (current - lease.admittedAt >= warmupMs) { hasWarmed = true; break; }
      }
      if (hasWarmed) {
        const measured = Math.max(WINDOW_ALLOWANCE, Math.min(MAX_LEARNED_ALLOWANCE, metrics.rendererMemoryBytes / metrics.rendererCount));
        learnedWindowBytes = learnedWindowBytes ? Math.round(learnedWindowBytes * 0.7 + measured * 0.3) : Math.round(measured);
      }
    }
    const cap = hardwareCap();
    const pressure = metrics.freeBytes / metrics.totalBytes < 0.12 || metrics.cpuBusy > 0.88;
    pressureSince = pressure ? pressureSince ?? current : null;
    if (metrics.freeBytes < OS_HEADROOM) limit = 0;
    else if (pressure && pressureSince !== null && current - pressureSince >= 3000) limit = Math.max(1, Math.floor(limit / 2));
    else if ((backoffUntil === null || current >= backoffUntil) && metrics.freeBytes / metrics.totalBytes > 0.22 && metrics.cpuBusy < 0.70 && current - lastRamp >= rampIntervalMs) {
      limit = Math.min(cap, Math.max(2, limit + 1));
      lastRamp = current;
    } else limit = Math.max(1, Math.min(cap, limit)); // A past critical-memory sample must not latch admission at zero.
  }

  const memorySlots = () => Math.max(0, Math.floor((effectiveFreeBytes() - Math.max(OS_HEADROOM, metrics.totalBytes * 0.12)) / effectiveParallelAllowance()));

  function capacity(all: boolean) {
    refresh();
    // The percentage reserve controls parallelism, not whether work may ever start.
    // Permit ONE window with absolute OS headroom + its loading allowance. Never
    // use this fallback to open a second window, including in ALL/FAST mode.
    const serialFloor = metrics.freeBytes >= OS_HEADROOM + WINDOW_ALLOWANCE ? 1 : 0;
    const cap = hardwareCap();
    const inBackoff = backoffUntil !== null && now() < backoffUntil;
    const maxByPolicy = all && !inBackoff && metrics.cpuBusy < 0.88 && metrics.freeBytes / metrics.totalBytes >= 0.12 ? cap : limit;
    return Math.min(cap, Math.max(active.size + memorySlots(), serialFloor), maxByPolicy);
  }

  function drain() {
    if (timer) clearTimeout(timer); timer = undefined;
    refresh();
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.stopped()) queue.splice(i, 1)[0]!.reject(Error('USER_STOP'));
    const idleMemoryWait = queue.length > 0 && active.size === 0 && metrics.freeBytes < OS_HEADROOM + WINDOW_ALLOWANCE;
    memoryWaitSince = idleMemoryWait ? memoryWaitSince ?? now() : null;
    if (memoryWaitSince !== null && now() - memoryWaitSince >= maxIdleWaitMs) {
      for (const waiter of queue.splice(0)) waiter.reject(Error('RESOURCE_MEMORY_WAIT'));
      memoryWaitSince = null;
      return;
    }
    while (queue.length) {
      const background = queue.every(waiter => waiter.background);
      // Fair per-owner scheduling: preserve FIFO order within each owner while selecting
      // the owner with fewest active windows, then longest wait since last admission (LRU),
      // breaking ties by alternating platforms. Prevents starvation with 3+ profiles.
      const seenOwners = new Set<string>();
      let index = -1;
      let bestActive = Infinity;
      let bestSeq = Infinity;
      let bestSamePlatform = 1;
      for (let i = 0; i < queue.length; i++) {
        const candidate = queue[i]!;
        if (candidate.background !== background || seenOwners.has(candidate.owner)) continue;
        seenOwners.add(candidate.owner);
        const ownerActive = activeForOwner(candidate.owner);
        const ownerSeq = ownerLastAdmitted.get(candidate.owner) ?? 0;
        const samePlatform = candidate.platform === lastPlatform ? 1 : 0;
        if (
          ownerActive < bestActive ||
          (ownerActive === bestActive && ownerSeq < bestSeq) ||
          (ownerActive === bestActive && ownerSeq === bestSeq && samePlatform < bestSamePlatform)
        ) {
          index = i;
          bestActive = ownerActive;
          bestSeq = ownerSeq;
          bestSamePlatform = samePlatform;
        }
      }
      if (index < 0) break;
      const w = queue[index]!;
      if (active.size >= capacity(w.all) || now() < nextStart) break;
      queue.splice(index, 1); const id = ++sequence;
      active.set(id, { owner: w.owner, admittedAt: now(), baselineFree: metrics.freeBytes, allowance: effectiveParallelAllowance() });
      ownerLastAdmitted.set(w.owner, id);
      lastPlatform = w.platform;
      nextStart = now() + (options.staggerMs ?? 1_500);
      let released = false;
      w.resolve({ release() { if (!released) { released = true; active.delete(id); drain(); } },
        shouldYield() {
          const slots = capacity(w.all);
          // CPU bursts during page load must not tear down ALL windows and trigger
          // another expensive reload. Pressure limits new admissions; already open
          // per-query windows finish their bounded slice unless memory is critical or OOM backoff is active.
          if (metrics.freeBytes < OS_HEADROOM) return true;
          const activeIndex = [...active.keys()].indexOf(id);
          if (backoffUntil !== null && now() < backoffUntil && activeIndex >= limit) return true;
          // One loading CPU spike stops admissions, not healthy loaded windows.
          return pressureSince !== null && now() - pressureSince >= 5000 && activeIndex >= slots;
        } });
    }
    if (queue.length) timer = setTimeout(drain, 100);
  }

  return {
    acquire(platform: string, all: boolean, stopped: () => boolean, profileId?: string, background = false) {
      return new Promise<{ release(): void; shouldYield(): boolean }>((resolve, reject) => { queue.push({ platform, owner: profileId ?? platform, all, background, stopped, resolve, reject }); drain(); });
    },
    reportPressure(kind: PressureKind) {
      const current = now();
      if (kind === 'RENDERER_OOM') {
        limit = 1;
        backoffUntil = current + 60_000;
        learnedWindowBytes = Math.min(MAX_LEARNED_ALLOWANCE, Math.max(effectiveParallelAllowance(), learnedWindowBytes) + 128 * 1024 * 1024);
      } else {
        limit = Math.max(1, Math.floor(Math.min(limit, active.size || 2) / 2));
        backoffUntil = current + 20_000;
      }
      pressureSince = pressureSince ?? current;
      drain();
    },
    configureSampler(next: () => ResourceSample) {
      sample = next;
      lastSample = -Infinity;
      refresh();
    },
    status: (): CollectionResources => {
      refresh();
      const totalReservedSlots = active.size + memorySlots();
      return { active: active.size, queued: queue.length, automaticLimit: limit,
        activeProfiles: new Set([...active.values()].map(lease => lease.owner)).size,
        pressureSince, ...metrics, sampledAt: lastSample,
        admission: metrics.freeBytes < OS_HEADROOM + WINDOW_ALLOWANCE ? 'WAITING_MEMORY' : totalReservedSlots <= 1 ? 'SERIAL_MEMORY' : 'NORMAL',
        memoryWaitMs: memoryWaitSince === null ? 0 : Math.max(0, now() - memoryWaitSince) };
    },
  };
}
export const sharedWindows = createWindowScheduler();
