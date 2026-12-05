import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { Pool } from 'pg';
import { Worker } from 'node:worker_threads';
import type { CsdProject } from '../../shared/projects.js';
import { PROJECT_SCHEMA_SQL } from './schema.js';
import { backupBatches } from './backup-paths.js';
import { writeProjectBackup, type ProjectUpload } from './backup-writer.js';
import { sha256, type BackupFile, type ProjectSnapshot } from './snapshot.js';
import type { BackupWorkerData, BackupWorkerResult } from './postgres-backup-worker.js';
export { writeProjectBackup, type ProjectUpload };

export interface RemoteProject extends CsdProject {
  ownerId: string; revision: number; fingerprint: string; sourceDirectory: string; deletedAt: string | null;
}
export interface ProjectBackupStore {
  ensureGuest(id: string, secret: string, signal?: AbortSignal): Promise<void>;
  authenticate(input: { username: string; password: string; invite?: string }, register: boolean): Promise<{ id: string; username: string; token: string }>;
  session(token: string, signal?: AbortSignal): Promise<{ id: string; username: string } | null>;
  revoke(token: string): Promise<void>;
  claim(guestId: string, secret: string, userId: string, signal?: AbortSignal): Promise<void>;
  list(ownerId: string, signal?: AbortSignal): Promise<RemoteProject[]>;
  files(ownerId: string, id: string, revision: number): AsyncIterable<BackupFile>;
  upload(input: ProjectUpload, snapshot: ProjectSnapshot, signal?: AbortSignal): Promise<number>;
  close(): Promise<void>;
}

function withSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason instanceof Error ? signal.reason : Error('PROJECT_BACKUP_CANCELLED'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      work.catch(() => {});
      reject(signal.reason instanceof Error ? signal.reason : Error('PROJECT_BACKUP_CANCELLED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export function passwordHash(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}
export function passwordMatches(password: string, encoded: string): boolean {
  const [salt, hash] = encoded.split(':');
  if (!salt || !hash || !/^[a-f0-9]{128}$/.test(hash)) return false;
  return timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(hash, 'hex'));
}

export function createPostgresBackup(databaseUrl: string): ProjectBackupStore {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 10000,
    query_timeout: 15000,
    statement_timeout: 15000,
    keepAlive: true,
  });
  // Network and connection-string failures are translated by the workspace boundary.
  pool.on('error', () => {});
  let migration: Promise<void> | null = null;
  async function migrate(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('csd_backup_schema',0))");
      await client.query(PROJECT_SCHEMA_SQL);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  const ready = () => migration ??= migrate().catch(error => { migration = null; throw error; });
  async function sessionFor(user: { id: string; username: string }) {
    const token = randomBytes(32).toString('hex');
    await pool.query('INSERT INTO csd_backup.sessions(token_hash,user_id) VALUES($1,$2)', [sha256(token), user.id]);
    return { ...user, token };
  }
  return {
    async ensureGuest(id, secret, signal) {
      await withSignal(ready(), signal);
      await withSignal(pool.query('INSERT INTO csd_backup.users(id, guest_secret_hash) VALUES($1,$2) ON CONFLICT(id) DO NOTHING', [id, sha256(secret)]), signal);
      const result = await withSignal(pool.query('SELECT id FROM csd_backup.users WHERE id=$1 AND guest_secret_hash=$2', [id, sha256(secret)]), signal);
      if (result.rowCount !== 1) throw Error('PROJECT_AUTH_FAILED');
    },
    async authenticate(input, register) {
      await ready();
      const username = input.username.trim().normalize('NFC').toLowerCase();
      if (!username || username.length > 200 || !input.password || input.password.length > 1024) throw Error('PROJECT_AUTH_INPUT_INVALID');
      if (register) {
        try {
          const user = { id: randomUUID(), username };
          await pool.query('INSERT INTO csd_backup.users(id,username,password_hash) VALUES($1,$2,$3)', [user.id, username, passwordHash(input.password)]);
          return sessionFor(user);
        } catch (error) { if ((error as { code?: string }).code === '23505') throw Error('PROJECT_USERNAME_EXISTS'); throw error; }
      }
      const result = await pool.query('SELECT id,username,password_hash FROM csd_backup.users WHERE username=$1', [username]);
      const row = result.rows[0] as { id: string; username: string; password_hash: string } | undefined;
      // Equalize the costly hash path for absent users.
      if (!row) { passwordHash(input.password); throw Error('PROJECT_AUTH_FAILED'); }
      if (!passwordMatches(input.password, row.password_hash)) throw Error('PROJECT_AUTH_FAILED');
      return sessionFor({ id: row.id, username: row.username });
    },
    async session(token, signal) {
      await withSignal(ready(), signal);
      const result = await withSignal(pool.query(`SELECT u.id,u.username FROM csd_backup.sessions s JOIN csd_backup.users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.expires_at>now()`, [sha256(token)]), signal);
      return result.rows[0] ?? null;
    },
    async revoke(token) { await ready(); await pool.query('DELETE FROM csd_backup.sessions WHERE token_hash=$1', [sha256(token)]); },
    async claim(guestId, secret, userId, signal) {
      await withSignal(ready(), signal);
      await withSignal(pool.query(`UPDATE csd_backup.projects SET owner_id=$1 WHERE owner_id=$2
        AND EXISTS(SELECT 1 FROM csd_backup.users WHERE id=$2 AND guest_secret_hash=$3)`, [userId, guestId, sha256(secret)]), signal);
    },
    async list(ownerId, signal) {
      await withSignal(ready(), signal);
      const rows = await withSignal(pool.query('SELECT * FROM csd_backup.projects WHERE owner_id=$1 ORDER BY created_at,id', [ownerId]), signal);
      return rows.rows.map(row => ({ id: row.id, name: row.name, avatar: row.avatar, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
        ownerId: row.owner_id, revision: Number(row.revision), fingerprint: row.fingerprint, sourceDirectory: row.source_directory, deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null }));
    },
    async *files(ownerId, id, revision) {
      await ready();
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const project = await client.query('SELECT revision FROM csd_backup.projects WHERE owner_id=$1 AND id=$2', [ownerId,id]);
        if (!project.rows[0] || Number(project.rows[0].revision) !== revision) throw Error('PROJECT_BACKUP_CONFLICT');
        const { rows } = await client.query<{ path: string; size: number }>(
          'SELECT path,octet_length(content) AS size FROM csd_backup.project_files WHERE project_id=$1 ORDER BY path', [id]);
        for (const batch of backupBatches(rows)) {
          const blobs = await client.query<BackupFile>(`SELECT path,category,sha256,content FROM csd_backup.project_files
            WHERE project_id=$1 AND path=ANY($2::text[]) ORDER BY path`, [id, batch.map(file => file.path)]);
          yield* blobs.rows;
        }
      } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
    },
    async upload(input, snapshot, signal) {
      await ready();
      return uploadInWorker({ databaseUrl, input, snapshot }, signal);
    },
    async close() { await pool.end(); },
  };
}

async function uploadInWorker(data: BackupWorkerData, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./postgres-backup-worker.js', import.meta.url), { workerData: data });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    worker.postMessage('cancel');
    deadline = setTimeout(() => void worker.terminate(), 5000);
  };
  try {
    return await new Promise<number>((resolve, reject) => {
      worker.once('message', (result: BackupWorkerResult) => {
        if ('error' in result) reject(Error(result.error)); else resolve(result.revision);
      });
      worker.once('error', () => reject(Error('PROJECT_BACKUP_WORKER_FAILED')));
      worker.once('exit', () => reject(signal?.aborted ? signal.reason : Error('PROJECT_BACKUP_WORKER_EXITED')));
      signal?.addEventListener('abort', cancel, { once: true });
    });
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(deadline);
    await worker.terminate();
  }
}
