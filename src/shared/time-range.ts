export const COLLECTION_TIME_RANGES = ['1W', '1M', '3M', '6M', '12M', '24M', 'ALL'] as const;
export type CollectionTimeRange = typeof COLLECTION_TIME_RANGES[number];
export const DEFAULT_TIME_RANGE: CollectionTimeRange = 'ALL';

export interface TimeRangeOption {
  value: CollectionTimeRange;
  index: number;
  label: string;
  shortLabel: string;
  days?: number;
  months?: number;
}

export const TIME_RANGE_OPTIONS: readonly TimeRangeOption[] = [
  { value: '1W', index: 0, label: '1 tuần gần đây', shortLabel: '1 tuần', days: 7 },
  { value: '1M', index: 1, label: '1 tháng gần đây', shortLabel: '1 tháng', months: 1 },
  { value: '3M', index: 2, label: '3 tháng gần đây', shortLabel: '3 tháng', months: 3 },
  { value: '6M', index: 3, label: '6 tháng gần đây', shortLabel: '6 tháng', months: 6 },
  { value: '12M', index: 4, label: '12 tháng gần đây', shortLabel: '12 tháng', months: 12 },
  { value: '24M', index: 5, label: '24 tháng gần đây', shortLabel: '24 tháng', months: 24 },
  { value: 'ALL', index: 6, label: 'Vô tận thời gian', shortLabel: 'Vô tận' },
];

export interface TimeRangeWindow {
  after: string;
  before: string;
}

export function isCollectionTimeRange(value: unknown): value is CollectionTimeRange {
  return typeof value === 'string' && COLLECTION_TIME_RANGES.includes(value as CollectionTimeRange);
}

export function timeRangeIndex(range?: CollectionTimeRange): number {
  const index = COLLECTION_TIME_RANGES.indexOf(range ?? DEFAULT_TIME_RANGE);
  return index >= 0 ? index : COLLECTION_TIME_RANGES.length - 1;
}

export function timeRangeAtIndex(index: number): CollectionTimeRange {
  const clamped = Math.max(0, Math.min(COLLECTION_TIME_RANGES.length - 1, Math.round(index)));
  return COLLECTION_TIME_RANGES[clamped] ?? DEFAULT_TIME_RANGE;
}

export function timeRangeOption(range?: CollectionTimeRange): TimeRangeOption {
  return TIME_RANGE_OPTIONS[timeRangeIndex(range)]!;
}

function subtractLocalMonths(date: Date, months: number): Date {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const totalMonths = year * 12 + month - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
  return new Date(targetYear, targetMonth, Math.min(day, lastDay), 0, 0, 0, 0);
}

export function resolveTimeRangeWindow(range: CollectionTimeRange | undefined, now = new Date()): TimeRangeWindow | null {
  if (!range || range === 'ALL') return null;
  const option = timeRangeOption(range);
  let start: Date;
  if (option.days !== undefined) {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - option.days, 0, 0, 0, 0);
  } else if (option.months !== undefined) {
    start = subtractLocalMonths(now, option.months);
  } else {
    return null;
  }
  return { after: start.toISOString(), before: now.toISOString() };
}

export function isWithinTimeRange(
  publishedAt: string | null | undefined,
  window: { after?: string | null; before?: string | null } | null | undefined,
): boolean {
  if (!window || (!window.after && !window.before)) return true;
  // Keep posts whose publication timestamp is absent or unparseable.
  if (!publishedAt || typeof publishedAt !== 'string') return true;
  const ts = Date.parse(publishedAt);
  if (!Number.isFinite(ts)) return true;
  if (window.after) {
    const afterTs = Date.parse(window.after);
    if (Number.isFinite(afterTs) && ts < afterTs) return false;
  }
  if (window.before) {
    const beforeTs = Date.parse(window.before);
    if (Number.isFinite(beforeTs) && ts > beforeTs) return false;
  }
  return true;
}

function formatLocalDate(date: Date): string {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export function formatTimeRangePreview(range: CollectionTimeRange, now = new Date()): string {
  const option = timeRangeOption(range);
  const window = resolveTimeRangeWindow(range, now);
  if (!window) return `${option.label} · Không giới hạn ngày đăng`;
  return `${option.label} · ${formatLocalDate(new Date(window.after))} – ${formatLocalDate(now)}`;
}
