import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, createUserConfigStore } from '../infrastructure/config/user-config.js';
import { throughput } from '../shared/throughput.js';
import { DEFAULT_TIME_RANGE, resolveTimeRangeWindow } from '../shared/time-range.js';
import { displayProfileLabel, isBrowserProfileId } from '../domain/browser-profile.js';
import type { BrowserProfile } from '../domain/browser-profile.js';
import type { Account, OpportunityConfig, OpportunityCounts, OpportunityProgress, Platform, ProductionState, RetainedSourceCatalog, RunState, UserConfig } from '../shared/production-api.js';
import { ProjectPostStore } from '../infrastructure/storage/project-post-store.js';
import { createOpportunityPipeline } from './opportunity-pipeline.js';
import type { ConversationCollectInput, OpportunityPipeline, ReplyRootResolveInput, ReplyRootResolveReceipt } from './opportunity-pipeline.js';
import type { WebContents } from 'electron';
import type { ManagedScope } from '../shared/managed.js';
import { prepareDiscoveryAttempt } from './discovery-attempt.js';
import { readActiveEvaluation } from './evaluation-upgrade.js';
import type { ActiveEvaluation } from './evaluation-upgrade.js';
import { contentHash } from '../domain/conversation.js';
import { applyPreset, CampaignDraftPreparationError, listPresets, markDraftStarted, prepareDraft, readDraft, readDraftCost,
  resolveDraftForStart, savePreset, updateDraft } from './campaign-drafts.js';
import type { ResolvedCampaignDraft } from './campaign-drafts.js';
import { prepareSemanticDraft, continueSemanticDraft, readDialogue } from './campaign-drafts.js';
import type { ContinueCampaignRequest } from '../shared/semantic-intent.js';
import type { ApplyCampaignPresetRequest, CampaignDraftReference, SaveCampaignPresetRequest, UpdateCampaignDraftRequest } from '../shared/campaign-drafts.js';
import { listRetainedSources as catalogRetainedSources } from './retained-source-catalog.js';
import { listRegisteredRetainedSourceRoots, registerRetainedSourceRoot, resolveRetainedSourceRoot } from './retained-source-roots.js';
import { importRetainedData, prepareRetainedImport, readRetainedImport } from './retained-data-service.js';
import type { RetainedImportState } from './retained-data-service.js';
import type { CoverageExpansionRequest } from './coverage-queries.js';
import { presentSavedAssessmentExport, restoreAssessmentProgress } from './saved-assessment-progress.js';
import { discardCompletedRunWork } from '../infrastructure/projects/compact-project.js';
import { distributeProfileQueries, validateQueryDistributionPreferences, type QueryDistributionPreferences } from '../domain/query-distribution.js';

