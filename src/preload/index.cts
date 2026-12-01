import type { ProductionApi, UserConfig, Platform } from '../shared/production-api.js';
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
const api: ProductionApi = Object.freeze({
  projects: Object.freeze({
    state: () => ipcRenderer.invoke('csd:projects:state'),
    create: (input: Parameters<ProductionApi['projects']['create']>[0]) => ipcRenderer.invoke('csd:projects:create', input),
    update: (input: Parameters<ProductionApi['projects']['update']>[0]) => ipcRenderer.invoke('csd:projects:update', input),
    remove: (input: { id: string }) => ipcRenderer.invoke('csd:projects:remove', input),
    select: (input: { id: string }) => ipcRenderer.invoke('csd:projects:select', input),
    register: (input: { username: string; password: string }) => ipcRenderer.invoke('csd:projects:register', input),
    login: (input: { username: string; password: string }) => ipcRenderer.invoke('csd:projects:login', input),
    logout: () => ipcRenderer.invoke('csd:projects:logout'),
    sync: () => ipcRenderer.invoke('csd:projects:sync'),
  }),
  geminiKey: Object.freeze({
    status: () => ipcRenderer.invoke('csd:gemini-key:status'),
    save: (input: { key: string }) => ipcRenderer.invoke('csd:gemini-key:save', input),
    remove: () => ipcRenderer.invoke('csd:gemini-key:remove'),
  }),
  getState: () => ipcRenderer.invoke('csd:state'),
  saveConfig: (input: UserConfig) => ipcRenderer.invoke('csd:config', input),
  login: (input: Parameters<ProductionApi['login']>[0]) => ipcRenderer.invoke('csd:login', input),
  removeProfile: (input: Parameters<ProductionApi['removeProfile']>[0]) => ipcRenderer.invoke('csd:profile:remove', input),
  prepareCampaign: () => ipcRenderer.invoke('csd:campaign:prepare'),
  continueCampaign: (request: import('../shared/semantic-intent.js').ContinueCampaignRequest) => ipcRenderer.invoke('csd:campaign:continue', request),
  updateCampaign: (input: Parameters<ProductionApi['updateCampaign']>[0]) => ipcRenderer.invoke('csd:campaign:update', input),
  saveCampaignPreset: (input: Parameters<ProductionApi['saveCampaignPreset']>[0]) => ipcRenderer.invoke('csd:preset:save', input),
  applyCampaignPreset: (input: Parameters<ProductionApi['applyCampaignPreset']>[0]) => ipcRenderer.invoke('csd:preset:apply', input),
  listRetainedSources: () => ipcRenderer.invoke('csd:retained:list'),
  chooseRetainedSourceRoot: () => ipcRenderer.invoke('csd:retained:choose-root'),
  startRetained: (input: Parameters<ProductionApi['startRetained']>[0]) => ipcRenderer.invoke('csd:retained:start', input),
  start: (input: Parameters<ProductionApi['start']>[0]) => ipcRenderer.invoke('csd:start', input),
  stop: () => ipcRenderer.invoke('csd:stop'),
  resume: () => ipcRenderer.invoke('csd:resume'),
  exportResults: (input: { format: 'json' | 'xlsx'; group?: 'SUITABLE' | 'NOT_SUITABLE' | 'NOT_YET' | 'UNRELATED' }) => ipcRenderer.invoke('csd:export', input),
  openOutput: () => ipcRenderer.invoke('csd:open-output'),
  openPost: (input: { url: string }) => ipcRenderer.invoke('csd:open-post', input),
});
contextBridge.exposeInMainWorld('csd', api);
