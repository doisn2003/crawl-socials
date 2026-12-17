import { app, BrowserWindow, dialog, ipcMain, nativeTheme, powerMonitor, session, shell } from 'electron';
import { existsSync, mkdirSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createDiscoveryStore, exportDigest } from '../infrastructure/storage/discovery-store.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { createProjectWorkspace } from '../infrastructure/projects/workspace.js';
import { runtimePaths } from '../infrastructure/config/runtime-paths.js';
import { createBrowserProfiles } from '../infrastructure/browser/profile-repository.js';
import { sampleResources, sharedWindows } from '../application/window-scheduler.js';
import { createBrowserHost } from '../infrastructure/browser/browser-host.js';
import { createElectronSecretStore } from '../infrastructure/secrets/electron-secret-store.js';
import { createProductionService } from '../application/production-service.js';
import type { CollectorInput, CollectorReceipt } from '../application/production-service.js';
import { exportSocialWorkbook } from '../infrastructure/export/social-workbook.js';
import { exportOpportunityWorkbook, selectOpportunityExport, deliveredOpportunityRoots } from '../infrastructure/export/opportunity-workbook.js';
import type { ConversationClassification } from '../domain/conversation-decision.js';
import { allowDesktopRequest } from './ipc-policy.js';
import { createGeminiKeySettings } from '../application/gemini-key-settings.js';
import { resolveGeminiApiKey } from '../infrastructure/llm/gemini-gateway.js';
import { createCampaignModelGateway } from '../infrastructure/llm/campaign-model-gateway.js';
import { createOpportunityPipeline } from '../application/opportunity-pipeline.js';
import { prepareSemanticDraft, continueSemanticDraft } from '../application/campaign-drafts.js';
import { runParallelCollectors } from '../application/parallel-collector.js';
import { createUserConfigStore, parseUserConfig } from '../infrastructure/config/user-config.js';
import { isBrowserProfileId } from '../domain/browser-profile.js';
import type { Platform, UiDraftSnapshot, UserConfig } from '../shared/production-api.js';
import { throughput, GEMINI_35_PROJECT_LIMITS } from '../shared/throughput.js';
import { createRequestScheduler, type RequestScheduler } from '../infrastructure/llm/request-scheduler.js';
import { unassessedGateway } from '../application/filter-policy.js';
import { createDurableSpend, REBUILD_MODEL } from '../infrastructure/llm/durable-spend.js';
import { DEFAULT_USER_SPEND_LIMITS } from '../shared/collection-limits.js';
import { startLocalBridge, type LocalBridgeHandle } from './local-bridge.js';

