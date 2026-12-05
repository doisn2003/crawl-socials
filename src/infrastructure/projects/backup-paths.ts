const projectFiles = new Set(['user-config.json', 'user-config.json.v1.backup', 'latest-run.json']);
const runFiles = new Set(['run-state.json', 'opportunity-config.json', 'results.json', 'opportunity-results.json']);
const runConfiguration = new Set(['campaign.json', 'filter-recipe.json', 'active-evaluation.json']);
const runId = /^crawl-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function isSavedProjectFile(path: string): boolean {
  if (projectFiles.has(path)) return true;
  const parts = path.split('/');
  if (parts[0] === 'filter-presets') return parts.length === 3 && parts[2]!.endsWith('.json');
  return parts[0] === 'collections' && runId.test(parts[1] ?? '') && (parts.length === 3 && runFiles.has(parts[2]!)
    || parts.length === 4 && parts[2] === 'opportunity' && runConfiguration.has(parts[3]!));
}

export function* backupBatches<T extends { size: number }>(entries: Iterable<T>): Generator<T[]> {
  let batch: T[] = [], size = 0;
  for (const entry of entries) {
    if (batch.length && (batch.length >= 64 || size + entry.size > 8 * 1024 * 1024)) {
      yield batch;
      batch = []; size = 0;
    }
    batch.push(entry); size += entry.size;
  }
  if (batch.length) yield batch;
}
