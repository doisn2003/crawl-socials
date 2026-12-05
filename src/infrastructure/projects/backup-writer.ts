import { randomUUID } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import type { CsdProject } from '../../shared/projects.js';
import { backupBatches, isSavedProjectFile } from './backup-paths.js';

export interface BackupEntryLike { path: string; category: string; sha256: string; size: number; }
export interface ProjectUpload {
  ownerId: string; deviceId: string; project: CsdProject; revision: number; fingerprint: string;
  sourceDirectory: string; deletedAt: string | null; resultsOnly?: boolean;
}

function* jsonRows(rows: Iterable<Record<string, unknown>>, convert: (row: Record<string, unknown>) => Record<string, unknown>) {
  for (const row of rows) {
    const json = JSON.stringify(convert(row));
    yield { json, size: Buffer.byteLength(json) };
  }
}

/** Apply a revision with the caller's transaction. Only changed blobs are read. */
export async function writeProjectBackup(client: PoolClient, input: ProjectUpload, files: BackupEntryLike[],
  readContent: (file: BackupEntryLike) => Promise<Buffer>, signal?: AbortSignal) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [input.project.id]);
  const existing = await client.query('SELECT owner_id,revision,fingerprint FROM csd_backup.projects WHERE id=$1 FOR UPDATE', [input.project.id]);
  const row = existing.rows[0];
  if (row && row.owner_id !== input.ownerId) throw Error('PROJECT_ACCESS_DENIED');
  if (row?.fingerprint === input.fingerprint) return Number(row.revision);
  if (row && Number(row.revision) !== input.revision) {
    throw Error('PROJECT_BACKUP_CONFLICT');
  }
  if (!row && input.revision !== 0) throw Error('PROJECT_BACKUP_CONFLICT');
  const revision = input.revision + 1;
  await client.query(`INSERT INTO csd_backup.projects(id,owner_id,name,avatar,created_at,updated_at,deleted_at,revision,fingerprint,source_directory,device_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,avatar=excluded.avatar,updated_at=excluded.updated_at,deleted_at=excluded.deleted_at,
      revision=excluded.revision,fingerprint=excluded.fingerprint,source_directory=excluded.source_directory,device_id=excluded.device_id,backed_up_at=now()`,
    [input.project.id,input.ownerId,input.project.name,input.project.avatar,input.project.createdAt,input.project.updatedAt,input.deletedAt,revision,input.fingerprint,input.sourceDirectory,input.deviceId]);
  const manifest = await client.query('SELECT path,sha256 FROM csd_backup.project_files WHERE project_id=$1', [input.project.id]);
  const hashes = new Map(manifest.rows.map(row => [String(row.path), String(row.sha256)]));
  const changedFiles = files.filter(file => hashes.get(file.path) !== file.sha256);
  const paths = new Set(files.map(file => file.path));
  // A results-only backup leaves previously uploaded legacy checkpoints recoverable.
  const removed = [...hashes.keys()].filter(path => !paths.has(path) && (!input.resultsOnly || isSavedProjectFile(path)));
  if (removed.length) {
    await client.query('DELETE FROM csd_backup.project_files WHERE project_id=$1 AND path=ANY($2::text[])', [input.project.id, removed]);
    await client.query('DELETE FROM csd_backup.project_records WHERE project_id=$1 AND record_key=ANY($2::text[])', [input.project.id, removed]);
  }
  if (input.resultsOnly && paths.size) await client.query(
    'DELETE FROM csd_backup.project_records WHERE project_id=$1 AND record_key=ANY($2::text[])', [input.project.id, [...paths]]);
  for (const batch of backupBatches(changedFiles)) {
    signal?.throwIfAborted();
    const blobs: (string | Buffer)[] = [input.project.id], records: string[] = [input.project.id];
    const fileRows: string[] = [], recordRows: string[] = [];
    for (const file of batch) {
      const content = await readContent(file);
      const n = blobs.length;
      blobs.push(file.path, file.category, file.sha256, content);
      fileRows.push(`($1,$${n+1},$${n+2},$${n+3},$${n+4})`);
      if (input.resultsOnly || !file.path.endsWith('.json')) continue;
      let payload: string;
      try { payload = JSON.stringify(JSON.parse(content.toString('utf8'))); } catch { continue; }
      const r = records.length;
      records.push(file.category, file.path, payload);
      recordRows.push(`($1,$${r+1},$${r+2},$${r+3}::jsonb)`);
    }
    await client.query(`INSERT INTO csd_backup.project_files(project_id,path,category,sha256,content) VALUES ${fileRows.join(',')}
      ON CONFLICT(project_id,path) DO UPDATE SET category=excluded.category,sha256=excluded.sha256,content=excluded.content,updated_at=now()`, blobs);
    if (recordRows.length) await client.query(`INSERT INTO csd_backup.project_records(project_id,kind,record_key,payload) VALUES ${recordRows.join(',')}
      ON CONFLICT(project_id,kind,record_key) DO UPDATE SET payload=excluded.payload`, records);
  }
  const canonical = changedFiles.find(file => file.path === 'project-posts.sqlite');
  if (canonical) {
    const sqlite = await import('node:sqlite').catch(() => null);
    if (sqlite) {
      signal?.throwIfAborted();
      const temporary = join(tmpdir(), 'csd-posts-' + randomUUID() + '.sqlite');
      await writeFile(temporary, await readContent(canonical), { mode: 0o600 });
      let database: InstanceType<typeof sqlite.DatabaseSync> | undefined;
      try {
        database = new sqlite.DatabaseSync(temporary, { readOnly: true, allowExtension: false });
        database.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
        await client.query('DELETE FROM csd_backup.project_posts WHERE project_id=$1', [input.project.id]);
        const posts = jsonRows(database.prepare('SELECT * FROM posts').iterate() as Iterable<Record<string, unknown>>, post => ({ ...post,
          payload: JSON.parse(String(post.payload)), assessment: post.assessment ? JSON.parse(String(post.assessment)) : null }));
        for (const batch of backupBatches(posts)) {
          signal?.throwIfAborted();
          await client.query(`INSERT INTO csd_backup.project_posts(project_id,platform,root_id,first_run_id,first_seen_at,last_seen_at,payload,assessment)
          SELECT $1,platform,root_id,first_run_id,first_seen_at,last_seen_at,payload,assessment
          FROM jsonb_to_recordset($2::jsonb) AS p(platform text,root_id text,first_run_id text,first_seen_at timestamptz,last_seen_at timestamptz,payload jsonb,assessment jsonb)`,
            [input.project.id, '[' + batch.map(row => row.json).join(',') + ']']);
        }
        const memberships = jsonRows(database.prepare('SELECT * FROM run_posts').iterate() as Iterable<Record<string, unknown>>, row => ({ ...row,
          previously_collected: row.previously_collected === 1 }));
        for (const batch of backupBatches(memberships)) {
          signal?.throwIfAborted();
          await client.query(`INSERT INTO csd_backup.project_run_posts(project_id,run_id,platform,root_id,previously_collected)
          SELECT $1,run_id,platform,root_id,previously_collected
          FROM jsonb_to_recordset($2::jsonb) AS r(run_id text,platform text,root_id text,previously_collected boolean)`,
            [input.project.id, '[' + batch.map(row => row.json).join(',') + ']']);
        }
      } finally { database?.close(); await rm(temporary, { force: true }); }
    }
  }
  return revision;
}