export interface ProductionHost {
  list(): Promise<(BrowserProfile & { open: boolean; persistenceError: string | null })[]>;
  sessionStatus(id: string): Promise<boolean>;
  create(label: string, platform: Platform): Promise<BrowserProfile>;
  openLogin(id: string): Promise<void>;
  removeProfile?(id: string): Promise<void>;
}
export interface CollectorInput {
  platform: Platform; profileId: string; config: Record<string, unknown>;
  shouldStop(): boolean;
  collectionLimitReason?(): string | null;
  onProgress(value: { total?: number; event?: string; query?: string; replaying?: boolean; workers?: import('../shared/production-api.js').PlatformRun['workers']; resources?: import('../shared/collection-resources.js').CollectionResources }): void;
  resume?: boolean;
  /** Only deliberate recovery after a cooldown may reset a stalled native search. */
  recoverStalled?: boolean;
  onRecords?(rows: Record<string, unknown>[], provenance: Record<string, unknown>): Promise<void>;
  admitRecords?(rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
  onQueryEnd?(value: { window: WebContents; platform: Platform; query?: string; shouldStop(): boolean }): Promise<void>;
  beforeNextPage?(): Promise<void>;
  expandQueries?(request?: CoverageExpansionRequest): Promise<string[]>;
  queryPriority?(query: string): number;
  /** Extend the current loaded query only while admission/fairness permits it. */
  continueQuerySlice?(): boolean;
}
export interface CollectorReceipt { stop_reason: string; summary: { unique: number }; session_flush?: string; }
type Row = Record<string, unknown>;
const active = (run: RunState | null) => run?.state === 'RUNNING' || run?.state === 'STOPPING' || run?.opportunity?.watchActive === true || run?.opportunity?.assessmentActive === true;
const platformValue = (value: unknown): value is Platform => value === 'facebook' || value === 'threads';
const code = (error: unknown) => error instanceof Error && /^[A-Z][A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'COLLECTION_FAILED';
const storageStopped = (reason: string | null | undefined): boolean => typeof reason === 'string' && reason.startsWith('STORAGE_');

export function createProductionService(input: {
  directory: string; version: string; host: ProductionHost;
  spendingStatus?(): NonNullable<ProductionState['spending']>;
  spendingLimits?(): NonNullable<UserConfig['spendLimits']>;
  collect(value: CollectorInput): Promise<CollectorReceipt>;
  collectConversation?(value: ConversationCollectInput): Promise<unknown>;
  resolveThreadsReplyRoot?(value: ReplyRootResolveInput): Promise<ReplyRootResolveReceipt>;
  createOpportunity?: typeof createOpportunityPipeline;
  prepareCampaignDraft?: typeof prepareSemanticDraft;
  continueCampaignDraft?: typeof continueSemanticDraft;
  importRetainedData?: typeof importRetainedData;
  withConversationWindow?(profileId: string, work: (window: WebContents) => Promise<void>): Promise<void>;
  withKeywordCommentWindow?(profileId: string, platform: Platform, shouldStop: () => boolean, work: (window: WebContents) => Promise<void>): Promise<void>;
  watchAfterDiscovery?: boolean;
  compactCompletedRuns?: boolean;
  access?: {
    begin(value: { runId: string; scope: ManagedScope; budgetUsd: number }): Promise<void>;
    reason(): string | null;
    admit(platform: Platform, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
    end(): Promise<void>;
  };
}) {
  const configStore = createUserConfigStore(input.directory), latestFile = join(input.directory, 'latest-run.json');
  const activeDraftFile = join(input.directory, 'active-campaign-draft.json');
  type ActiveDraftPointer = { schemaVersion: 1; state: 'READY' | 'CLARIFYING' | 'FAILED' | 'PREPARING'; runId: string; configHash: string; errorCode?: string };
  function readDraftPointer(): ActiveDraftPointer | null {
    if (!existsSync(activeDraftFile)) return null;
    const pointer = JSON.parse(readFileSync(activeDraftFile, 'utf8')) as ActiveDraftPointer | { schemaVersion: 1; state: 'EMPTY' };
    if (pointer.state === 'EMPTY') { if (pointer.schemaVersion !== 1) throw Error('CAMPAIGN_DRAFT_STATE_INVALID'); return null; }
    if (pointer.schemaVersion !== 1 || !['READY', 'CLARIFYING', 'FAILED', 'PREPARING'].includes(pointer.state) || !/^crawl-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(pointer.runId)
      || !/^[0-9a-f]{64}$/u.test(pointer.configHash) || (pointer.state === 'FAILED' && (typeof pointer.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{1,100}$/u.test(pointer.errorCode)))) throw Error('CAMPAIGN_DRAFT_STATE_INVALID');
    return pointer;
  }
  function campaignState(): Pick<ProductionState, 'campaignDraft' | 'campaignDialogue' | 'campaignDraftPreparing' | 'campaignDraftError' | 'campaignPresets'> {
    const pointer = readDraftPointer(), presets = listPresets({ directory: input.directory });
    const draft = pointer?.state === 'READY' ? readDraft({ directory: input.directory, runId: pointer.runId }) : null;
    const dialogue = pointer && (pointer.state === 'CLARIFYING' || (pointer.state === 'READY' && draft?.status === 'DRAFT'))
      ? readDialogue({ directory: input.directory, runId: pointer.runId }) : null;
    return { ...(dialogue ? { campaignDialogue: dialogue } : {}), ...(presets.length ? { campaignPresets: presets } : {}), ...(pointer?.state === 'READY'
      ? draft?.status === 'DRAFT' ? { campaignDraft: draft } : {}
      : pointer?.state === 'PREPARING' && preparingDraft ? { campaignDraftPreparing: { runId: pointer.runId, cost: readDraftCost({ directory: input.directory, runId: pointer.runId }) } }
      : pointer?.state === 'FAILED' || pointer?.state === 'PREPARING' ? { campaignDraftError: {
        code: pointer.state === 'PREPARING' ? 'DRAFT_PREPARATION_INTERRUPTED' : pointer.errorCode!, runId: pointer.runId,
        cost: readDraftCost({ directory: input.directory, runId: pointer.runId }) } } : {}) };
  }
  let run: RunState | null = null, starting = false, preparingDraft = false, stopped = false, executing = false, work: Promise<void> | null = null;
  const shouldStop = () => stopped || !!input.access?.reason();
  function recordAccessStop(current: RunState) {
    const reason = input.access?.reason();
    if (!reason) return;
    current.state = 'STOPPED';
    for (const platform of current.platforms) { platform.state = 'STOPPED'; platform.reason = reason; }
    if (current.opportunity) current.opportunity.lastError = reason;
  }
  let pipeline: OpportunityPipeline | null = null;
  type OpportunityExport = Awaited<ReturnType<OpportunityPipeline['results']>> & { retained_input?: unknown };
  const exports = new WeakMap<OpportunityPipeline, Promise<OpportunityExport>>();
  let closingPipeline: Promise<void> | null = null;
  function assertActiveExport(outputDirectory: string, exported: unknown): ActiveEvaluation | null {
    const evaluation = readActiveEvaluation(join(outputDirectory, 'opportunity'));
    if (!evaluation) return null;
    const value = exported && typeof exported === 'object' ? exported as { campaign?: unknown; conversations?: Array<{ decision?: Record<string, unknown> }> } : null;
    if (evaluation.state !== 'READY_FOR_VERIFICATION' || !value?.campaign || contentHash(value.campaign) !== contentHash(evaluation.campaign) ||
      !Array.isArray(value.conversations) || value.conversations.some(({ decision }) => !decision || decision.campaign_id !== evaluation.context.campaign_id ||
        decision.campaign_version !== evaluation.context.campaign_version || decision.filter_version !== evaluation.context.filter_version)) throw Error('RESULTS_STALE_EVALUATION_CONTEXT');
    return evaluation;
  }
  function cachedOpportunity(current: RunState): unknown {
    const file = join(current.outputDirectory, 'opportunity-results.json');
    const exported: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    assertActiveExport(current.outputDirectory, exported);
    return presentSavedAssessmentExport(exported, current.opportunity);
  }
  function pendingEvaluationProgress(current: RunState, error: string): OpportunityProgress {
    const previous = current.opportunity;
    const pending = (value?: OpportunityCounts): OpportunityCounts => ({ raw: value?.raw ?? 0, comments: value?.comments ?? 0,
      suitable: 0, notYet: 0, unrelated: 0, pending: value?.raw ?? 0, failed: 0 });
    return { campaignId: previous?.campaignId ?? '', totalTarget: previous?.totalTarget ?? current.minimumPosts,
      threadsShare: previous?.threadsShare ?? 0.8, counts: pending(previous?.counts),
      byPlatform: { facebook: pending(previous?.byPlatform.facebook), threads: pending(previous?.byPlatform.threads) },
      costUsd: previous?.costUsd ?? 0, costUpperUsd: previous?.costUpperUsd ?? 0, usageUnknown: previous?.usageUnknown ?? 0,
      budgetUsd: previous?.budgetUsd ?? 0, phase: 'EVALUATION_REFRESH_REQUIRED', lastError: error, preview: [], watchActive: false, watchPending: 0, watchNextAt: null };
  }
  function presentedRun(): RunState | null {
    if (!run) return null;
    const value = structuredClone(run);
    if (!active(run) && savedResultsOnly(run)) value.resultsOnly = true;
    if (pipeline && value.opportunity) value.opportunity.modelScheduling = pipeline.progress().modelScheduling;
    if (!existsSync(join(run.outputDirectory, 'opportunity', 'active-evaluation.json'))) return value;
    try {
      if (pipeline) {
        assertActiveExport(run.outputDirectory, { campaign: pipeline.campaign, conversations: [] });
        value.opportunity = pipeline.progress();
      } else {
        const exported = cachedOpportunity(run) as { progress?: OpportunityProgress };
        if (!exported?.progress) throw Error('RESULTS_STALE_EVALUATION_CONTEXT');
        value.opportunity = structuredClone(exported.progress);
      }
    } catch (error) {
      value.opportunity = pendingEvaluationProgress(value, code(error)); value.preview = [];
      if (value.state === 'COMPLETED') value.state = 'STOPPED';
      for (const platform of value.platforms) if (platform.state === 'COMPLETED') { platform.state = 'STOPPED'; platform.reason = 'EVALUATION_REFRESH_REQUIRED'; }
    }
    if (value.state === 'COMPLETED' && value.opportunity && (value.opportunity.targetCount ?? value.opportunity.counts.suitable) < value.opportunity.totalTarget) value.state = 'STOPPED';
    return value;
  }
  // Serialize capture + publication, so an older slow export cannot overwrite the final one.
  function exportPipeline(target: OpportunityPipeline, outputDirectory: string): Promise<OpportunityExport> {
    const task = (exports.get(target) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const exported: OpportunityExport = await target.results();
      if (run?.mode === 'RETAINED' && run.id === target.campaign.campaign_id) {
        exported.retained_input = (await readRetainedImport({ dataDirectory: input.directory, targetRunId: run.id })).exportMetadata;
      }
      assertActiveExport(outputDirectory, exported);
      atomicJson(join(outputDirectory, 'opportunity-results.json'), exported, 0);
      return exported;
    });
    exports.set(target, task);
    const clear = () => { if (exports.get(target) === task) exports.delete(target); };
    void task.then(clear, clear);
    return task;
  }
  function closePipeline(): Promise<void> {
    const target = pipeline;
    if (!target) return closingPipeline ?? Promise.resolve();
    pipeline = null; // New exports cannot acquire a pipeline that is retiring.
    const previous = closingPipeline;
    const task = (async () => {
      await previous?.catch(() => {});
      await exports.get(target)?.catch(() => {});
      await target.close();
    })();
    closingPipeline = task;
    const clear = () => { if (closingPipeline === task) closingPipeline = null; };
    void task.then(clear, clear);
    return task;
  }
  const blockedProfiles = new Set<string>();
  function readDiscoveryExclusions(outputDirectory: string): { excludedRootKeys?: string[] } {
    const file = join(outputDirectory, 'discovery-parent.json');
    if (!existsSync(file)) return {};
    const record = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion: number; excludedRootKeys: unknown };
    if (record.schemaVersion !== 1 || !Array.isArray(record.excludedRootKeys) || record.excludedRootKeys.length > 100000
      || record.excludedRootKeys.some(key => typeof key !== 'string' || !/^(facebook|threads):[^\s:]{1,200}$/u.test(key))) throw Error('DISCOVERY_EXCLUSIONS_INVALID');
    return { excludedRootKeys: record.excludedRootKeys as string[] };
  }
  const saveRun = () => { if (run) { atomicJson(join(run.outputDirectory, 'run-state.json'), run); atomicJson(latestFile, run); } };
  if (existsSync(latestFile)) {
    const saved = JSON.parse(readFileSync(latestFile, 'utf8')) as RunState;
    if (!/^crawl-[0-9a-f-]{36}$/.test(saved.id) || saved.outputDirectory !== join(input.directory, 'collections', saved.id) ||
        !Array.isArray(saved.platforms) || saved.platforms.length > 50 || saved.platforms.some(p => !platformValue(p.platform)
          || (saved.mode === 'RETAINED' ? p.profileId !== null : !isBrowserProfileId(p.profileId)))
        || (saved.collectionLayout !== undefined && saved.collectionLayout !== 'PROFILE_QUERY_V2')
        || (saved.mode !== 'RETAINED' && new Set(saved.platforms.map(p => p.profileId)).size !== saved.platforms.length)
        || (saved.mode !== undefined && saved.mode !== 'DISCOVERY' && saved.mode !== 'RETAINED')
        || (saved.mode === 'RETAINED' && (!saved.retained || !/^crawl-[0-9a-f-]{36}$/u.test(saved.retained.sourceRunId)
          || !/^[0-9a-f]{64}$/u.test(saved.retained.inputHash)))) throw Error('RUN_STATE_INVALID');
    run = saved;
    if (active(run)) {
      run.state = 'INTERRUPTED'; run.finishedAt = new Date().toISOString();
      if (run.opportunity) { run.opportunity.watchActive = false; run.opportunity.assessmentActive = false; run.opportunity.phase = 'PAUSED'; }
      if (run.retained?.status === 'IMPORTING') run.retained.status = 'PAUSED';
      for (const item of run.platforms) if (item.state === 'RUNNING' || item.state === 'QUEUED') { item.state = 'STOPPED'; item.reason = 'APP_INTERRUPTED'; }
      if (!savedResultsOnly(run)) rebuildResults();
      saveRun();
    }
    restoreAssessmentProgress(run);
  }
  function accountDirectory(current: RunState, item: RunState['platforms'][number]): string {
    return current.collectionLayout === 'PROFILE_QUERY_V2' && item.profileId
      ? join(current.outputDirectory, item.platform, 'profiles', item.profileId) : join(current.outputDirectory, item.platform);
  }
  function savedResultsOnly(current: RunState): boolean {
    return !existsSync(join(current.outputDirectory, 'opportunity', 'store'))
      && !(current.mode === 'RETAINED' && existsSync(join(current.outputDirectory, 'opportunity', 'retained-import.json')))
      && !current.platforms.some(item => existsSync(accountDirectory(current, item)));
  }
  function exportRows(current: RunState): Record<Platform, Row[]> {
    const result = join(current.outputDirectory, 'results.json');
    if (current === run && !active(current) && existsSync(result)) {
      const saved = JSON.parse(readFileSync(result, 'utf8')) as Partial<Record<Platform, Row[]>>;
      if (!Array.isArray(saved.facebook) || !Array.isArray(saved.threads)) throw Error('COLLECTION_DATA_INVALID');
      return { facebook: saved.facebook, threads: saved.threads };
    }
    return { facebook: rows('facebook'), threads: rows('threads') };
  }
  function readRows(folder: string): Row[] {
    const json = join(folder, 'posts.json'), jsonl = join(folder, 'posts.jsonl');
    // JSONL is the durable source after an interrupted run; skip only an incomplete final line.
    if (existsSync(jsonl)) {
      const text = readFileSync(jsonl, 'utf8'), lines = text.split('\n'), result: Row[] = [];
      for (const [i, line] of lines.entries()) {
        if (!line.trim()) continue;
        try { result.push(JSON.parse(line) as Row); }
        catch { if (i !== lines.length - 1 || text.endsWith('\n')) throw Error('COLLECTION_DATA_INVALID'); }
      }
      // Normal completed exports may contain source-audit enrichment; use them only when current.
      if (existsSync(json)) {
        const exported: unknown = JSON.parse(readFileSync(json, 'utf8'));
        if (Array.isArray(exported) && exported.length === result.length) return exported as Row[];
      }
      return result;
    }
    if (!existsSync(json)) return [];
    const data: unknown = JSON.parse(readFileSync(json, 'utf8'));
    if (!Array.isArray(data)) throw Error('COLLECTION_DATA_INVALID');
    return data as Row[];
  }
  function projectRows(platform: Platform, values: Row[]): Row[] {
    if (!run || !values.length) return values;
    const posts = new ProjectPostStore(input.directory, input.compactCompletedRuns);
    try {
      return values.map(row => {
        const id = typeof row.post_id === 'string' ? row.post_id : '';
        if (!id || row.is_reply === true || row.entity_type === 'COMMENT') return row;
        const previouslyCollected = posts.observe(run!.id, platform, id, row, String(row.collected_at ?? run!.startedAt));
        return { ...row, previouslyCollected };
      });
    } finally { posts.close(); }
  }
  function accountRows(item: RunState['platforms'][number]): Row[] {
    return !run || run.mode === 'RETAINED' ? [] : projectRows(item.platform, readRows(accountDirectory(run, item)));
  }
  function rows(platform: Platform): Row[] {
    if (!run || run.mode === 'RETAINED') return [];
    if (run.collectionLayout !== 'PROFILE_QUERY_V2') return projectRows(platform, readRows(join(run.outputDirectory, platform)));
    const result: Row[] = [], ids = new Set<string>(), links = new Set<string>();
    for (const item of run.platforms.filter(p => p.platform === platform)) for (const row of accountRows(item)) {
      const id = String(row.post_id ?? ''), link = String(row.observed_post_url ?? row.post_url ?? '');
      if ((!id && !link) || (id && ids.has(id)) || (link && links.has(link))) continue;
      if (id) ids.add(id); if (link) links.add(link); result.push(row);
    }
    return result;
  }
  function rebuildResults() {
    if (!run || run.mode === 'RETAINED') return;
    run.preview = [];
    const data = { facebook: rows('facebook'), threads: rows('threads') };
    for (const item of run.platforms) {
      item.count = accountRows(item).length;
    }
    for (const platform of [...new Set(run.platforms.map(p => p.platform))]) {
      // All account writers have settled (or recovery owns the run). Keep the legacy
      // aggregate export shape for retained imports without a shared collector writer.
      if (run.collectionLayout === 'PROFILE_QUERY_V2') {
        const folder = join(run.outputDirectory, platform); mkdirSync(folder, { recursive: true });
        const file = join(folder, 'posts.jsonl');
        writeFileSync(file + '.next', data[platform].map(row => JSON.stringify(row)).join('\n') + (data[platform].length ? '\n' : ''), { flush: true });
        renameSync(file + '.next', file);
        atomicJson(join(folder, 'posts.json'), data[platform]);
      }
      for (const row of data[platform].slice(0, 3)) run.preview.push({
        platform, post_id: String(row.post_id || ''), text: String(row.text || '').slice(0, 800),
        query: String(row.query || ''), link: String(row.observed_post_url || row.post_url || ''), previouslyCollected: row.previouslyCollected === true,
      });
    }
    atomicJson(join(run.outputDirectory, 'results.json'), { run: { id: run.id, startedAt: run.startedAt, minimumPosts: run.minimumPosts, keywords: run.keywords }, ...data }, 0);
  }
  function nextDefaultProfileLabel(list: BrowserProfile[], platform: Platform): string {
    const base = platform === 'facebook' ? 'FindLink Facebook' : 'FindLink Threads';
    const existing = new Set(
      list.filter(p => (p.platform || 'facebook') === platform).map(p => displayProfileLabel(p.label)),
    );
    if (!existing.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base} ${n}`;
      if (!existing.has(candidate)) return candidate;
    }
  }
  let accountCache: Account[] = [];
  async function accounts(): Promise<Account[]> {
    const list = await input.host.list();
    const statuses = await Promise.all(list.map(async profile => {
      let authenticated = false, persistenceError = profile.persistenceError;
      try { authenticated = await input.host.sessionStatus(profile.id); }
      catch (error) { persistenceError = code(error); }
      return { profile, authenticated, persistenceError };
    }));
    const latest = statuses.some(item => item.authenticated) ? new Map((await input.host.list()).map(p => [p.id, p])) : null;
    accountCache = statuses.map(({ profile, authenticated, persistenceError }) => {
      const current = latest?.get(profile.id) ?? profile;
      return { id: current.id, label: displayProfileLabel(current.label), platform: current.platform || 'facebook', open: current.open,
        authenticated: authenticated && !persistenceError && !blockedProfiles.has(current.id), persistenceError };
    });
    return structuredClone(accountCache);
  }
  async function getState(): Promise<ProductionState> {
    const accountState = run?.mode === 'RETAINED' ? structuredClone(accountCache) : await accounts();
    // Read the correlated config/draft/run state together after the asynchronous account lookup.
    const config = configStore.read();
    if (input.spendingLimits) config.spendLimits = input.spendingLimits();
    return { version: input.version, config, accounts: accountState, run: presentedRun(), ...campaignState(),
      ...(input.access ? { managed: true as const } : {}), ...(input.spendingStatus ? { spending: input.spendingStatus() } : {}) };
  }
  function bindRetainedProgress(current: RunState, value: RetainedImportState) {
    current.retained = { sourceRunId: value.manifest.source.source_run_id, inputHash: value.manifest.input_sha256,
      assessmentAsOf: value.manifest.captured_at,
      importedObservations: value.checkpoint.imported_observations, totalObservations: value.checkpoint.total_observations, status: value.checkpoint.status };
  }
  async function createRetainedPipeline(current: RunState, config: OpportunityConfig, imported: RetainedImportState, draft?: ResolvedCampaignDraft) {
    return (input.createOpportunity ?? createOpportunityPipeline)({ projectDirectory: input.directory, directory: current.outputDirectory, runId: current.id, config,
      ...(draft ? { campaign: draft.campaign } : {}), platforms: current.platforms.map(item => item.platform),
      processingMode: 'RETAINED', assessmentTime: imported.manifest.captured_at,
      collectConversation: async () => { throw Error('RETAINED_BROWSER_DISABLED'); },
      onProgress: value => {
        current.opportunity = value;
        for (const item of current.platforms) item.count = value.byPlatform[item.platform].raw;
        saveRun();
      } });
  }
  async function executeRetained() {
    if (!run || !pipeline || run.mode !== 'RETAINED') throw Error('RETAINED_RUN_INVALID');
    const current = run, target = pipeline;
    executing = true;
    try {
      for (const item of current.platforms) item.state = 'RUNNING'; saveRun();
      let lastPublished = 0;
      const imported = await (input.importRetainedData ?? importRetainedData)({ dataDirectory: input.directory, targetRunId: current.id,
        targetContext: target.context, store: target.store, shouldStop,
        onProgress: async checkpoint => {
          if (current.retained) Object.assign(current.retained, { importedObservations: checkpoint.imported_observations,
            totalObservations: checkpoint.total_observations, status: checkpoint.status });
          if (Date.now() - lastPublished >= 500 || checkpoint.status !== 'IMPORTING') {
            await target.refreshProgress(); saveRun(); lastPublished = Date.now();
          }
        } });
      bindRetainedProgress(current, imported);
      // No model request may see a partially reconstructed source conversation.
      if (!shouldStop() && imported.checkpoint.status === 'IMPORTED') await target.drain();
      else await target.stop();
      await target.refreshProgress(); current.opportunity = target.progress();
      await exportPipeline(target, current.outputDirectory);
      const complete = !stopped && target.targetReached() && current.opportunity.phase === 'SETTLED';
      current.state = complete ? 'COMPLETED' : 'STOPPED';
      for (const item of current.platforms) {
        item.count = current.opportunity.byPlatform[item.platform].raw;
        item.state = complete ? 'COMPLETED' : 'STOPPED';
        item.reason = stopped ? 'USER_STOP' : current.opportunity.phase === 'MODEL_PAUSED' ? 'MODEL_PAUSED' : 'RETAINED_INPUT_COMPLETE';
      }
    } catch (error) {
      current.state = stopped ? 'STOPPED' : 'FAILED';
      try { bindRetainedProgress(current, await readRetainedImport({ dataDirectory: input.directory, targetRunId: current.id })); } catch { /* Preserve latest known import cursor. */ }
      for (const item of current.platforms) { item.state = stopped ? 'STOPPED' : 'FAILED'; item.reason = code(error); }
      // Partial raw remains exportable, but a failed prefix never enters inference.
      await exportPipeline(target, current.outputDirectory).catch(() => {});
    } finally {
      current.finishedAt = new Date().toISOString();
      recordAccessStop(current);
      try { saveRun(); } finally { try { await closePipeline(); } finally { await input.access?.end(); executing = false; } }
    }
  }
  async function resumeRetained(): Promise<ProductionState> {
    if (!run || run.mode !== 'RETAINED') throw Error('RESUME_UNAVAILABLE');
    const current = run, previous = structuredClone(current);
    starting = true; stopped = false; let launched = false;
    try {
      await closePipeline();
      const imported = await readRetainedImport({ dataDirectory: input.directory, targetRunId: current.id });
      const config = JSON.parse(readFileSync(join(current.outputDirectory, 'opportunity-config.json'), 'utf8')) as OpportunityConfig;
      await input.access?.begin({ runId: current.id, scope: 'ASSESS', budgetUsd: config.budgetUsd });
      pipeline = await createRetainedPipeline(current, config, imported);
      if (contentHash(pipeline.context) !== contentHash(imported.manifest.target_context)) throw Error('RETAINED_TARGET_CONTEXT_INVALID');
      bindRetainedProgress(current, imported); current.state = 'RUNNING'; current.finishedAt = null;
      for (const item of current.platforms) { item.state = 'QUEUED'; item.reason = null; }
      saveRun(); work = executeRetained(); launched = true; void work.catch(() => {});
      return await getState();
    } catch (error) {
      if (!launched) { await closePipeline(); run = previous; saveRun(); }
      throw error;
    } finally { if (!launched) await input.access?.end(); starting = false; }
  }
  function keywordCommentWindow(current: RunState) {
    if (!input.withKeywordCommentWindow) return {};
    return { withKeywordCommentWindow: async (platform: Platform, shouldStop: () => boolean, job: (window: WebContents) => Promise<void>) => {
      for (const account of current.platforms) {
        if (account.platform !== platform || !account.profileId || blockedProfiles.has(account.profileId)
          || account.state === 'FAILED' || ['ACCOUNT_BARRIER', 'WINDOW_CLOSED', 'USER_STOP', 'RUN_DEADLINE'].includes(account.reason ?? '')) continue;
        if (shouldStop()) throw Error('USER_STOP');
        try { await input.withKeywordCommentWindow!(account.profileId, platform, shouldStop, job); return; }
        catch (error) { if (code(error) !== 'LOGIN_REQUIRED') throw error; }
      }
      throw Error('COMMENTS_ACCOUNT_UNAVAILABLE');
    } };
  }
  async function execute(resume = false) {
    if (!run) return;
    executing = true;
    const currentRun = run;
    let storageHalted = false;
    // One owner publishes observations into the campaign store across all accounts.
    let ingestion: Promise<void> = Promise.resolve();
    const ingest = (platform: Platform, profileId: string, records: Row[], provenance: Row) => {
      const task = ingestion.then(async () => {
        const annotated = projectRows(platform, records);
        await pipeline?.ingestRows(platform, annotated, { ...provenance, profile_id: profileId });
      });
      ingestion = task;
      void task.catch(() => {});
      return task;
    };
    try {
      const commentConfig = join(currentRun.outputDirectory, 'opportunity-config.json');
      const savedOpportunity = existsSync(commentConfig) ? JSON.parse(readFileSync(commentConfig, 'utf8')) as OpportunityConfig : configStore.read().opportunity;
      const enabled = !pipeline || !existsSync(commentConfig) || (savedOpportunity?.commentsEnabled ?? true);
      const timeWindow = resolveTimeRangeWindow(savedOpportunity?.timeRange ?? DEFAULT_TIME_RANGE, new Date());
      const postOnly = pipeline?.campaign.filter_version?.startsWith('opportunity-posts-') ?? false;
      const commentsEnabled = enabled && !postOnly;
      const keywordCommentsEnabled = enabled && postOnly && !!input.withKeywordCommentWindow;
      if (keywordCommentsEnabled) pipeline!.startKeywordComments();
      // Distribute queries across profiles of each platform:
      // - Facebook (default CORE_SHARED_SHARDED): top 40 highest-ranked core queries run on all FB profiles
      //   to cover distinct private groups; remaining expansion queries are sharded evenly.
      // - Threads (default SHARD_ALL): public search, sharded evenly without duplicating queries.
      let distributionPrefs: QueryDistributionPreferences | null = null;
      const distFile = join(currentRun.outputDirectory, 'opportunity', 'query-distribution.json');
      if (existsSync(distFile)) {
        try {
          const raw = JSON.parse(readFileSync(distFile, 'utf8')) as Record<string, unknown>;
          const { schemaVersion: _sv, ...rest } = raw;
          distributionPrefs = validateQueryDistributionPreferences(rest);
        } catch { distributionPrefs = null; }
      }
      const distributedQueries = new Map<string, string[]>();
      const remainingByPlatform = new Map<Platform, number>();
      for (const platform of ['facebook', 'threads'] as const) {
        const items = currentRun.platforms.filter(p => p.platform === platform);
        if (!items.length) continue;
        remainingByPlatform.set(platform, items.length);
        const rawQueries = pipeline ? pipeline.queries(platform) : [...currentRun.keywords];
        const baseQueries = pipeline
          ? [...rawQueries].sort((a, b) => (pipeline!.queryPriority(platform, b) - pipeline!.queryPriority(platform, a)))
          : rawQueries;
        const profileIds = items.map(p => p.profileId || `${p.platform}-default`);
        const assigned = distributeProfileQueries({ platform, queries: baseQueries, profileIds, preferences: distributionPrefs });
        for (const [profileKey, list] of assigned) distributedQueries.set(`${platform}:${profileKey}`, list);
      }
      const notifyPlatformProfileDone = (platform: Platform) => {
        const next = (remainingByPlatform.get(platform) ?? 1) - 1;
        remainingByPlatform.set(platform, next);
        if (next <= 0) pipeline?.markPlatformDiscoveryDone?.(platform);
      };
      const runAccount = async (item: RunState['platforms'][number], accountResume: boolean) => {
        try {
          if (shouldStop()) throw Error(input.access?.reason() ?? 'USER_STOP');
          // Resume the saved AI backlog without reopening search windows when
          // discovery has already reached its global raw/accepted target.
          const existingLimit = accountResume ? pipeline?.discoveryStopReason(item.platform) : null;
          if (existingLimit) {
            item.count = accountRows(item).length; item.state = 'STOPPED'; item.reason = existingLimit; saveRun(); return;
          }
          item.state = 'RUNNING'; delete item.resources; saveRun();
          const output = accountDirectory(currentRun, item);
          const profileKey = `${item.platform}:${item.profileId || `${item.platform}-default`}`;
          const queries = distributedQueries.get(profileKey) ?? (pipeline ? pipeline.queries(item.platform) : [...currentRun.keywords]);
          // Each source may use the remaining global discovery allowance. Output mix is enforced
          // by qualified conversation counts, never by an assumed source-specific raw yield.
          const rawTarget = pipeline ? pipeline.runtimeLimits?.effective_raw_cap ?? pipeline.campaign.budget.raw_cap : currentRun.minimumPosts;
          const configFile = join(output, 'config.json');
          let config: Record<string, unknown> = accountResume && existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown> :
            { runId: currentRun.collectionLayout === 'PROFILE_QUERY_V2'
                ? 'crawl-' + createHash('sha256').update(currentRun.id + ':' + item.platform + ':' + item.profileId).digest('hex').slice(0, 24)
                : currentRun.id + '-' + item.platform, output, queries,
            parallelWorkers: throughput(configStore.read().performance).windowsPerPlatform,
            ...(pipeline?.campaign.result_policy === 'GLOBAL_FIRST_QUALIFIED' ? { queryTaskPolicy: 'PER_QUERY_V1', windowMode: configStore.read().performance === 'FAST' ? 'ALL' : 'AUTO', warmPageLimit: 24, maxReplayPages: 400 } : {}),
            maxScrollsPerQuery: pipeline ? 20 : item.platform === 'facebook' ? 50 : 100, maxMinutes: pipeline?.campaign.budget.max_run_minutes ?? 720, settleMs: 3000,
            ...(pipeline ? { includeContextCandidates: true } : {}),
            ...(timeWindow ? { publishedAfter: timeWindow.after, publishedBefore: timeWindow.before } : {}),
            ...(item.platform === 'facebook' ? { targetNewRecords: rawTarget } : { targetTotal: rawTarget, modes: timeWindow ? ['recent', 'top'] : ['top', 'recent'], ...(pipeline ? { interleaveModes: true } : {}) }) };
          let collectorResume = accountResume;
          if (pipeline && accountResume) {
            const attempt = prepareDiscoveryAttempt({ config, platform: item.platform, cumulativeRawCount: accountRows(item).length,
              allocationTotal: item.platform === 'threads' ? Number(config.targetTotal) : rawTarget });
            if (attempt.kind === 'ALLOCATION_COMPLETE') { item.count = accountRows(item).length; item.state = 'STOPPED'; item.reason = 'RAW_BUDGET_REACHED'; saveRun(); return; }
            config = attempt.config; collectorResume = attempt.resume;
            if (attempt.attempt && attempt.recordPath) atomicJson(attempt.recordPath, attempt.attempt);
          }
          mkdirSync(output, { recursive: true }); atomicJson(join(output, 'config.json'), config);
          if (!item.profileId || !(await input.host.sessionStatus(item.profileId))) throw Error('LOGIN_REQUIRED');
          if (shouldStop()) throw Error(input.access?.reason() ?? 'USER_STOP');
          let lastSaved = 0;
          const receipt = await input.collect({ platform: item.platform, profileId: item.profileId, config, resume: collectorResume,
            shouldStop,
            ...(input.access ? { admitRecords: (records: Row[]) => input.access!.admit(item.platform, records) } : {}),
            ...(input.access && !pipeline ? { onRecords: (records: Row[], provenance: Row) => ingest(item.platform, item.profileId!, records, provenance) } : {}),
            ...(pipeline ? {
              collectionLimitReason: () => pipeline!.discoveryStopReason(item.platform),
              onRecords: (records: Row[], provenance: Row) => ingest(item.platform, item.profileId!, records, provenance),
              ...(commentsEnabled ? { onQueryEnd: (value: { window: WebContents; query?: string; shouldStop(): boolean }) => pipeline!.enrich(item.platform, value.window, () => stopped || value.shouldStop(), 3, undefined, value.query) } : {}),
              beforeNextPage: () => pipeline!.backpressure(),
              expandQueries: request => pipeline!.expandQueries(request),
              queryPriority: query => pipeline!.queryPriority(item.platform, query),
            } : {}),
            onProgress: value => {
              if (value.workers) item.workers = value.workers;
              if (value.resources) item.resources = value.resources;
              if (Number.isSafeInteger(value.total) && Number(value.total) >= 0) item.count = Number(value.total);
              if (Date.now() - lastSaved > 1500) { saveRun(); lastSaved = Date.now(); }
            } });
          item.count = accountRows(item).length; item.reason = receipt.stop_reason;
          const regular = ['TARGET_REACHED', 'INTENT_TARGET_REACHED', 'RAW_BUDGET_REACHED', 'RAW_PLATFORM_SOFT_CAP_REACHED', 'WEEKLY_CREDITS_EXHAUSTED', 'MODEL_PAUSED', 'QUERY_BUDGET_COMPLETE', 'REPLAY_BUDGET_REACHED', 'SOURCE_EXHAUSTED', 'NO_PROGRESS', 'USER_STOP', 'RUN_DEADLINE', 'WINDOW_CLOSED', 'RESOURCE_MEMORY_WAIT', 'RESOURCE_YIELD'];
          item.state = !regular.includes(item.reason) && !storageStopped(item.reason) ? 'FAILED' : !pipeline && !storageStopped(item.reason) && item.count >= currentRun.minimumPosts ? 'COMPLETED' : 'STOPPED';
          if (receipt.session_flush && receipt.session_flush !== 'OK') { item.state = 'FAILED'; item.reason = 'SESSION_SAVE_FAILED'; }
          if (item.profileId && /ACCOUNT_BARRIER|LOGIN_REQUIRED/.test(item.reason)) blockedProfiles.add(item.profileId);
        } catch (error) {
          item.reason = code(error);
          item.state = ['USER_STOP', 'RUN_DEADLINE', 'WINDOW_CLOSED', 'WEEKLY_CREDITS_EXHAUSTED', 'RAW_PLATFORM_SOFT_CAP_REACHED'].includes(item.reason) || storageStopped(item.reason) ? 'STOPPED' : 'FAILED';
          if (item.profileId && /ACCOUNT_BARRIER|LOGIN_REQUIRED/.test(item.reason)) blockedProfiles.add(item.profileId);
        }
        // Read only this finished source; the other source may still be writing.
        const data = accountRows(item);
        item.count = data.length;
        for (const row of data.slice(0, 3)) currentRun.preview.push({
          platform: item.platform, post_id: String(row.post_id || ''), text: String(row.text || '').slice(0, 800),
          query: String(row.query || ''), link: String(row.observed_post_url || row.post_url || ''), previouslyCollected: row.previouslyCollected === true,
        });
        saveRun();
      };
      // Start every selected source before awaiting completion. A source failure must
      // never release the run lock while another collector is still using its profile.
      const outcomes = await Promise.allSettled(currentRun.platforms.map(async item => {
        try { await runAccount(item, resume); }
        finally { notifyPlatformProfileDone(item.platform); }
      }));
      await ingestion;
      // Elastic overflow: if one platform paused early at its soft raw cap while the other
      // platform finished without exhausting global rawCap or reaching the suitable target,
      // resume the soft-capped account(s) to consume the remaining allowance (e.g., Threads for cafe).
      if (pipeline && !shouldStop() && !pipeline.targetReached()) {
        const overflow = currentRun.platforms.filter(item =>
          item.reason === 'RAW_PLATFORM_SOFT_CAP_REACHED' && pipeline!.discoveryStopReason(item.platform) === null);
        if (overflow.length) {
          await Promise.allSettled(overflow.map(item => runAccount(item, true)));
          await ingestion;
        }
      }
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status === 'rejected') {
          const item = currentRun.platforms[index]!;
          item.reason = code(outcome.reason); item.state = storageStopped(item.reason) ? 'STOPPED' : 'FAILED';
        }
      }
      if (pipeline) {
        const storageLimited = currentRun.platforms.some(item => storageStopped(item.reason)) || storageStopped(pipeline.progress().lastError);
        // Search may hit its limit in the middle of a query. Give queued comment work a bounded final turn.
        // User Stop, closed windows, account barriers and deadlines never reopen a profile here.
        if (commentsEnabled && !shouldStop() && !storageLimited && input.withConversationWindow) {
          const allowed = new Set(['TARGET_REACHED', 'INTENT_TARGET_REACHED', 'RAW_BUDGET_REACHED', 'QUERY_BUDGET_COMPLETE', 'REPLAY_BUDGET_REACHED', 'SOURCE_EXHAUSTED', 'NO_PROGRESS']);
          await Promise.allSettled(currentRun.platforms.filter(item => allowed.has(item.reason ?? '')).map(async item => {
            try {
              if (!item.profileId) throw Error('PROFILE_NOT_FOUND');
              await input.withConversationWindow!(item.profileId, window => pipeline!.enrich(item.platform, window, shouldStop, 12));
            } catch (error) { item.reason = code(error); item.state = 'FAILED'; }
          }));
        }
        if (input.access?.reason()) await pipeline.stop();
        else await pipeline.drain();
        if (keywordCommentsEnabled && !shouldStop()) await pipeline.drainKeywordComments();
        currentRun.opportunity = pipeline.progress();
        await exportPipeline(pipeline, currentRun.outputDirectory);
        const complete = !storageLimited && !storageStopped(pipeline.progress().lastError) && pipeline.targetReached() && !currentRun.opportunity.commentsPending;
        for (const item of currentRun.platforms) if (item.state !== 'FAILED') item.state = complete ? 'COMPLETED' : 'STOPPED';
        run.state = complete ? 'COMPLETED' : run.platforms.some(p => p.state === 'FAILED') ? 'FAILED' : 'STOPPED';
      } else run.state = run.platforms.some(p => p.state === 'FAILED') ? 'FAILED' :
        run.platforms.every(p => p.state === 'COMPLETED') ? 'COMPLETED' : 'STOPPED';
      rebuildResults();
    } catch (error) {
      const reason = code(error); storageHalted = storageStopped(reason);
      for (const item of run.platforms) if (storageHalted ? item.state !== 'FAILED' : item.state === 'RUNNING' || item.state === 'QUEUED') {
        item.state = storageHalted ? 'STOPPED' : 'FAILED'; item.reason = reason;
      }
      run.state = storageHalted && !run.platforms.some(item => item.state === 'FAILED') ? 'STOPPED' : 'FAILED';
    } finally {
      run.finishedAt = new Date().toISOString();
      recordAccessStop(run);
      let watching = false;
      try {
        if (pipeline && !shouldStop() && !storageHalted && !run.platforms.some(item => storageStopped(item.reason)) && !storageStopped(pipeline.progress().lastError)
          && input.watchAfterDiscovery !== false) watching = await pipeline.startWatching();
      } catch (error) {
        if (run.opportunity) { run.opportunity.watchActive = false; run.opportunity.assessmentActive = false; run.opportunity.lastError = 'WATCH_' + code(error); }
      }
      let published = false;
      try { saveRun(); published = true; }
      finally {
        try {
          if (!watching) {
            await closePipeline();
            if (published && run.state === 'COMPLETED' && run.compactOnCompletion) {
              await discardCompletedRunWork(input.directory, run.id, !!run.opportunity).catch(() => console.error('PROJECT_COMPACT_RUN_FAILED'));
            }
          }
        } finally { if (!watching) await input.access?.end(); executing = false; }
      }
    }
  }
  async function listRetainedSources(): Promise<RetainedSourceCatalog> {
    const catalog: RetainedSourceCatalog = { sources: [], issues: [] };
    try { catalog.sources.push(...await catalogRetainedSources(input.directory)); }
    catch (error) { catalog.issues.push({ sourceRootId: null, label: 'Dữ liệu trên máy này', code: code(error) }); }
    let roots: Awaited<ReturnType<typeof listRegisteredRetainedSourceRoots>>;
    try { roots = await listRegisteredRetainedSourceRoots({ directory: input.directory }); }
    catch (error) { catalog.issues.push({ sourceRootId: null, label: 'Danh sách thư mục đã chọn', code: code(error) }); return catalog; }
    for (const root of roots) {
      try {
        const sourceDirectory = await resolveRetainedSourceRoot({ directory: input.directory, sourceRootId: root.id });
        const sources = await catalogRetainedSources(sourceDirectory);
        catalog.sources.push(...sources.map(source => ({ ...source, sourceRootId: root.id, sourceLabel: root.label })));
      } catch (error) { catalog.issues.push({ sourceRootId: root.id, label: root.label, code: code(error) }); }
    }
    catalog.sources.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId) || (a.sourceRootId ?? '').localeCompare(b.sourceRootId ?? ''));
    return catalog;
  }
  return {
    readRunState(runId: string): RunState | null {
      if (!/^crawl-[0-9a-f-]{36}$/u.test(runId)) throw Error('RUN_ID_INVALID');
      if (run?.id === runId) return structuredClone(run);
      const directory = join(input.directory, 'collections', runId), file = join(directory, 'run-state.json');
      if (!existsSync(file)) return null;
      const saved = JSON.parse(readFileSync(file, 'utf8')) as RunState;
      if (saved.id !== runId || saved.outputDirectory !== directory || !Array.isArray(saved.platforms)) throw Error('RUN_STATE_INVALID');
      return saved;
    },
    getState,
    listRetainedSources,
    /** Only main's native picker/explicit trusted caller may supply a filesystem path. */
    async registerRetainedSourceRoot(selectedPath: string): Promise<RetainedSourceCatalog> {
      if (active(run) || starting || executing || preparingDraft) throw Error('COLLECTION_BUSY');
      await registerRetainedSourceRoot({ directory: input.directory, selectedPath });
      return listRetainedSources();
    },
    async startRetained(value: unknown): Promise<ProductionState> {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true;
      const previous = run; let launched = false;
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || !['draft,sourceRunId', 'draft,sourceRootId,sourceRunId'].includes(Object.keys(value).sort().join())) throw Error('RETAINED_INPUT_INVALID');
        const request = value as { sourceRunId: string; sourceRootId?: string; draft: CampaignDraftReference }, ref = request.draft;
        if (typeof request.sourceRunId !== 'string' || !ref || typeof ref !== 'object' || Array.isArray(ref)
          || Object.keys(ref).sort().join() !== 'configHash,revision,runId'
          || (Object.hasOwn(request, 'sourceRootId') && typeof request.sourceRootId !== 'string')) throw Error('RETAINED_INPUT_INVALID');
        const config = configStore.read();
        if (!config.opportunity?.enabled || contentHash(config.opportunity) !== ref.configHash) throw Error('DRAFT_CONFIG_MISMATCH');
        const draft = resolveDraftForStart({ directory: input.directory, runId: ref.runId, expectedRevision: ref.revision, expectedConfigHash: ref.configHash });
        if (draft.status !== 'DRAFT') throw Error('DRAFT_ALREADY_STARTED');
        await input.access?.begin({ runId: draft.runId, scope: 'ASSESS', budgetUsd: config.opportunity.budgetUsd });
        const sourceLocation = request.sourceRootId === undefined ? {} : { sourceRootId: request.sourceRootId,
          sourceDataDirectory: await resolveRetainedSourceRoot({ directory: input.directory, sourceRootId: request.sourceRootId }) };
        await closePipeline();
        const imported = await prepareRetainedImport({ dataDirectory: input.directory, sourceRunId: request.sourceRunId, targetRunId: draft.runId,
          ...sourceLocation,
          targetContext: { campaign_id: draft.campaign.campaign_id, campaign_version: draft.campaign.version, filter_version: draft.campaign.filter_version },
          maxRoots: draft.campaign.budget.raw_cap, platformWeights: draft.campaign.desired_platform_weights });
        if (!imported.manifest.source.platforms.length) throw Error('RETAINED_NO_ROOTS');
        run = { id: draft.runId, mode: 'RETAINED', state: 'RUNNING', startedAt: new Date().toISOString(), finishedAt: null,
          minimumPosts: config.minimumPosts, keywords: draft.campaign.queries.map(query => query.text), outputDirectory: draft.outputDirectory,
          platforms: imported.manifest.source.platforms.map(platform => ({ platform, profileId: null, state: 'QUEUED', count: 0, reason: null })), preview: [] };
        bindRetainedProgress(run, imported); stopped = false; saveRun();
        atomicJson(join(run.outputDirectory, 'opportunity-config.json'), config.opportunity);
        pipeline = await createRetainedPipeline(run, config.opportunity, imported, draft);
        markDraftStarted({ directory: input.directory, runId: draft.runId, expectedRevision: draft.revision, expectedConfigHash: draft.configHash });
        work = executeRetained(); launched = true; void work.catch(() => {});
        return await getState();
      } catch (error) {
        if (!launched) {
          const failed = run; await closePipeline(); run = previous;
          if (run) saveRun();
          else if (failed && failed !== previous) {
            run = failed; run.state = 'FAILED'; run.finishedAt = new Date().toISOString();
            for (const item of run.platforms) { item.state = 'FAILED'; item.reason = code(error); } saveRun();
          }
        }
        throw error;
      } finally { if (!launched) await input.access?.end(); starting = false; }
    },
    progress() {
      const current = presentedRun();
      return current ? { id: current.id, state: current.state, minimumPosts: current.minimumPosts,
        platforms: current.platforms.map(p => ({ platform: p.platform, state: p.state, count: p.count, reason: p.reason })),
        ...(current.opportunity ? { opportunity: current.opportunity } : {}) } : null;
    },
    saveConfig(value: unknown): UserConfig {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      return configStore.save(value);
    },
    async prepareCampaign(): Promise<ProductionState> {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true; preparingDraft = true;
      try {
        const config = configStore.read().opportunity; if (!config?.enabled) throw Error('DRAFT_OPPORTUNITY_REQUIRED');
        if (config.filterMode === 'OFF') throw Error('OFF_MODEL_CALL_FORBIDDEN');
        const configHash = contentHash(config), pointer = readDraftPointer();
        if (pointer?.state === 'CLARIFYING' && pointer.configHash === configHash) return await getState();
        if (pointer?.state === 'READY' && pointer.configHash === configHash) {
          const existing = readDraft({ directory: input.directory, runId: pointer.runId });
          if (existing.status === 'DRAFT' && existing.configHash === configHash) return await getState();
        }
        try {
          const draft = await (input.prepareCampaignDraft ?? prepareSemanticDraft)({ directory: input.directory, config,
            ...((pointer?.state === 'FAILED' || pointer?.state === 'PREPARING') && pointer.configHash === configHash ? { resumeRunId: pointer.runId } : {}),
            onAllocated: allocation => atomicJson(activeDraftFile, { schemaVersion: 1, state: 'PREPARING', ...allocation }) });
          atomicJson(activeDraftFile, { schemaVersion: 1, state: 'plan' in draft ? 'CLARIFYING' : 'READY', runId: draft.runId, configHash: draft.configHash });
        } catch (error) {
          if (!(error instanceof CampaignDraftPreparationError)) throw error;
          atomicJson(activeDraftFile, { schemaVersion: 1, state: 'FAILED', runId: error.runId, configHash, errorCode: error.code });
        }
        return await getState();
      } finally { starting = false; preparingDraft = false; }
    },
    async continueCampaign(value: unknown): Promise<ProductionState> {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true; preparingDraft = true;
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('DRAFT_INPUT_INVALID');
        const request = value as ContinueCampaignRequest, pointer = readDraftPointer(), config = configStore.read().opportunity;
        if (!pointer || !['READY', 'CLARIFYING'].includes(pointer.state) || pointer.runId !== request.runId) throw Error('DRAFT_NOT_ACTIVE');
        if (!config || contentHash(config) !== pointer.configHash) throw Error('DRAFT_CONFIG_MISMATCH');
        try {
          const result = await (input.continueCampaignDraft ?? continueSemanticDraft)({ directory: input.directory, request,
            onAllocated: allocation => atomicJson(activeDraftFile, { schemaVersion: 1, state: 'PREPARING', ...allocation }) });
          atomicJson(activeDraftFile, { schemaVersion: 1, state: 'plan' in result ? 'CLARIFYING' : 'READY', runId: result.runId, configHash: result.configHash });
        } catch (error) {
          if (!(error instanceof CampaignDraftPreparationError)) throw error;
          atomicJson(activeDraftFile, { schemaVersion: 1, state: 'FAILED', runId: error.runId, configHash: pointer.configHash, errorCode: error.code });
        }
        return await getState();
      } finally { starting = false; preparingDraft = false; }
    },
    async updateCampaign(value: unknown): Promise<ProductionState> {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true;
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'criteriaPatch,expectedRevision,runId') throw Error('DRAFT_INPUT_INVALID');
        const request = value as UpdateCampaignDraftRequest, pointer = readDraftPointer(), config = configStore.read();
        if (!pointer || pointer.state !== 'READY' || pointer.runId !== request.runId) throw Error('DRAFT_NOT_ACTIVE');
        if (!config.opportunity || contentHash(config.opportunity) !== pointer.configHash) throw Error('DRAFT_CONFIG_MISMATCH');
        const draft = updateDraft({ directory: input.directory, ...request });
        configStore.save({ ...config, schemaVersion: 2, opportunity: draft.config });
        atomicJson(activeDraftFile, { schemaVersion: 1, state: 'READY', runId: draft.runId, configHash: draft.configHash });
        return await getState();
      } finally { starting = false; }
    },
    async saveCampaignPreset(value: unknown): Promise<ProductionState> {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true;
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'name,source') throw Error('PRESET_INPUT_INVALID');
        savePreset({ directory: input.directory, ...value as SaveCampaignPresetRequest });
        return await getState();
      } finally { starting = false; }
    },
    async applyCampaignPreset(value: unknown): Promise<ProductionState> {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true;
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'presetId,presetVersion,runtime') throw Error('PRESET_INPUT_INVALID');
        const draft = applyPreset({ directory: input.directory, ...value as ApplyCampaignPresetRequest }), config = configStore.read();
        configStore.save({ ...config, schemaVersion: 2, opportunity: draft.config });
        atomicJson(activeDraftFile, { schemaVersion: 1, state: 'READY', runId: draft.runId, configHash: draft.configHash });
        return await getState();
      } finally { starting = false; }
    },
    async login(value: unknown) {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true;
      try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('LOGIN_INPUT_INVALID');
      const v = value as Record<string, unknown>;
      const keys = Object.keys(v).sort().join();
      if (!platformValue(v.platform) || !['platform', 'platform,profileId', 'createNew,platform', 'openAll,platform'].includes(keys) ||
          (v.profileId !== undefined && !isBrowserProfileId(v.profileId)) ||
          (v.createNew !== undefined && typeof v.createNew !== 'boolean') ||
          (v.openAll !== undefined && typeof v.openAll !== 'boolean')) throw Error('LOGIN_INPUT_INVALID');
      const list = await input.host.list();
      if (v.openAll === true) {
        let profiles = list.filter(p => (p.platform || 'facebook') === v.platform);
        if (!profiles.length) {
          const created = await input.host.create(nextDefaultProfileLabel(list, v.platform), v.platform);
          profiles = [{ ...created, open: false, persistenceError: null }];
        }
        for (const profile of profiles) blockedProfiles.delete(profile.id);
        let openError: unknown = null;
        try {
          await Promise.all(profiles.map(profile => input.host.openLogin(profile.id)));
        } catch (error) {
          openError = error;
        }
        await accounts().catch(() => {});
        if (openError) throw openError;
        return;
      }
      let profile = v.createNew === true ? undefined : v.profileId ? list.find(p => p.id === v.profileId) : list.find(p => (p.platform || 'facebook') === v.platform);
      if (v.profileId && (!profile || (profile.platform || 'facebook') !== v.platform)) throw Error('PROFILE_NOT_FOUND');
      if (!profile) {
        const created = await input.host.create(nextDefaultProfileLabel(list, v.platform), v.platform);
        profile = { ...created, open: false, persistenceError: null };
      }
      blockedProfiles.delete(profile.id); await input.host.openLogin(profile.id); await accounts();
      } finally { starting = false; }
    },
    async removeProfile(value: unknown): Promise<ProductionState> {
      if (active(run) || starting || executing || preparingDraft) throw Error('COLLECTION_BUSY');
      starting = true;
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join() !== 'profileId') throw Error('PROFILE_INPUT_INVALID');
        const profileId = (value as { profileId: unknown }).profileId;
        if (!isBrowserProfileId(profileId)) throw Error('PROFILE_INPUT_INVALID');
        const list = await input.host.list();
        if (!list.some(item => item.id === profileId)) throw Error('PROFILE_NOT_FOUND');
        if (!input.host.removeProfile) throw Error('PROFILE_REMOVE_UNSUPPORTED');
        blockedProfiles.delete(profileId);
        await input.host.removeProfile(profileId);
        return await getState();
      } finally { starting = false; }
    },
    async start(value: unknown) {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      starting = true;
      const previousRun = run; let launched = false;
      try {
        await closePipeline();
        const config = configStore.read(); if (!config.keywords.length && !config.opportunity?.enabled) throw Error('KEYWORDS_REQUIRED');
        if (!value || typeof value !== 'object' || Array.isArray(value) || !['profiles', 'draft,profiles'].includes(Object.keys(value).sort().join())) throw Error('COLLECTION_INPUT_INVALID');
        const request = value as { profiles: unknown; draft?: CampaignDraftReference };
        let selectedDraft: ResolvedCampaignDraft | null = null;
        const pointer = readDraftPointer();
        let draftReference = request.draft;
        if (config.opportunity?.enabled && pointer?.configHash === contentHash(config.opportunity)
          && pointer.state === 'CLARIFYING') throw Error('CAMPAIGN_INTENT_UNRESOLVED');
        if (config.opportunity?.enabled && pointer?.configHash === contentHash(config.opportunity)
          && (pointer.state === 'FAILED' || pointer.state === 'PREPARING')) throw Error('DRAFT_PREPARATION_INCOMPLETE');
        if (draftReference !== undefined && (!draftReference || typeof draftReference !== 'object' || Array.isArray(draftReference)
          || Object.keys(draftReference).sort().join() !== 'configHash,revision,runId')) throw Error('DRAFT_INPUT_INVALID');
        if (!draftReference && config.opportunity?.enabled && pointer?.configHash === contentHash(config.opportunity)) {
          if (pointer.state === 'FAILED' || pointer.state === 'PREPARING') throw Error('DRAFT_PREPARATION_INCOMPLETE');
          const prepared = readDraft({ directory: input.directory, runId: pointer.runId });
          if (prepared.status === 'DRAFT') draftReference = { runId: prepared.runId, revision: prepared.revision, configHash: prepared.configHash };
        }
        if (draftReference) {
          if (!config.opportunity?.enabled || contentHash(config.opportunity) !== draftReference.configHash) throw Error('DRAFT_CONFIG_MISMATCH');
          selectedDraft = resolveDraftForStart({ directory: input.directory, runId: draftReference.runId,
            expectedRevision: draftReference.revision, expectedConfigHash: contentHash(config.opportunity) });
          if (selectedDraft.status !== 'DRAFT') throw Error('DRAFT_ALREADY_STARTED');
        }
        if (config.opportunity?.enabled && config.opportunity.filterMode !== 'OFF' && !selectedDraft) throw Error('DRAFT_REQUIRED');
        const selections = (value as { profiles: unknown }).profiles;
        if (!Array.isArray(selections) || selections.length < 1 || selections.length > 50) throw Error('COLLECTION_INPUT_INVALID');
        const available = await accounts(), selectedProfiles = new Set<string>();
        for (const item of selections) {
          if (!item || typeof item !== 'object' || Object.keys(item).sort().join() !== 'platform,profileId' ||
              !platformValue(item.platform) || !isBrowserProfileId(item.profileId) || selectedProfiles.has(item.profileId)) throw Error('COLLECTION_INPUT_INVALID');
          const account = available.find(p => p.id === item.profileId && p.platform === item.platform);
          if (!account?.authenticated || account.persistenceError) throw Error('LOGIN_REQUIRED');
          selectedProfiles.add(item.profileId);
        }
        const id = selectedDraft?.runId ?? 'crawl-' + randomUUID();
        const modelEnabled = config.opportunity?.enabled && config.opportunity.filterMode !== 'OFF';
        await input.access?.begin({ runId: id, scope: modelEnabled ? 'COLLECT_AI' : 'COLLECT', budgetUsd: modelEnabled ? config.opportunity!.budgetUsd : 0 });
        run = { id, collectionLayout: 'PROFILE_QUERY_V2', state: 'RUNNING', startedAt: new Date().toISOString(), finishedAt: null,
          minimumPosts: config.minimumPosts, keywords: config.keywords, outputDirectory: selectedDraft?.outputDirectory ?? join(input.directory, 'collections', id),
          ...(input.compactCompletedRuns ? { compactOnCompletion: true } : {}),
          platforms: selections.map(item => ({ platform: item.platform as Platform, profileId: item.profileId as string, state: 'QUEUED', count: 0, reason: null })), preview: [] };
        stopped = false; mkdirSync(run.outputDirectory, { recursive: true }); saveRun();
        if (config.opportunity?.enabled) {
          if (!input.collectConversation) throw Error('CONVERSATION_COLLECTOR_UNAVAILABLE');
          const current = run;
          const runtimeConfig = config.opportunity.filterMode === 'OFF'
            ? { ...config.opportunity, commentsEnabled: false } : config.opportunity;
          atomicJson(join(run.outputDirectory, 'opportunity-config.json'), runtimeConfig);
          pipeline = await (input.createOpportunity ?? createOpportunityPipeline)({ projectDirectory: input.directory, directory: run.outputDirectory, runId: id, config: runtimeConfig, seedQueries: config.keywords,
            ...keywordCommentWindow(current), ...(selectedDraft ? { campaign: selectedDraft.campaign } : {}),
            platforms: [...new Set(run.platforms.map(p => p.platform))], collectConversation: input.collectConversation,
            ...(input.resolveThreadsReplyRoot ? { resolveThreadsReplyRoot: input.resolveThreadsReplyRoot } : {}),
            ...(input.withConversationWindow ? { withRevisitWindow: (platform: Platform, job: (window: WebContents) => Promise<void>) => {
              const account = current.platforms.find(p => p.platform === platform && p.profileId && !blockedProfiles.has(p.profileId)); if (!account?.profileId) throw Error('PROFILE_NOT_FOUND');
              return input.withConversationWindow!(account.profileId, job);
            } } : {}),
            onProgress: value => { current.opportunity = value; saveRun(); } });
          run.keywords = [...new Set(pipeline.campaign.queries.map(q => q.text))]; saveRun();
        }
        if (selectedDraft) {
          markDraftStarted({ directory: input.directory, runId: selectedDraft.runId, expectedRevision: selectedDraft.revision, expectedConfigHash: selectedDraft.configHash });
          // STARTED is the consumption marker. Leaving the service pointer in place is harmless:
          // getters hide consumed drafts, and no fallible cleanup write can abort a committed start.
        }
        work = execute(); void work.catch(() => {});
        launched = true;
        return await getState();
      } catch (error) {
        if (!launched) {
          const failedRun = run;
          await closePipeline();
          run = previousRun;
          if (run) saveRun();
          else if (failedRun && existsSync(latestFile)) {
            const saved = JSON.parse(readFileSync(latestFile, 'utf8')) as RunState;
            if (saved.id === failedRun.id) {
              failedRun.state = 'FAILED'; failedRun.finishedAt = new Date().toISOString();
              for (const item of failedRun.platforms) { item.state = 'FAILED'; item.reason = code(error); }
              run = failedRun; saveRun();
            }
          }
        }
        throw error;
      } finally { if (!launched) await input.access?.end(); starting = false; }
    },
    async stop() {
      const wasWatching = run?.opportunity?.watchActive || run?.opportunity?.assessmentActive;
      stopped = true; if (active(run)) { run!.state = 'STOPPING'; saveRun(); }
      await pipeline?.stop();
      if (wasWatching && run) {
        if (pipeline) await exportPipeline(pipeline, run.outputDirectory);
        run.state = 'STOPPED'; run.finishedAt = new Date().toISOString(); saveRun();
      }
      return getState();
    },
    async resume() {
      if (active(run) || starting || executing) throw Error('COLLECTION_BUSY');
      if (run && savedResultsOnly(run)) throw Error('RESUME_UNAVAILABLE');
      if (run?.mode === 'RETAINED') return resumeRetained();
      if (!run?.opportunity || !input.collectConversation) throw Error('RESUME_UNAVAILABLE');
      const current = run, file = join(current.outputDirectory, 'opportunity-config.json');
      if (!existsSync(file)) throw Error('RESUME_UNAVAILABLE');
      starting = true; stopped = false; let launched = false;
      const previousState = structuredClone(current);
      try {
        await closePipeline();
        const config = JSON.parse(readFileSync(file, 'utf8')) as OpportunityConfig;
        await input.access?.begin({ runId: current.id, scope: config.filterMode === 'OFF' ? 'COLLECT' : 'COLLECT_AI', budgetUsd: config.budgetUsd });
        pipeline = await (input.createOpportunity ?? createOpportunityPipeline)({ projectDirectory: input.directory, directory: current.outputDirectory, runId: current.id, config,
          platforms: [...new Set(current.platforms.map(p => p.platform))], collectConversation: input.collectConversation,
          ...keywordCommentWindow(current), ...readDiscoveryExclusions(current.outputDirectory),
          ...(input.resolveThreadsReplyRoot ? { resolveThreadsReplyRoot: input.resolveThreadsReplyRoot } : {}),
          ...(input.withConversationWindow ? { withRevisitWindow: (platform: Platform, job: (window: WebContents) => Promise<void>) => {
            const account = current.platforms.find(p => p.platform === platform && p.profileId && !blockedProfiles.has(p.profileId)); if (!account?.profileId) throw Error('PROFILE_NOT_FOUND');
            return input.withConversationWindow!(account.profileId, job);
          } } : {}),
          onProgress: value => { current.opportunity = value; saveRun(); } });
        current.state = 'RUNNING'; current.finishedAt = null;
        for (const item of current.platforms) { item.state = 'QUEUED'; item.reason = null; }
        saveRun(); work = execute(true); launched = true; void work.catch(() => {});
        return await getState();
      } catch (error) {
        if (!launched) { try { await closePipeline(); } finally { run = previousState; saveRun(); } }
        throw error;
      }
      finally { if (!launched) await input.access?.end(); starting = false; }
    },
    results() {
      if (!run || active(run) || starting || executing) throw Error('RESULTS_UNAVAILABLE');
      const opportunity = cachedOpportunity(run);
      return { run: presentedRun()!, ...exportRows(run), ...(opportunity ? { opportunity } : {}) };
    },
    async snapshotResults() {
      if (!run || starting || (active(run) && !pipeline)) throw Error('RESULTS_UNAVAILABLE');
      const currentRun = structuredClone(run), currentPipeline = pipeline;
      const raw = exportRows(run);
      if (currentPipeline) {
        const exported = await exportPipeline(currentPipeline, currentRun.outputDirectory);
        currentRun.opportunity = exported.progress;
        return { run: currentRun, ...raw, opportunity: exported };
      }
      const opportunity = cachedOpportunity(currentRun);
      return { run: presentedRun()!, ...raw, ...(opportunity ? { opportunity } : {}) };
    },
    outputDirectory() { if (!run) throw Error('RESULTS_UNAVAILABLE'); return run.outputDirectory; },
    async shutdown() { stopped = true; await pipeline?.stop(); await work?.catch(() => {}); await closePipeline(); await input.access?.end(); },
    async settled() { await work; },
  };
}