async function bootstrap() {
  const paths = runtimePaths(app.getPath('appData'));
  for (const [name, directory] of Object.entries(paths)) {
    mkdirSync(directory, { recursive: true });
    app.setPath(name as 'userData' | 'sessionData' | 'logs' | 'crashDumps', directory);
  }
  app.setName('FindLink'); app.setAppUserModelId('io.csd.desktop');
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
  app.commandLine.appendSwitch('media-cache-size', String(16 * 1024 * 1024));
  let window: BrowserWindow | null = null;
  app.on('second-instance', () => { window?.restore(); window?.show(); window?.focus(); });
  await app.whenReady(); nativeTheme.themeSource = 'light';
  sharedWindows.configureSampler(() => {
    const base = sampleResources();
    const tabMemory = app.getAppMetrics()
      .filter(metric => metric.type === 'Tab')
      .map(metric => metric.memory.workingSetSize * 1024)
      .sort((a, b) => b - a);
    const collectionTabs = tabMemory.slice(0, Math.max(0, tabMemory.length - 1));
    return {
      ...base,
      ...(collectionTabs.length ? {
        rendererMemoryBytes: collectionTabs.reduce((sum, bytes) => sum + bytes, 0),
        rendererCount: collectionTabs.length,
      } : {}),
    };
  });
  const environmentFile = process.env.CSD_ENV_FILE || join(process.env.PORTABLE_EXECUTABLE_DIR || (app.isPackaged ? dirname(app.getPath('exe')) : process.cwd()), '.env');
  if (existsSync(environmentFile)) process.loadEnvFile(environmentFile);
  const projects = await createProjectWorkspace({ directory: join(paths.userData, 'data'),
    secretStore: createElectronSecretStore(join(paths.userData, 'secrets')),
    ...(process.env.DATABASE_URL ? { databaseUrl: process.env.DATABASE_URL } : {}) });
  const environmentKey = resolveGeminiApiKey();
  const geminiKey = await createGeminiKeySettings(createElectronSecretStore(join(paths.userData, 'secrets')), () => environmentKey, { preferEnvironment: true });
  const appConfig = createUserConfigStore(join(paths.userData, 'data'));
  const machineSpendLimits = () => appConfig.read().spendLimits ?? DEFAULT_USER_SPEND_LIMITS;
  const spending = createDurableSpend({ envelope: () => ({ scope: 'USER', model: REBUILD_MODEL,
    ...machineSpendLimits() }) });
  const schedulers = new Map<string, RequestScheduler>();
  const schedulerForModel = (model: string) => {
    const policy = throughput(appConfig.read().performance);
    // Local conservative pacing for the selected Lite model, not a claim about provider quota.
    const limits = model === REBUILD_MODEL ? { concurrency: 2, rpm: 60, inputTpm: 200_000, rpd: 10_000 }
      : model === 'gemini-3.5-flash-lite'
      ? { ...GEMINI_35_PROJECT_LIMITS, concurrency: policy.modelConcurrency }
      : { concurrency: 1, rpm: 13, inputTpm: 200_000, rpd: 500 };
    let scheduler = schedulers.get(model);
    if (!scheduler) { scheduler = createRequestScheduler(limits, { stateFile: join(paths.userData, 'data', 'rate-limits', model + '.json') }); schedulers.set(model, scheduler); }
    else scheduler.configure(limits);
    return scheduler;
  };
  const profiles = createBrowserProfiles(join(paths.userData, 'data'));
  const browserHost = createBrowserHost({ profiles, secrets: createElectronSecretStore(join(paths.userData, 'secrets')),
    journalDirectory: join(paths.userData, 'data', 'session-snapshots'), manualLoginEnabled: true, backgroundThrottling: false,
    onRendererGone: ({ reason }) => sharedWindows.reportPressure(reason === 'oom' ? 'RENDERER_OOM' : 'RENDERER_CRASHED') });
  const createService = () => createProductionService({ directory: projects.activeDirectory(), version: app.getVersion(), host: browserHost, spendingStatus: () => spending.status(),
    createOpportunity: value => createOpportunityPipeline({ ...value, classificationWorkers: 2, assessmentCacheDirectory: join(projects.activeDirectory(), 'assessment-cache'), gateway: value.config.filterMode === 'OFF' ? unassessedGateway : createCampaignModelGateway({ directory: join(value.directory, 'opportunity'), budgetUsd: value.config.budgetUsd, apiKey: geminiKey.current, schedulerForModel, spending }) }),
    // Retry a failed 2.5 draft with the currently selected model while retaining
    // its original directory and spending history. Historical crawl recipes stay pinned.
    prepareCampaignDraft: value => prepareSemanticDraft({ ...value, gatewayFactory: options => createCampaignModelGateway({ ...options, primaryModel: REBUILD_MODEL,
      selectionReason: 'REBUILD_SELECTED_MODEL', apiKey: geminiKey.current, schedulerForModel, spending }) }),
    continueCampaignDraft: value => continueSemanticDraft({ ...value, gatewayFactory: options => createCampaignModelGateway({ ...options, primaryModel: REBUILD_MODEL,
      selectionReason: 'REBUILD_SELECTED_MODEL', apiKey: geminiKey.current, schedulerForModel, spending }) }),
    async collect(value: CollectorInput): Promise<CollectorReceipt> {
      const moduleUrl = new URL('../collectors/' + value.platform + '-collector.mjs', import.meta.url).href;
      const runner = await import(moduleUrl) as Record<string, (options: object) => Promise<CollectorReceipt>>;
      const collect = runner[value.platform === 'facebook' ? 'runFacebookCollector' : 'runThreadsCollector'];
      if (!collect) throw Error('COLLECTOR_UNAVAILABLE');
      return runParallelCollectors(value, (worker, workerId) => collect({ ...worker,
        host: workerId ? browserHost.forWorker(workerId) : browserHost }), sharedWindows);
    },
    async collectConversation(value) {
      const moduleUrl = new URL('../collectors/conversation-collector.mjs', import.meta.url).href;
      const runner = await import(moduleUrl) as { collectConversation(input: object): Promise<unknown> };
      return runner.collectConversation(value);
    },
    async resolveThreadsReplyRoot(value) {
      const moduleUrl = new URL('../collectors/conversation-collector.mjs', import.meta.url).href;
      const runner = await import(moduleUrl) as { resolveThreadsReplyRoot(input: object): Promise<import('../application/opportunity-pipeline.js').ReplyRootResolveReceipt> };
      return runner.resolveThreadsReplyRoot(value);
    },
    async withKeywordCommentWindow(profileId, platform, shouldStop, work) {
      const lease = await sharedWindows.acquire(platform, false, shouldStop, profileId, true);
      const worker = browserHost.forWorker('keyword-comments');
      try {
        if (shouldStop()) throw Error('USER_STOP');
        if (!(await browserHost.sessionStatus(profileId))) throw Error('LOGIN_REQUIRED');
        if (shouldStop()) throw Error('USER_STOP');
        await worker.open(profileId);
        const target = worker.observerTarget(profileId); if (!target) throw Error('PROFILE_UNAVAILABLE');
        await work(target.contents);
      } finally { try { await worker.close(profileId); } finally { lease.release(); } }
    },
    async withConversationWindow(profileId, work) {
      const profile = await profiles.get(profileId);
      const lease = await sharedWindows.acquire(profile.platform || 'facebook', false, () => closing, profileId, true);
      try {
        if (!(await browserHost.sessionStatus(profileId))) throw Error('LOGIN_REQUIRED');
        await browserHost.open(profileId);
        const target = browserHost.observerTarget(profileId); if (!target) throw Error('PROFILE_UNAVAILABLE');
        await work(target.contents);
      } finally { try { await browserHost.close(profileId); } finally { lease.release(); } }
    } });
  let service = createService();
  let discoveryStore = createDiscoveryStore(join(projects.activeDirectory(), 'discovery.sqlite'));
  let backupTimer: ReturnType<typeof setInterval> | null = null;
  let projectChanging = false;
  let backgroundBackup: { controller: AbortController; done: Promise<unknown> } | null = null;
  let projectWork: Promise<unknown> | null = null;
  let localBridge: LocalBridgeHandle | null = null;
  let liveUiDraft: { projectId: string; config: UserConfig; selectedProfiles: { platform: Platform; profileId: string }[] } | null = null;
  let closing = false, shutdownComplete = false;
  async function boundedWait(work: Promise<unknown>, ms: number) {
    work.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  async function stopBackgroundBackup() {
    const backup = backgroundBackup;
    if (!backup) return;
    backup.controller.abort(Error('PROJECT_BACKUP_CANCELLED'));
    await boundedWait(backup.done, 6000);
  }
  app.on('before-quit', event => {
    if (shutdownComplete) return;
    event.preventDefault(); if (closing) return; closing = true;
    if (backupTimer) clearInterval(backupTimer);
    void stopBackgroundBackup()
      .then(() => boundedWait(localBridge?.close() ?? Promise.resolve(), 2000))
      .then(() => boundedWait(Promise.resolve(projectWork), 4000))
      .then(() => boundedWait(service.shutdown(), 4000))
      .then(() => boundedWait(browserHost.shutdown(), 4000))
      .then(async () => {
        discoveryStore.close();
        await projects.sync({ signal: AbortSignal.timeout(3000) }).catch(() => {});
        await boundedWait(projects.close(), 3000);
        shutdownComplete = true; app.quit();
      }).catch(() => { console.error('CSD_SESSION_SAVE_FAILED'); app.exit(1); });
  });
  app.on('window-all-closed', () => app.quit());
  powerMonitor.on('suspend', () => { void service.stop().catch(() => {}); });
  const uiSession = session.fromPartition('csd-ui');
  for (const current of [session.defaultSession, uiSession]) {
    current.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    current.setPermissionCheckHandler(() => false);
    current.on('will-download', event => event.preventDefault());
    current.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !['file:', 'about:', 'data:'].includes(new URL(details.url).protocol) }));
  }
  const uiFile = fileURLToPath(new URL('../renderer/index.html', import.meta.url)), uiUrl = pathToFileURL(uiFile).href;
  window = new BrowserWindow({ title: 'FindLink', width: 1240, height: 940, minWidth: 780, minHeight: 650,
    icon: fileURLToPath(new URL('../renderer/findlink-mark.png', import.meta.url)),
    show: false, backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: { preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)), session: uiSession,
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false } });
  const mainWindow = window;
  mainWindow.removeMenu();
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { window = null; app.quit(); });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.on('will-redirect', event => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  let exporting = false, choosingRetainedRoot = false;
  let keyChanging = false, modelCommands = 0;
  async function modelCommand<T>(work: () => Promise<T>): Promise<T> {
    if (keyChanging) throw Error('GEMINI_KEY_BUSY');
    modelCommands++; try { return await work(); } finally { modelCommands--; }
  }
  const isServiceActive = async () => {
    const state = await service.getState();
    return state.run?.state === 'RUNNING' || state.run?.state === 'STOPPING'
      || state.run?.opportunity?.watchActive === true || state.run?.opportunity?.assessmentActive === true
      || Boolean(state.campaignDraftPreparing);
  };
  const requireIdleForKey = async () => {
    if (await isServiceActive()) throw Error('GEMINI_KEY_RUN_ACTIVE');
  };
  async function changeKey(work: () => Promise<unknown>) {
    if (keyChanging || modelCommands) throw Error('GEMINI_KEY_BUSY');
    keyChanging = true;
    try { await requireIdleForKey(); return await work(); } finally { keyChanging = false; }
  }
  function projectCommand(work: () => Promise<unknown>) {
    if (projectChanging || modelCommands || exporting || choosingRetainedRoot || keyChanging) throw Error('PROJECT_BUSY');
    projectChanging = true;
    const task = (async () => {
      try {
        const state = await service.getState();
        if (state.run && (['RUNNING', 'STOPPING'].includes(state.run.state) || state.run.opportunity?.watchActive || state.run.opportunity?.assessmentActive) || state.campaignDraftPreparing) throw Error('PROJECT_RUN_ACTIVE');
        await stopBackgroundBackup();
        await boundedWait(service.shutdown(), 5000);
        discoveryStore.close();
        try { return await work(); }
        finally {
          liveUiDraft = null;
          service = createService();
          discoveryStore = createDiscoveryStore(join(projects.activeDirectory(), 'discovery.sqlite'));
        }
      } finally { projectChanging = false; }
    })();
    projectWork = task;
    return task;
  }
  const handlers: Record<string, (value?: unknown) => unknown> = {
    'csd:projects:state': () => projects.state(),
    'csd:projects:create': value => projectCommand(() => projects.create(value as never)),
    'csd:projects:update': value => projectCommand(() => projects.update(value as never)),
    'csd:projects:remove': value => projectCommand(() => projects.remove(value as never)),
    'csd:projects:select': value => projectCommand(() => projects.select(value as never)),
    'csd:projects:register': value => projectCommand(() => projects.register(value as never)),
    'csd:projects:login': value => projectCommand(() => projects.login(value as never)),
    'csd:projects:logout': () => projectCommand(() => projects.logout()),
    'csd:projects:sync': () => projectCommand(() => projects.sync({ pull: true })),
    'csd:gemini-key:status': () => geminiKey.status(),
    'csd:gemini-key:save': value => changeKey(() => geminiKey.save(value)),
    'csd:gemini-key:remove': () => changeKey(() => geminiKey.remove()),
    'csd:state': async () => {
      const state = await service.getState();
      return { ...state, config: { ...state.config, spendLimits: machineSpendLimits() } };
    },
    'csd:config': value => {
      const { spendLimits, ...projectConfig } = parseUserConfig(value);
      const config = service.saveConfig(projectConfig);
      const previous = machineSpendLimits();
      if (spendLimits && (spendLimits.totalUsd !== previous.totalUsd || spendLimits.dailyUsd !== previous.dailyUsd)) {
        appConfig.save({ ...appConfig.read(), spendLimits });
      }
      return { ...config, spendLimits: machineSpendLimits() };
    },
    'csd:login': value => service.login(value),
    'csd:profile:remove': value => service.removeProfile(value),
    'csd:campaign:prepare': () => modelCommand(() => service.prepareCampaign()),
    'csd:campaign:continue': value => modelCommand(() => service.continueCampaign(value)),
    'csd:campaign:update': value => service.updateCampaign(value),
    'csd:preset:save': value => service.saveCampaignPreset(value),
    'csd:preset:apply': value => service.applyCampaignPreset(value),
    'csd:ui-draft': value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('CONFIG_INVALID');
      const v = value as Partial<UiDraftSnapshot>;
      const { spendLimits: _spendLimits, ...parsedConfig } = parseUserConfig(v.config);
      const selectedProfiles = Array.isArray(v.selectedProfiles)
        ? v.selectedProfiles
          .filter((item): item is { platform: Platform; profileId: string } =>
            !!item && typeof item === 'object'
            && (item.platform === 'facebook' || item.platform === 'threads')
            && isBrowserProfileId(item.profileId))
          .slice(0, 50)
        : [];
      liveUiDraft = { projectId: projects.state().activeProjectId, config: parsedConfig, selectedProfiles };
    },
    'csd:external-plan:import': value => modelCommand(() => {
      backgroundBackup?.controller.abort(Error('PROJECT_BACKUP_CANCELLED'));
      const currentProjectId = projects.state().activeProjectId;
      const uiDraft = liveUiDraft?.projectId === currentProjectId ? liveUiDraft : null;
      return service.importExternalPlan(value, uiDraft ? { uiConfig: uiDraft.config, uiSelectedProfiles: uiDraft.selectedProfiles } : {});
    }),
    'csd:retained:list': () => service.listRetainedSources(),
    'csd:retained:choose-root': async () => {
      if (choosingRetainedRoot) throw Error('RETAINED_PICKER_BUSY');
      choosingRetainedRoot = true;
      try {
        const choice = await dialog.showOpenDialog(mainWindow, { title: 'Chọn thư mục dữ liệu FindLink đã lưu',
          properties: ['openDirectory'], buttonLabel: 'Dùng nguồn dữ liệu này' });
        if (choice.canceled || choice.filePaths.length !== 1) return null;
        return service.registerRetainedSourceRoot(choice.filePaths[0]!);
      } finally { choosingRetainedRoot = false; }
    },
    'csd:retained:start': value => modelCommand(() => { backgroundBackup?.controller.abort(Error('PROJECT_BACKUP_CANCELLED')); return service.startRetained(value); }),
    'csd:start': value => modelCommand(() => { backgroundBackup?.controller.abort(Error('PROJECT_BACKUP_CANCELLED')); return service.start(value); }),
    'csd:stop': () => service.stop(),
    'csd:resume': () => modelCommand(() => { backgroundBackup?.controller.abort(Error('PROJECT_BACKUP_CANCELLED')); return service.resume(); }),
    'csd:open-post': async value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join() !== 'url' || typeof (value as { url: unknown }).url !== 'string') throw Error('POST_URL_INVALID');
      const url = new URL((value as { url: string }).url);
      if (url.protocol !== 'https:' || url.username || url.password || !['facebook.com', 'www.facebook.com', 'm.facebook.com', 'threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'].includes(url.hostname) || /\/(?:l\.php|login|logout)(?:\/|$)/.test(url.pathname)) throw Error('POST_URL_INVALID');
      await shell.openExternal(url.href);
    },
    'csd:open-output': async () => {
      const error = await shell.openPath(service.outputDirectory()); if (error) throw Error('OUTPUT_OPEN_FAILED');
    },
    'csd:export': async value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !['format', 'format,group'].includes(Object.keys(value).sort().join()) ||
          !['json', 'xlsx'].includes(String((value as { format: unknown }).format))) throw Error('EXPORT_INPUT_INVALID');
      const group = (value as { group?: ConversationClassification }).group;
      if (group !== undefined && !['SUITABLE', 'NOT_SUITABLE', 'NOT_YET', 'UNRELATED'].includes(group)) throw Error('EXPORT_INPUT_INVALID');
      if (exporting) throw Error('EXPORT_BUSY');
      exporting = true;
      try {
        const format = (value as { format: 'json' | 'xlsx' }).format, result = await service.snapshotResults();
        const choice = await dialog.showSaveDialog(mainWindow, { title: format === 'xlsx' ? 'Xuất kết quả Excel' : 'Xuất kết quả JSON',
          defaultPath: join(app.getPath('downloads'), 'FindLink-' + result.run.id + (result.opportunity ? '-' + (group ?? 'ALL') : '') + '.' + format),
          filters: [{ name: format === 'xlsx' ? 'Excel Workbook' : 'JSON', extensions: [format] }] });
        if (choice.canceled || !choice.filePath) return { canceled: true, path: null };
        const staged = choice.filePath + '.csd-' + randomUUID() + '.' + format;
        const exported = result.opportunity ? selectOpportunityExport(result.opportunity, group) : null;
        if (format === 'xlsx') {
          if (exported) await exportOpportunityWorkbook(staged, exported);
          else await exportSocialWorkbook(staged, result.facebook, result.threads);
        } else writeFileSync(staged, JSON.stringify(exported ?? result, null, 2), { flush: true });
        const savedExports = join(projects.activeDirectory(), 'exports');
        mkdirSync(savedExports, { recursive: true });
        copyFileSync(staged, join(savedExports, result.run.id + '-' + (group ?? 'ALL') + '-' + randomUUID() + '.' + format));
        const roots = exported ? deliveredOpportunityRoots(exported) : [];
        const receipt = roots.length ? discoveryStore.prepareExport(result.run.id, roots, choice.filePath, exportDigest(staged)) : null;
        renameSync(staged, choice.filePath);
        if (receipt) discoveryStore.completeExport(receipt);
        return { canceled: false, path: choice.filePath };
      } finally { exporting = false; }
    },
  };
  const noPayload = new Set(['csd:gemini-key:status', 'csd:gemini-key:remove', 'csd:state', 'csd:stop', 'csd:resume', 'csd:open-output', 'csd:campaign:prepare', 'csd:retained:list', 'csd:retained:choose-root']);
  for (const channel of ['csd:projects:state', 'csd:projects:logout', 'csd:projects:sync']) noPayload.add(channel);
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (closing || !allowDesktopRequest({ senderId: event.sender.id, expectedSenderId: mainWindow.webContents.id,
      isMainFrame: event.senderFrame === event.sender.mainFrame, frameUrl: event.senderFrame?.url || '', expectedUrl: uiUrl, args: [] }) ||
      args.length !== (noPayload.has(channel) ? 0 : 1)) throw Error('IPC_DENIED');
    if (projectChanging && channel !== 'csd:projects:state') throw Error('PROJECT_BUSY');
    return handler(args[0]);
  });
  app.once('will-quit', () => { for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel); });
  backupTimer = setInterval(() => {
    if (closing || projectChanging || backgroundBackup) return;
    void (async () => {
      try {
        if (await isServiceActive()) return;
      } catch { return; }
      if (closing || projectChanging || backgroundBackup) return;
      const controller = new AbortController();
      const entry = {
        controller,
        done: projects.sync({ signal: controller.signal }).catch(() => {}).finally(() => {
          if (backgroundBackup === entry) backgroundBackup = null;
        }),
      };
      backgroundBackup = entry;
    })();
  }, 30000);
  backupTimer.unref();
  await mainWindow.loadFile(uiFile);
  if (process.env.FINDLINK_DISABLE_LOCAL_BRIDGE !== '1') {
    try {
      localBridge = await startLocalBridge({
        userDataDirectory: paths.userData,
        version: app.getVersion(),
        isBusy: () => closing || projectChanging || keyChanging,
        getProjectState: () => projects.state(),
        getProductionState: async () => {
          const state = await service.getState();
          const currentProjectId = projects.state().activeProjectId;
          const uiDraft = liveUiDraft?.projectId === currentProjectId ? liveUiDraft : null;
          return {
            ...state,
            config: { ...(uiDraft ? uiDraft.config : state.config), spendLimits: machineSpendLimits() },
          };
        },
        getSelectedProfiles: () => {
          const currentProjectId = projects.state().activeProjectId;
          return liveUiDraft?.projectId === currentProjectId ? liveUiDraft.selectedProfiles : [];
        },
        importExternalPlan: value => modelCommand(() => {
          backgroundBackup?.controller.abort(Error('PROJECT_BACKUP_CANCELLED'));
          const currentProjectId = projects.state().activeProjectId;
          const uiDraft = liveUiDraft?.projectId === currentProjectId ? liveUiDraft : null;
          return service.importExternalPlan(value, uiDraft ? { uiConfig: uiDraft.config, uiSelectedProfiles: uiDraft.selectedProfiles } : {});
        }),
        stopRun: () => service.stop(),
        onStarted: () => {
          if (window && !window.isDestroyed()) {
            if (window.isMinimized()) window.restore();
            window.show();
          }
        },
      });
    } catch {
      console.error('CSD_LOCAL_BRIDGE_FAILED');
    }
  }
}
void bootstrap().catch(() => {
  console.error('CSD_STARTUP_FAILED');
  dialog.showErrorBox('FindLink không thể khởi động', 'Không thể mở dữ liệu ứng dụng hoặc cửa sổ FindLink. Dữ liệu và phiên đăng nhập hiện có được giữ nguyên.');
  app.exit(1);
});
