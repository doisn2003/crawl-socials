import type { OpportunityPreview, Platform, PlatformRun, ProductionApi, ProductionState, RunState, UserConfig } from '../shared/production-api.js';
import { bindLivePostList } from './live-post-list.js';
import { allocatePlatformTargets } from '../shared/platform-targets.js';
import { createCampaignPlanner } from './campaign-planner.js';
import { bindGeminiKeySettings } from './gemini-key-settings.js';
import { modelPauseMessage } from '../shared/model-status.js';
import { collectionResourceNotice, memoryPauseMessage } from '../shared/collection-resources.js';
import { filterModeAtPercent, restoreFilterPercent, type FilterMode } from '../shared/filter-policy.js';
import { DEFAULT_TIME_RANGE, formatTimeRangePreview, isCollectionTimeRange, timeRangeAtIndex, timeRangeIndex, type CollectionTimeRange } from '../shared/time-range.js';
import { MAX_RESULT_TARGET, MAX_RAW_POSTS, MAX_SEARCH_QUERIES, DEFAULT_RAW_CAP, DEFAULT_RUN_BUDGET_USD, DEFAULT_USER_SPEND_LIMITS } from '../shared/collection-limits.js';
import { planAndStart } from './start-workflow.js';
import { bindProjectManager } from './project-manager.js';
import { bindManagedStarter, formatCredits } from './managed-starter.js';
import { CREDITS_PER_USD } from '../shared/managed.js';

declare global { interface Window { readonly csd: ProductionApi; } }

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error('UI_ELEMENT_MISSING: ' + id);
  return node as T;
}
const platforms: Platform[] = ['facebook', 'threads'];
const platformNames: Record<Platform, string> = { facebook: 'Facebook', threads: 'Threads' };
const keywords = element<HTMLTextAreaElement>('keywords');
const performanceMode = element<HTMLSelectElement>('performance-mode');
const minimumPosts = element<HTMLInputElement>('minimum-posts');
const intentEnabled = element<HTMLInputElement>('opportunity-enabled');
const campaignPrompt = element<HTMLTextAreaElement>('campaign-prompt');
const brandContext = element<HTMLTextAreaElement>('brand-context');
const suitableTarget = element<HTMLInputElement>('suitable-target');
const filterMode = element<HTMLInputElement>('filter-mode');
const timeRangeInput = element<HTMLInputElement>('time-range');
const languageScope = element<HTMLSelectElement>('content-language');
const spendTotal = element<HTMLInputElement>('spend-total'), spendDaily = element<HTMLInputElement>('spend-daily');
const currentFilter = (): FilterMode => filterModeAtPercent(filterMode.valueAsNumber);
const currentTimeRange = (): CollectionTimeRange => timeRangeAtIndex(timeRangeInput.valueAsNumber);
const filterModeLabels: Record<FilterMode, string> = {
  OFF: 'Off, Không lọc', CONSISTENT: 'Consistent, Lọc mở rộng', STANDARD: 'Standard, Lọc tiêu chuẩn', QUALITY: 'Quality, Lọc kỹ',
};
const rawCap = element<HTMLInputElement>('raw-cap');
const modelBudget = element<HTMLInputElement>('model-budget');
const collectComments = element<HTMLInputElement>('collect-comments');
const intentInputs = [intentEnabled, campaignPrompt, brandContext, suitableTarget, filterMode, timeRangeInput, languageScope, rawCap, modelBudget, spendTotal, spendDaily, collectComments];
let resultGroup: 'SUITABLE' | 'NOT_SUITABLE' = 'SUITABLE';
const startButton = element<HTMLButtonElement>('start');
const stopButton = element<HTMLButtonElement>('stop');
const selectedProfileIds = new Set<string>();
const selectedSources = new Set<Platform>();
const loginPending = new Set<Platform>();
let state: ProductionState | null = null;
let connected = false;
let initialized = false;
let configDirty = false;
let editRevision = 0;
let savedConfig = '';
let savePending = 0;
let saveQueue: Promise<boolean> = Promise.resolve(true);
let commandPending = false;
let exportPending = false;
let refreshPending = false;
let stateEpoch = 0;
let lastRunKey = '';
let startPhase: 'IDLE' | 'SAVING' | 'PLANNING' | 'STARTING' = 'IDLE';
let pendingStart: string | null = null;
let projectUi: ReturnType<typeof bindProjectManager> | undefined;

const opportunityNames: Record<string, string> = { DIRECT_NEED: 'Nhu cầu trực tiếp', LATENT_PROBLEM: 'Vấn đề tiềm ẩn', PERSONAL_DESIRE: 'Mong muốn / tâm sự', EXPERIENCE: 'Trải nghiệm', DISCUSSION: 'Thảo luận', INTEREST: 'Sở thích', CONTEXT: 'Bối cảnh liên quan' };
const number = (value: number) => value.toLocaleString('vi-VN');
const key = (value: UserConfig) => JSON.stringify(value);
const active = () => state?.run?.state === 'RUNNING' || state?.run?.state === 'STOPPING'
  || state?.run?.opportunity?.watchActive === true || state?.run?.opportunity?.assessmentActive === true;
function setText(id: string, text: string) { element(id).textContent = text; }
function revealNotice(node: HTMLElement) {
  requestAnimationFrame(() => {
    if (node.hidden || !node.isConnected || !node.textContent?.trim()) return;
    node.tabIndex = -1; node.focus({ preventScroll: true });
    if (!node.classList.contains('floating-toast')) {
      node.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  });
}
const toastTitles: Record<string, string> = {
  'config-error': 'Lưu ý cấu hình tìm kiếm',
  'account-error': 'Lưu ý tài khoản mạng xã hội',
  'run-error': 'Thông báo lượt thu thập',
  'operation-status': 'Thông báo hệ thống',
};
function renderFloatingToast(node: HTMLElement, text: string, failed: boolean, titleText: string) {
  if (!text) {
    delete node.dataset.dismissedMessage;
    node.dataset.rawMessage = '';
    node.hidden = true;
    node.replaceChildren();
    return false;
  }
  if (node.dataset.dismissedMessage === text) return false;
  const changed = node.dataset.rawMessage !== text || node.dataset.state !== (failed ? 'error' : 'success') || node.hidden;
  node.dataset.rawMessage = text;
  node.dataset.state = failed ? 'error' : 'success';
  node.dataset.toastKind = failed ? 'error' : 'success';
  node.hidden = false;

  const iconWrap = document.createElement('span');
  iconWrap.className = 'toast-icon';
  iconWrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', failed ? '#icon-alert' : '#icon-check');
  svg.append(use);
  iconWrap.append(svg);

  const body = document.createElement('div');
  body.className = 'toast-body';
  const title = document.createElement('strong');
  title.className = 'toast-title';
  title.textContent = titleText;
  const message = document.createElement('span');
  message.className = 'toast-message';
  message.textContent = text;
  body.append(title, message);

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Đóng thông báo');
  close.title = 'Đóng thông báo';
  close.textContent = '×';
  close.addEventListener('click', () => {
    node.dataset.dismissedMessage = text;
    node.hidden = true;
  });

  node.replaceChildren(iconWrap, body, close);
  return changed;
}
function setError(id: string, text: string) {
  const node = element(id);
  const changed = renderFloatingToast(node, text, true, toastTitles[id] ?? 'Cần kiểm tra');
  if (text && changed) revealNotice(node);
}
function operation(message: string, failed = false) {
  const node = element('operation-status');
  node.setAttribute('role', failed ? 'alert' : 'status');
  node.setAttribute('aria-live', failed ? 'assertive' : 'polite');
  const changed = renderFloatingToast(node, message, failed, failed ? 'Cần lưu ý' : 'Thông báo');
  if (failed && message && changed) revealNotice(node);
}
function setSaveStatus(message: string, kind: string) {
  const node = element('save-status'); node.textContent = message; node.dataset.state = kind;
}
function readConfig(): UserConfig {
  const totalTarget = Number(suitableTarget.value);
  const safeTarget = Number.isSafeInteger(totalTarget) && totalTarget >= 1 ? totalTarget : 1000;
  const effectiveRawCap = Math.min(MAX_RAW_POSTS, Math.max(DEFAULT_RAW_CAP, safeTarget));
  return {
    filterPercent: filterMode.valueAsNumber,
    spendLimits: { totalUsd: DEFAULT_USER_SPEND_LIMITS.totalUsd, dailyUsd: DEFAULT_USER_SPEND_LIMITS.dailyUsd },
    performance: 'BALANCED',
    keywords: [...new Set(keywords.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))],
    minimumPosts: minimumPosts.value.trim() ? Number(minimumPosts.value) : NaN,
    ...(intentEnabled.checked || state?.config.schemaVersion === 2 ? {
      schemaVersion: 2 as const, opportunity: {
        enabled: true, filterMode: currentFilter(), prompt: campaignPrompt.value, brandContext: brandContext.value,
        languageScope: 'VIETNAMESE',
        timeRange: currentTimeRange(),
        totalTarget,
        rawCap: effectiveRawCap,
        budgetUsd: currentFilter() === 'OFF' ? 0 : DEFAULT_RUN_BUDGET_USD,
        commentsEnabled: false,
      }
    } : {})
  };
}
const weeklyCapUsd = () => managedUi.weeklyBudgetUsd();
function validateConfig(value: UserConfig): string {
  if (value.keywords.length > MAX_SEARCH_QUERIES) return 'Bạn nhập quá nhiều từ khóa (tối đa 240 dòng).';
  if (value.keywords.some(word => word.length > 200)) return 'Mỗi dòng từ khóa không nên dài quá 200 ký tự.';
  if (!Number.isSafeInteger(value.minimumPosts) || value.minimumPosts < 1 || value.minimumPosts > MAX_RESULT_TARGET)
    return 'Hãy nhập số bài muốn nhận hợp lệ (từ 1 trở lên).';
  if (value.opportunity) {
    const o = value.opportunity;
    if (o.enabled && o.filterMode !== 'OFF' && !o.prompt.trim()) return 'Hãy nhập nội dung bạn muốn tìm ở Bước 1.';
    if (!Number.isSafeInteger(o.totalTarget) || o.totalTarget < 1 || o.totalTarget > MAX_RESULT_TARGET)
      return `Số bài muốn nhận cần từ 1 đến ${number(MAX_RESULT_TARGET)}.`;
  }
  return '';
}
function selectableProfiles() {
  return (state?.accounts ?? []).filter(account => selectedSources.has(account.platform)
    && selectedProfileIds.has(account.id) && account.authenticated && !account.persistenceError)
    .map(account => ({ platform: account.platform, profileId: account.id }));
}

function friendlyError(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : String(error);
  const modelPause = modelPauseMessage(text);
  if (modelPause) return modelPause;
  if (/DISCOVERY_BUSY/.test(text)) return 'Đang bắt đầu lượt tìm bài, bạn chờ một chút nhé.';
  if (/CAMPAIGN_INTENT_UNRESOLVED|DRAFT_REQUIRED/.test(text)) return 'Hãy trả lời câu hỏi làm rõ hoặc bấm Bắt đầu thu thập lại nhé.';
  if (/CAMPAIGN_ANSWER_INVALID/.test(text)) return 'Hãy điền câu trả lời trước khi bấm gửi nhé.';
  if (/CAMPAIGN_SEMANTIC_VALIDATION_FAILED/.test(text)) return 'Chưa tạo được danh sách từ khóa phù hợp. Bạn bấm Thử lại kế hoạch nhé.';
  if (/RETAINED_/.test(text))
    return 'Chưa lọc lại được dữ liệu cũ đã chọn. Hãy kiểm tra lại hoặc tạo lượt thu mới nhé.';
  if (/DRAFT_PLAN_COMMITTED/.test(text))
    return 'Yêu cầu này đã được dùng cho lượt trước. Bạn có thể bấm Tiếp tục, hoặc sửa nội dung ở Bước 1 để chạy lượt mới.';
  if (/DRAFT_PREPARATION_INTERRUPTED|DRAFT_PREPARATION_INCOMPLETE/.test(text))
    return 'Lần chuẩn bị trước bị gián đoạn. Bạn bấm Thử lại kế hoạch nhé.';
  if (/DRAFT_CONFIG_MISMATCH|DRAFT_CONFIG_CHANGED|DRAFT_REVISION|DRAFT_STATE|DRAFT_NOT_AVAILABLE|DRAFT_ALREADY_STARTED/.test(text))
    return 'Nội dung tìm kiếm vừa thay đổi. Bạn bấm Bắt đầu thu thập lại để cập nhật nhé.';
  if (/DRAFT_UNSUPPORTED|PRESET_UNSUPPORTED|CLASSIFIER_POLICY_UNSUPPORTED|PLANNER_POLICY_UNSUPPORTED|PLANNER_RECIPE_MISMATCH|CAMPAIGN_FILTER_UPGRADE_REQUIRED|FILTER_RECIPE_MISMATCH/.test(text))
    return 'Yêu cầu cũ không còn khớp phiên bản mới. Bạn hãy chạy một lượt thu mới nhé.';
  if (/CRITERIA|CAMPAIGN_PLAN_INVALID|CAMPAIGN_INVALID|PRESET_.*INVALID/.test(text))
    return 'Nội dung yêu cầu chưa hợp lệ. Hãy kiểm tra lại chữ đã nhập ở Bước 1.';
  if (/MODEL_INVALID|MODEL_SCHEMA|COMPILE|CAMPAIGN_COMPILATION/.test(text))
    return 'Hệ thống AI vừa trả kết quả chưa đúng định dạng. Bạn bấm thử lại giúp nhé.';
  if (/AUTHENTICATION_REQUIRED|LOGIN_REQUIRED|NOT_AUTHENTICATED|PROFILE_NOT_AUTHENTICATED/.test(text))
    return 'Tài khoản Facebook hoặc Threads đã bị đăng xuất. Bạn quay lại Bước 2 đăng nhập lại rồi chạy tiếp nhé.';
  if (/PROFILE_NOT_FOUND|PROFILE_INPUT_INVALID|PROFILE_REMOVE_UNSUPPORTED/.test(text))
    return 'Không tìm thấy tài khoản mạng xã hội bạn vừa chọn. Hãy chọn lại ở Bước 2.';
  if (/SESSION_RECOVERY_REQUIRED|SESSION_SAVE_FAILED|PERSISTENCE/.test(text))
    return 'Không lưu được đăng nhập Facebook/Threads. Hãy tắt app rồi mở lại nhé.';
  if (/RUN_ACTIVE|RUN_IN_PROGRESS|COLLECTOR_BUSY|COLLECTION_BUSY/.test(text))
    return 'Đang có một lượt tìm bài chạy dở. Bạn bấm Dừng trước rồi hãy chạy lượt mới nhé.';
  if (/CONFIG_INVALID|INVALID_CONFIG|SETTINGS_INVALID/.test(text))
    return 'Thông tin ở Bước 1 chưa hợp lệ. Hãy kiểm tra lại nội dung và số bài muốn nhận.';
  if (/NO_RESULTS|RESULTS_UNAVAILABLE/.test(text))
    return 'Chưa có bài viết nào để tải về. Hãy đợi tìm xong bài rồi tải Excel nhé.';
  if (/XLSX_CELL_TEXT_TOO_LONG/.test(text))
    return 'Có bài viết quá dài vượt giới hạn của Excel. Bạn chọn Lưu dữ liệu gốc (.json) để tải đủ nhé.';
  if (/GEMINI_API_KEY_MISSING|MODEL_AUTHENTICATION|MODEL_PERMISSION|MODEL_NOT_AUTHORIZED|MODEL_NOT_AVAILABLE/.test(text))
    return 'Hệ thống lọc bài AI đang tạm gián đoạn. Nhắn cho hỗ trợ FindLink để kiểm tra giúp bạn nhé.';
  if (/MODEL_BUDGET/.test(text))
    return 'Hết credits! Bạn đã dùng hết credits trong tuần này';
  if (/MODEL_BILLING|MODEL_DAILY_QUOTA|MODEL_HTTP_429/.test(text))
    return 'Hệ thống AI đang quá tải hoặc hết hạn mức. Bạn chờ ít phút rồi bấm Tiếp tục nhé.';
  return fallback;
}

function updateControls() {
  if (!state?.managed) geminiKeyUi.refresh();
  managedUi.render();
  const running = active();
  const mode = currentFilter();
  setText('comments-mode-note', mode === 'OFF' ? 'Cần chế độ lọc bài để tìm bình luận ở các bài không phù hợp.'
    : collectComments.checked ? 'Chỉ lưu bình luận khớp từ khóa, tối đa 20 mỗi bài.' : 'Chỉ thu thập bài viết.');
  element('comments-warning').hidden = !collectComments.checked || mode === 'OFF';
  startButton.setAttribute('aria-busy', String(startPhase !== 'IDLE'));
  setText('start-label', { IDLE: pendingStart ? 'Chờ bạn làm rõ yêu cầu' : 'Bắt đầu thu thập', SAVING: 'Đang lưu yêu cầu…', PLANNING: 'Đang phân tích yêu cầu…', STARTING: 'Đang bắt đầu thu thập…' }[startPhase]);
  keywords.disabled = !connected || running || commandPending;
  performanceMode.disabled = minimumPosts.disabled = !connected || running || commandPending;
  for (const input of intentInputs) input.disabled = !connected || running || commandPending;
  const percent = filterMode.valueAsNumber;
  filterMode.setAttribute('aria-valuetext', filterModeLabels[mode]);
  element('filter-slider').style.setProperty('--filter-progress', `${percent}%`);
  element('filter-slider').style.setProperty('--filter-lightness', `${79 - percent * .35}%`);
  element('filter-bands').dataset.mode = mode;
  const range = currentTimeRange();
  const rangeIdx = timeRangeIndex(range);
  const rangePercent = (rangeIdx / 6) * 100;
  const rangePreview = formatTimeRangePreview(range);
  timeRangeInput.setAttribute('aria-valuetext', rangePreview);
  element('time-range-slider').style.setProperty('--time-progress', `${rangePercent}%`);
  element('time-range-slider').style.setProperty('--time-lightness', `${79 - rangePercent * .28}%`);
  element('time-range-labels').dataset.range = range;
  setText('time-range-summary', rangePreview);
  for (const button of document.querySelectorAll<HTMLButtonElement>('.time-range-stop')) {
    button.disabled = !connected || running || commandPending;
  }
  element('opportunity-config').hidden = !intentEnabled.checked;
  element('legacy-config').hidden = currentFilter() !== 'OFF';
  const reuse = element<HTMLSelectElement>('off-saved-queries');
  const plans = savedQueryPlans();
  const plansKey = JSON.stringify(plans);
  if (reuse.dataset.plans !== plansKey) {
    const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Chọn kế hoạch hoặc lượt trước';
    reuse.replaceChildren(placeholder, ...plans.map(plan => { const option = document.createElement('option'); option.value = plan.id; option.textContent = plan.name; return option; }));
    reuse.dataset.plans = plansKey;
  }
  reuse.disabled = !connected || running || commandPending || !plans.length;
  minimumPosts.closest<HTMLElement>('.field')!.hidden = true;
  modelBudget.disabled ||= currentFilter() === 'OFF';
  const weeklyUsd = weeklyCapUsd();
  const managedStatus = managedUi.status();
  if (weeklyUsd !== null) {
    const maxRunCredits = Math.round(weeklyUsd * CREDITS_PER_USD);
    modelBudget.max = String(maxRunCredits);
    if (document.activeElement !== modelBudget && Number(modelBudget.value) > maxRunCredits) {
      modelBudget.value = String(maxRunCredits);
    }
  } else {
    modelBudget.max = '300000';
  }
  collectComments.disabled ||= mode === 'OFF';
  setText('filter-mode-help', {
    OFF: 'Lưu thẳng tất cả bài tìm theo từ khóa bạn gõ, không dùng AI đọc lọc.',
    CONSISTENT: 'Lấy hầu hết bài có liên quan tới chủ đề, kể cả quảng cáo và seeding; chỉ bỏ bài hoàn toàn lạc đề.',
    STANDARD: 'Lấy rộng các bài có nhu cầu, tâm sự, sở thích và bối cảnh liên quan; bỏ bài quảng cáo và lạc đề.',
    QUALITY: 'Chọn lọc gọn các bài hỏi gợi ý, nhu cầu, vấn đề, mong muốn, trải nghiệm và thảo luận thật; bỏ quảng cáo và lạc đề.',
  }[mode]);
  const money = state?.spending;
  const machineControls = element('machine-spend-controls');
  if (weeklyUsd !== null && managedStatus && managedStatus.state !== 'UNAVAILABLE') {
    machineControls.hidden = true;
    const spentUsd = Number(managedStatus.spent) / 1e9;
    const heldUsd = Number(managedStatus.held) / 1e9;
    const availUsd = Number(managedStatus.available) / 1e9;
    setText('spend-status', 'Đã dùng tuần này ' + formatCredits(spentUsd) + ' · Đang giữ ' + formatCredits(heldUsd) + ' · Còn ' + formatCredits(availUsd) + ' / ' + formatCredits(weeklyUsd) + ' (hồi lại mỗi tuần)');
  } else {
    machineControls.hidden = false;
    setText('spend-status', money ? 'Đã dùng ' + formatCredits(money.measuredUsd) + ' · Đang giữ ' + formatCredits(money.heldUsd) + ' · Còn ' + formatCredits(money.remainingUsd) + ' theo giới hạn của máy' : '');
  }
  const config = readConfig();
  const selected = selectableProfiles();
  setText('keyword-count', config.keywords.length ? number(config.keywords.length) + ' từ khóa' : '');
  setText('selected-count', selected.length ? selected.length + ' tài khoản được chọn' : 'Chưa chọn nguồn');
  startButton.disabled = !connected || running || managedUi.blocked() || commandPending || savePending > 0 || exportPending ||
    !(config.opportunity?.enabled && config.opportunity.filterMode !== 'OFF' ? config.opportunity.prompt.trim() : config.keywords.length) || !!validateConfig(config) || !selected.length || loginPending.size > 0
    || (intentEnabled.checked && planner.hasUnsavedEdits()) || (!!pendingStart && state?.campaignDialogue?.plan.state === 'NEEDS_CLARIFICATION');
  startButton.hidden = running;
  stopButton.hidden = !running;
  stopButton.disabled = !connected || commandPending || state?.run?.state === 'STOPPING';
  element<HTMLButtonElement>('resume').hidden = running || !state?.run?.opportunity || state.run.state === 'COMPLETED' || state.run.resultsOnly === true;
  element<HTMLButtonElement>('resume').disabled = !connected || running || commandPending || managedUi.blocked();
  for (const platform of platforms) {
    const platformAccounts = state?.accounts.filter(account => account.platform === platform) || [];
    const readyAccounts = platformAccounts.filter(account => account.authenticated && !account.persistenceError);
    const checkbox = element<HTMLInputElement>('select-' + platform);
    checkbox.disabled = !connected || running || commandPending || loginPending.has(platform) || !readyAccounts.length;
    checkbox.checked = readyAccounts.length > 0 && selectedSources.has(platform);
    element<HTMLButtonElement>('login-' + platform).disabled = !connected || running || commandPending || loginPending.has(platform);
    const card = document.querySelector<HTMLElement>('[data-platform="' + platform + '"]');
    if (card) card.dataset.selected = String(selectedSources.has(platform));
  }
  const hasResults = !!state?.run && state.run.platforms.some(platform => platform.count > 0);
  const exportBlocked = (running && !state?.run?.opportunity) || state?.run?.opportunity?.phase === 'EVALUATION_REFRESH_REQUIRED';
  element<HTMLButtonElement>('export-json').disabled = !connected || exportBlocked || commandPending || exportPending || !hasResults;
  element<HTMLButtonElement>('export-xlsx').disabled = !connected || exportBlocked || commandPending || exportPending || !hasResults;
  element<HTMLSelectElement>('export-scope').disabled = !connected || exportBlocked || commandPending || exportPending || !hasResults;
  element<HTMLButtonElement>('open-output').disabled = !connected || !state?.run?.outputDirectory;
  if (!running && !state?.run) {
    if (mode === 'OFF' && !config.keywords.length) {
      setText('start-help', 'Chế độ Không lọc không dùng AI để tách từ khóa. Hãy nhập ít nhất 1 từ khóa (hoặc chọn kế hoạch đã lưu) ở Bước 1 để bắt đầu thu thập.');
    } else if (!selected.length) {
      setText('start-help', 'Đăng nhập rồi tick chọn ít nhất một nguồn ở Bước 2 để bắt đầu thu thập.');
    } else if (config.opportunity?.enabled) {
      setText('start-help', 'Mục tiêu ' + number(config.opportunity.totalTarget) + ' bài tổng cộng từ các nguồn đã chọn; không chia tỷ lệ mạng.');
    } else {
      setText('start-help', 'Sẵn sàng thu tối thiểu ' + number(config.minimumPosts) + ' bài cho mỗi mạng được chọn.');
    }
  }
  planner.render();
  projectUi?.render();
}

function savedQueryPlans() {
  const plans = (state?.campaignPresets ?? []).map(p => ({ id: p.presetId, name: p.name, queries: p.criteria.queries.map(q => q.text) }));
  if (state?.campaignDraft) plans.unshift({ id: 'current-draft', name: 'Kế hoạch đã lập', queries: state.campaignDraft.criteria.queries.map(q => q.text) });
  if (state?.run?.keywords.length) plans.push({ id: 'previous-run', name: 'Từ khóa của lượt trước', queries: state.run.keywords });
  return plans.filter(plan => plan.queries.length);
}

function renderAccounts() {
  const validReadyIds = new Set((state?.accounts ?? [])
    .filter(account => account.authenticated && !account.persistenceError)
    .map(account => account.id));
  for (const id of [...selectedProfileIds]) {
    if (!validReadyIds.has(id)) selectedProfileIds.delete(id);
  }
  for (const platform of platforms) {
    const accounts = state?.accounts.filter(account => account.platform === platform) || [];
    const readyAccounts = accounts.filter(account => account.authenticated && !account.persistenceError);
    const erroredAccounts = accounts.filter(account => !!account.persistenceError);
    const openingAccount = accounts.some(account => account.open);
    if (readyAccounts.some(account => selectedProfileIds.has(account.id))) selectedSources.add(platform);
    else selectedSources.delete(platform);

    let list = document.getElementById('accounts-list-' + platform);
    if (!list) {
      list = document.createElement('div');
      list.id = 'accounts-list-' + platform;
      list.className = 'account-options';
      element('account-detail-' + platform).after(list);
    }
    const busy = active() || commandPending || loginPending.has(platform);
    const accountKey = JSON.stringify([accounts.map(a => [a.id, a.label, a.authenticated, a.open, a.persistenceError, selectedProfileIds.has(a.id)]), busy]);
    if (list.dataset.key !== accountKey) {
      list.dataset.key = accountKey;
      list.replaceChildren(...accounts.map(account => {
        const row = document.createElement('div');
        row.className = 'account-option-row';
        row.dataset.authenticated = String(account.authenticated && !account.persistenceError);

        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'account-checkbox';
        box.checked = selectedProfileIds.has(account.id);
        box.disabled = busy || !account.authenticated || !!account.persistenceError;
        box.setAttribute('aria-label', 'Chọn ' + account.label);
        box.addEventListener('change', () => {
          pendingStart = null;
          if (box.checked) {
            selectedProfileIds.add(account.id);
            selectedSources.add(platform);
          } else {
            selectedProfileIds.delete(account.id);
            if (!accounts.some(a => selectedProfileIds.has(a.id))) selectedSources.delete(platform);
          }
          updateControls();
        });

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'account-name-button';
        openBtn.textContent = account.label;
        openBtn.title = 'Mở cửa sổ ' + account.label;
        openBtn.disabled = busy;
        openBtn.addEventListener('click', () => {
          if (loginPending.has(platform) || active() || commandPending) return;
          loginPending.add(platform);
          setError('account-error', '');
          renderAccounts();
          updateControls();
          void window.csd.login({ platform, profileId: account.id })
            .then(() => refresh())
            .catch(error => setError('account-error', friendlyError(error, 'Chưa mở được cửa sổ tài khoản. Hãy thử lại.')))
            .finally(() => { loginPending.delete(platform); renderAccounts(); updateControls(); });
        });

        row.append(box, openBtn);

        const rowNote = account.persistenceError ? 'Lỗi phiên'
          : !account.authenticated ? (account.open ? 'Đang mở' : 'Chưa đăng nhập')
          : account.open ? 'Đang mở' : '';
        if (rowNote) {
          const note = document.createElement('span');
          note.className = 'account-row-status';
          note.dataset.error = String(!!account.persistenceError);
          note.textContent = rowNote;
          row.append(note);
        }

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'account-delete-button';
        delBtn.textContent = '×';
        delBtn.title = 'Xóa tài khoản ' + account.label;
        delBtn.setAttribute('aria-label', 'Xóa tài khoản ' + account.label);
        delBtn.disabled = busy;
        delBtn.addEventListener('click', () => {
          if (commandPending || active() || loginPending.has(platform)) return;
          commandPending = true;
          pendingStart = null;
          setError('account-error', '');
          renderAccounts();
          updateControls();
          void window.csd.removeProfile({ profileId: account.id })
            .then(next => {
              selectedProfileIds.delete(account.id);
              stateEpoch++;
              applyState(next);
              operation('Đã xóa và đăng xuất tài khoản ' + account.label + '.');
            })
            .catch(error => setError('account-error', friendlyError(error, 'Chưa xóa được tài khoản. Hãy thử lại.')))
            .finally(() => { commandPending = false; renderAccounts(); updateControls(); });
        });
        row.append(delBtn);

        return row;
      }));

      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'text-button add-account-button';
      add.textContent = '+ Thêm tài khoản';
      add.disabled = busy;
      add.addEventListener('click', () => {
        if (loginPending.has(platform) || active() || commandPending) return;
        loginPending.add(platform);
        setError('account-error', '');
        renderAccounts();
        updateControls();
        void window.csd.login({ platform, createNew: true })
          .then(() => refresh())
          .catch(error => setError('account-error', friendlyError(error, 'Chưa mở được tài khoản mới. Hãy thử lại.')))
          .finally(() => { loginPending.delete(platform); renderAccounts(); updateControls(); });
      });
      list.append(add);
    }

    const status = element('status-' + platform);
    status.dataset.ready = String(readyAccounts.length > 0);
    status.dataset.error = String(readyAccounts.length === 0 && erroredAccounts.length > 0);
    status.textContent = loginPending.has(platform) ? 'Đang mở tài khoản…'
      : readyAccounts.length > 0 ? '● Đã đăng nhập' + (readyAccounts.length > 1 ? ' (' + readyAccounts.length + ')' : '')
      : erroredAccounts.length > 0 ? 'Chưa lưu được đăng nhập' : 'Chưa đăng nhập';

    setText('account-detail-' + platform, readyAccounts.length > 0
      ? 'Ấn vào tên tài khoản để mở cửa sổ hoặc tích chọn để thu thập.'
      : erroredAccounts.length > 0 ? 'Tài khoản chưa sẵn sàng. Hãy đăng nhập lại.'
      : openingAccount ? 'Hoàn tất đăng nhập trong cửa sổ tài khoản.'
      : 'Đăng nhập để chọn mạng này.');

    const label = element<HTMLButtonElement>('login-' + platform).querySelector('span');
    if (label) label.textContent = loginPending.has(platform) ? 'Đang mở cửa sổ…' : 'Mở tất cả';
  }
}

const reasonLabels: Record<string, string> = {
  TARGET_REACHED: 'Đã tìm đủ số bài bạn cần.',
  QUERY_BUDGET_COMPLETE: 'Đã tìm xong tất cả các nhóm từ khóa hiện có.',
  REPLAY_BUDGET_REACHED: 'Đã tìm hết các bài mới ở vị trí hiện tại. Bài đã tìm được vẫn được giữ.',
  QUERIES_COMPLETE: 'Đã tìm hết tất cả từ khóa.',
  RAW_BUDGET_REACHED: 'Đã tìm đủ lượng bài tối đa của lượt này.',
  RAW_PLATFORM_SOFT_CAP_REACHED: 'Đã tạm nhường lượt cho nguồn còn lại để cân bằng bài viết.',
  WEEKLY_CREDITS_EXHAUSTED: 'Hết credits! Bạn đã dùng hết credits trong tuần này',
  STORAGE_RUN_BYTES_REACHED: 'Ổ đĩa tạm đầy cho lượt này. Các bài đã tìm được vẫn được lưu an toàn.',
  STORAGE_DISK_RESERVE_REACHED: 'Ổ đĩa máy tính đang sắp hết chỗ trống. Bạn dọn bớt bộ nhớ rồi bấm Tiếp tục nhé.',
  STORAGE_BACKLOG_BYTES_REACHED: 'Đang chờ lọc bớt bài đã tìm được trước khi tìm tiếp.',
  STORAGE_MEASUREMENT_FAILED: 'Chưa kiểm tra được chỗ trống ổ đĩa. Hãy thử lại sau.',
  STORAGE_SCAN_UNSTABLE: 'Thư mục lưu bài đang bận. Bạn bấm Tiếp tục để chạy lại nhé.',
  STORAGE_SCAN_LIMIT: 'Thư mục lưu bài đang có quá nhiều tệp. Hãy tạo một Project mới để chạy gọn hơn nhé.',
  STORAGE_BACKLOG_SNAPSHOT_MISSING: 'Một phần bài chờ lọc bị gián đoạn khi lưu. Các bài đã lọc xong vẫn còn nguyên.',
  INTENT_TARGET_REACHED: 'Đã tìm đủ số bài phù hợp bạn cần!',
  MODEL_PAUSED: 'Bộ lọc AI vừa tạm dừng. Toàn bộ bài đã tìm được vẫn được lưu an toàn.',
  EVALUATION_REFRESH_REQUIRED: 'Bộ lọc vừa được cập nhật. Bạn bấm Tiếp tục để lọc lại các bài đã lưu nhé.',
  RETAINED_INPUT_COMPLETE: 'Đã lọc xong toàn bộ dữ liệu cũ bạn chọn.',
  RESULTS_STALE_EVALUATION_CONTEXT: 'Kết quả cần được lọc lại theo mức lọc mới.',
  SOURCE_EXHAUSTED: 'Đã tìm hết bài viết hiện có cho các từ khóa này.',
  NO_PROGRESS: 'Không thấy thêm bài viết mới nào nữa.',
  NO_NEW_BATCHES: 'Không thấy thêm bài viết mới nào nữa.',
  USER_STOP: 'Bạn đã bấm dừng.',
  WINDOW_CLOSED: 'Cửa sổ mạng xã hội vừa bị đóng.',
  TARGET_CLOSED: 'Cửa sổ mạng xã hội vừa bị đóng.',
  ACCOUNT_BARRIER: 'Facebook hoặc Threads yêu cầu đăng nhập lại hoặc xác minh. Bạn quay lại Bước 2 mở tài khoản kiểm tra nhé.',
  RUN_DEADLINE: 'Đã chạy hết thời gian tối đa của một lượt. Bạn có thể tải bài hoặc bấm Tiếp tục.',
  DEADLINE: 'Đã chạy hết thời gian tối đa của một lượt. Bạn có thể tải bài hoặc bấm Tiếp tục.',
  NAVIGATION_TIMEOUT: 'Mạng xã hội đang tải quá chậm. Bạn chờ một chút rồi bấm Tiếp tục nhé.',
  RENDERER_OOM: 'Máy tính tạm thiếu bộ nhớ (RAM). Bạn đóng bớt tab trình duyệt hoặc phần mềm nặng rồi bấm Tiếp tục nhé.',
  RENDERER_CRASHED: 'Cửa sổ tìm bài vừa bị gián đoạn bất ngờ. Bài đã tìm vẫn còn nguyên, bạn bấm Tiếp tục là chạy tiếp được.',
  AUTHENTICATION_REQUIRED: 'Tài khoản Facebook hoặc Threads bị đăng xuất. Bạn vào Bước 2 đăng nhập lại nhé.',
  LOGIN_REQUIRED: 'Tài khoản Facebook hoặc Threads bị đăng xuất. Bạn vào Bước 2 đăng nhập lại nhé.',
  APP_SHUTDOWN: 'Ứng dụng vừa được đóng khi đang tìm bài.',
  APP_INTERRUPTED: 'Ứng dụng vừa bị tắt ngang khi đang chạy; các bài đã tìm vẫn được lưu lại.',
  SESSION_SAVE_FAILED: 'Không lưu được đăng nhập Facebook/Threads. Bài đã tìm vẫn được giữ nguyên.',
  PARTIAL_SOURCE_STOPPED: 'Đã dừng sớm sau khi thu được một phần bài; dữ liệu đã được lưu.',
  INTERRUPTED: 'Lượt tìm trước bị gián đoạn giữa chừng.'
};
function reasonText(reason: string | null) {
  if (!reason) return '';
  if (reason === 'RESOURCE_MEMORY_WAIT') return memoryPauseMessage;
  return modelPauseMessage(reason) || reasonLabels[reason] || (reason.startsWith('STORAGE_') ? 'Ổ đĩa máy tính đang thiếu chỗ trống. Bạn dọn bớt rồi bấm Tiếp tục nhé.' : 'Quá trình tìm bài vừa gặp trục trặc nhỏ. Bài đã tìm được vẫn được lưu; bạn có thể bấm Tiếp tục.');
}
const coverageLabels: Record<string, string> = {
  NOT_ATTEMPTED: 'Chưa có lượt kiểm tra bình luận', PARTIAL: 'Đã đọc một phần bình luận',
  EXHAUSTED_VISIBLE: 'Đã đọc hết phần bình luận hiển thị', OBSERVED_EMPTY: 'Chưa thấy bình luận trong lượt đọc',
  INACCESSIBLE: 'Chưa truy cập được bình luận', RETRYABLE_ERROR: 'Chờ đọc lại bình luận'
};
const reviewedRejectionLabels: Record<string, string> = {
  POST_QUALITY_REVIEW_CONFLICT: 'Không phù hợp vì hai lượt AI đưa ra đánh giá mâu thuẫn.',
  POST_QUALITY_REVIEW_UNCONFIRMED: 'Không phù hợp vì lượt kiểm tra lại chưa đủ căn cứ xác nhận.',
};
function createProgress(platform: PlatformRun, target: number, refined = false, global = false): HTMLElement {
  const card = document.createElement('div'); card.className = 'progress-card';
  const top = document.createElement('div'); top.className = 'progress-top';
  const logo = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  logo.classList.add('platform-logo');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', '#icon-' + platform.platform); logo.append(use);
  const name = document.createElement('span'); name.className = 'progress-name'; name.textContent = platformNames[platform.platform];
  const badge = document.createElement('span'); badge.className = 'progress-state'; badge.dataset.state = platform.state;
  badge.textContent = { QUEUED: 'ĐANG CHỜ', RUNNING: state?.run?.mode === 'RETAINED' ? 'ĐANG LỌC LẠI' : 'ĐANG THU', COMPLETED: 'KẾT THÚC', STOPPED: 'ĐÃ DỪNG', FAILED: 'CÓ LỖI' }[platform.state];
  const waitingForMemory = platform.state === 'RUNNING' && platform.resources?.admission === 'WAITING_MEMORY' && platform.resources.active === 0 && platform.resources.queued > 0;
  if (waitingForMemory) badge.textContent = 'ĐANG CHỜ RAM';
  top.append(logo, name, badge);
  const count = document.createElement('p'); count.className = 'progress-count'; count.append(document.createTextNode(number(platform.count) + ' '));
  const denominator = document.createElement('small'); denominator.textContent = (global ? '' : '/ ' + number(target)) + (refined ? ' bài phù hợp' : ' bài đã tìm'); count.append(denominator);
  const bar = document.createElement('progress'); bar.className = 'progress-bar'; bar.max = Math.max(1, target); bar.value = platform.count; bar.hidden = global || target === 0;
  bar.setAttribute('aria-label', 'Tiến độ ' + platformNames[platform.platform]);
  card.append(top, count, bar);
  const reason = reasonText(platform.reason) || (waitingForMemory ? 'Đóng bớt ứng dụng để FindLink có thể tiếp tục tìm bài.' : '');
  if (reason) { const note = document.createElement('p'); note.className = 'progress-reason'; note.textContent = reason; card.append(note); }
  return card;
}
/** Keep red failure indicators only when the run did not finish or the user must take action. */
function isActionablePlatformFailure(run: RunState, platform: PlatformRun): boolean {
  if (platform.state !== 'FAILED') return false;
  if (run.state !== 'COMPLETED') return true;
  const rawCount = run.opportunity ? run.opportunity.byPlatform[platform.platform].raw : platform.count;
  if (rawCount <= 0) return true;
  const reason = platform.reason ?? '';
  return /LOGIN_REQUIRED|ACCOUNT_BARRIER|SESSION_SAVE_FAILED|^STORAGE_|CREDITS|BUDGET|QUOTA|MODEL_/.test(reason);
}
function renderCollectionProgress(run: RunState) {
  const opportunity = run.opportunity;
  element('collection-progress').hidden = !opportunity;
  if (!opportunity) return;
  const { counts, phase } = opportunity;
  const off = opportunity.filterMode === 'OFF';
  const accepted = opportunity.targetCount ?? (off ? counts.raw : counts.suitable);
  const searching = run.platforms.some(source => source.state === 'RUNNING' || source.state === 'QUEUED');
  const resourceNotice = collectionResourceNotice(run);
  const retained = run.mode === 'RETAINED';
  const targetBar = element<HTMLProgressElement>('collection-target-bar');
  targetBar.max = Math.max(1, opportunity.totalTarget);
  targetBar.value = Math.min(accepted, targetBar.max);
  setText('collection-target', number(accepted) + ' / ' + number(opportunity.totalTarget) + (off ? ' bài thu được' : ' bài phù hợp'));
  setText('collection-search-count', number(counts.raw) + ' bài đã tìm');
  setText('collection-search-state', retained ? (run.retained?.status === 'IMPORTING' ? 'Đang đọc dữ liệu đã lưu' : 'Nguồn bài đã lưu')
    : run.state === 'STOPPING' ? 'Đang dừng' : resourceNotice ?? (searching ? 'Đang tìm trên mạng xã hội'
      : run.platforms.some(source => isActionablePlatformFailure(run, source)) ? 'Có nguồn gặp lỗi' : 'Đã kết thúc tìm bài'));
  const assessed = counts.suitable + (counts.notSuitable ?? counts.notYet + counts.unrelated);
  setText('collection-filter-count', off ? 'Không lọc' : number(assessed) + ' bài có kết luận');
  setText('collection-filter-state', off ? 'Lưu trực tiếp các bài tìm được'
    : phase === 'MODEL_PAUSED' || run.state === 'STOPPING' ? 'Tạm dừng lọc'
      : phase === 'EVALUATION_REFRESH_REQUIRED' ? 'Cần đánh giá lại'
        : counts.raw === 0 && searching ? 'Chờ bài viết để lọc'
        : phase === 'PROCESSING' || (phase === 'COLLECTING' && searching) ? 'Đang lọc'
          : counts.pending ? number(counts.pending) + ' bài chưa có kết luận' : 'Đã xử lý xong');
}
function renderRun() {
  const run = state?.run;
  if (!run) {
    lastRunKey = '';
    setError('run-error', '');
    const badge = element('run-badge');
    delete badge.dataset.state;
    badge.textContent = 'SẴN SÀNG';
    setText('run-time', '');
    element('collection-progress').hidden = true;
    const progress = element('run-progress');
    progress.hidden = true;
    progress.replaceChildren();
    setText('result-count', 'CHƯA CÓ DỮ LIỆU');
    element('empty-result').hidden = false;
    element('preview-wrapper').hidden = true;
    setText('json-preview', '');
    setText('preview-note', '');
    setText('output-name', '');
    element('output-name').removeAttribute('title');
    renderOpportunities();
    return;
  }
  const failures = run.platforms.filter(platform => isActionablePlatformFailure(run, platform)).map(platform => platformNames[platform.platform] + ': ' + reasonText(platform.reason));
  const runError = run.platforms.some(platform => platform.reason === 'RESOURCE_MEMORY_WAIT') ? memoryPauseMessage
    : run.opportunity?.lastError ? reasonText(run.opportunity.lastError)
    : failures.length ? failures.join(' · ') : run.state === 'FAILED' || run.state === 'INTERRUPTED'
      ? 'Lượt thu đã gặp lỗi hoặc bị gián đoạn. Dữ liệu đã lưu vẫn được giữ; bạn có thể tiếp tục lượt này.' : '';
  setError('run-error', runError);
  const badge = element('run-badge'); badge.dataset.state = run.state;
  badge.textContent = { RUNNING: run.mode === 'RETAINED' ? 'ĐANG LỌC LẠI' : 'ĐANG THU THẬP', STOPPING: 'ĐANG DỪNG', COMPLETED: 'ĐÃ KẾT THÚC', STOPPED: 'ĐÃ DỪNG', FAILED: 'CÓ LỖI', INTERRUPTED: 'BỊ GIÁN ĐOẠN' }[run.state];
  if (run.state === 'RUNNING' && run.platforms.some(p => p.resources?.admission === 'WAITING_MEMORY' && p.resources.active === 0 && p.resources.queued > 0)) badge.textContent = 'ĐANG CHỜ RAM';
  const total = run.opportunity?.counts.raw ?? run.platforms.reduce((sum, platform) => sum + platform.count, 0);
  const met = run.platforms.every(platform => platform.count >= run.minimumPosts);
  const runMessages = {
    RUNNING: 'Đang thu thập bài viết theo từ khóa. Mục tiêu ' + number(run.minimumPosts) + ' bài / mạng.',
    STOPPING: 'Đang dừng thu thập và lưu các bài đã thu được…',
    COMPLETED: met ? 'Đã đạt mục tiêu trên tất cả nguồn được chọn. Dữ liệu đã sẵn sàng để xuất.' : 'Lượt thu đã kết thúc; một số nguồn chưa đạt mục tiêu. Bạn vẫn có thể xuất các bài đã thu.',
    STOPPED: 'Đã dừng thu thập. Các bài đã lưu vẫn sẵn sàng để xuất.',
    FAILED: 'Lượt thu gặp lỗi. Xem trạng thái từng nguồn; các bài đã lưu vẫn được giữ.',
    INTERRUPTED: 'Lượt thu trước đã gián đoạn. Dữ liệu đã lưu vẫn được giữ; bạn có thể bắt đầu lượt mới.'
  };
  setText('start-help', runMessages[run.state]);
  const time = new Date(run.startedAt);
  setText('run-time', Number.isNaN(time.getTime()) ? '' : 'Bắt đầu ' + time.toLocaleString('vi-VN'));
  renderCollectionProgress(run);
  const progress = element('run-progress'); progress.hidden = false;
  const runKey = JSON.stringify([run.id, run.state, run.minimumPosts, run.platforms, run.preview,
  run.opportunity?.byPlatform, run.opportunity?.totalTarget, run.opportunity?.threadsShare]);
  if (runKey !== lastRunKey) {
    const targets = run.opportunity?.resultPolicy === 'GLOBAL_FIRST_QUALIFIED' ? { facebook: run.opportunity.totalTarget, threads: run.opportunity.totalTarget } : run.opportunity ? allocatePlatformTargets(run.opportunity.totalTarget,
      { threads: run.opportunity.threadsShare, facebook: 1 - run.opportunity.threadsShare }, run.platforms.map(item => item.platform)) : null;
    const grouped = run.opportunity ? [...new Set(run.platforms.map(p => p.platform))].map(name => {
      const rows = run.platforms.filter(p => p.platform === name), first = rows[0]!;
      const status = (['RUNNING', 'QUEUED', 'FAILED', 'STOPPED', 'COMPLETED'] as const).find(value => rows.some(p => p.state === value))!;
      return { ...first, state: status, reason: rows.find(p => !!p.reason)?.reason ?? null };
    }) : run.platforms;
    progress.replaceChildren(...grouped.map(platform => {
      const displayPlatform = platform.state === 'FAILED' && !isActionablePlatformFailure(run, platform)
        ? { ...platform, state: 'STOPPED' as const, reason: 'PARTIAL_SOURCE_STOPPED' } : platform;
      const opportunity = run.opportunity;
      if (!opportunity) return createProgress(displayPlatform, run.minimumPosts);
      const source = opportunity.byPlatform[platform.platform], filtered = opportunity.filterMode !== 'OFF';
      const card = createProgress({ ...displayPlatform, count: filtered ? source.suitable : source.raw }, targets![platform.platform],
        filtered, opportunity.resultPolicy === 'GLOBAL_FIRST_QUALIFIED');
      if (filtered) {
        const found = document.createElement('p'); found.className = 'source-raw-count';
        found.textContent = number(source.raw) + ' bài đã tìm';
        card.querySelector('.progress-count')!.after(found);
      }
      return card;
    }));
    setText('json-preview', run.preview.map(post => platformNames[post.platform] + '\n' + post.text).join('\n\n──────────\n\n'));
    lastRunKey = runKey;
  }
  setText('result-count', number(total) + ' BÀI');
  element('empty-result').hidden = run.preview.length > 0;
  element('preview-wrapper').hidden = !run.preview.length;
  setText('preview-note', 'Xem trước ' + number(run.preview.length) + ' bài · File xuất theo nhóm bạn chọn; bản lưu gốc được giữ trên máy.');
  setText('output-name', run.outputDirectory); element('output-name').title = run.outputDirectory;
  renderOpportunities();
}
function exportScope() {
  const scope = element<HTMLSelectElement>('export-scope').value;
  return scope === 'NOT_SUITABLE' || scope === 'ALL' ? scope : 'SUITABLE';
}
const updatePostList = bindLivePostList(element('opportunity-cards'), element<HTMLButtonElement>('jump-to-latest-post'), createOpportunityCard);

function createOpportunityCard(result: OpportunityPreview) {
  const card = document.createElement('article'); card.className = 'opportunity-card'; card.tabIndex = 0;
  if (result.classification === 'SUITABLE' && result.leadTier && result.leadTierLabel) {
    const tierBadge = document.createElement('span');
    tierBadge.className = 'lead-tier-badge';
    tierBadge.dataset.tier = result.leadTier;
    tierBadge.textContent = result.leadTierLabel;
    card.append(tierBadge);
  }
  const meta = document.createElement('small'); meta.textContent = [platformNames[result.platform], ...(result.opportunityTypes ?? []).map(t => opportunityNames[t] ?? t),
    reviewedRejectionLabels[result.reasonCode ?? ''], result.publishedAt ? 'Đăng ' + new Date(result.publishedAt).toLocaleDateString('vi-VN') : '', coverageLabels[result.coverage]].filter(Boolean).join(' · ');
  const text = document.createElement('p'); text.className = 'opportunity-post-text'; text.textContent = result.text;
  card.append(meta, text);
  if (result.previouslyCollected) {
    const badge = document.createElement('span'); badge.className = 'previously-collected';
    badge.textContent = 'Đã thu thập trước đó';
    if (result.assessmentReused) badge.textContent += ' · Dùng kết quả đã lưu' + (result.assessmentSourceMode ? ' (' + result.assessmentSourceMode + ')' : '');
    card.append(badge);
  }
  // Older saved previews carry need_summary in reason, with reason_code as the fallback.
  if (result.classification !== 'UNASSESSED' && result.reason && !/^[A-Z0-9_]+$/.test(result.reason)) {
    const note = document.createElement('p'); note.className = 'opportunity-need-summary';
    const label = document.createElement('strong'); label.textContent = 'Nhận định của AI';
    note.append(label, document.createTextNode(result.reason));
    card.append(note);
  }
  if (result.conditions?.length) {
    const details = document.createElement('details'), summary = document.createElement('summary'); summary.textContent = 'Xem căn cứ đánh giá'; details.append(summary);
    const statusNames = { PASS: 'Đạt', FAIL: 'Không đạt', UNKNOWN: 'Chưa rõ' };
    for (const condition of result.conditions) {
      const line = document.createElement('p'); line.textContent = statusNames[condition.status] + ' · ' + condition.label; details.append(line);
      for (const evidence of condition.evidence) { const quote = document.createElement('blockquote'); quote.textContent = evidence; details.append(quote); }
    }
    card.append(details);
  }
  if (result.link) { const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Mở bài viết ↗'; open.addEventListener('click', () => { void window.csd.openPost({ url: result.link }).catch(() => operation('Không mở được liên kết của bài viết.', true)); }); card.append(open); }
  return card;
}

function renderOpportunities() {
  const opportunity = state?.run?.opportunity;
  element('opportunity-results').hidden = !opportunity;
  element('export-scope-field').hidden = !opportunity || opportunity.filterMode === 'OFF';
  const scope = exportScope();
  const groupNames = { SUITABLE: 'Phù hợp', NOT_SUITABLE: 'Không phù hợp' };
  setText('export-description', opportunity ? (opportunity.filterMode === 'OFF' ? 'Tất cả bài đã thu ở chế độ không lọc.'
    : scope === 'ALL' ? 'Tất cả bài đã thu, gồm cả bài chưa có kết luận.' : 'Tải nhóm bài ' + groupNames[scope].toLowerCase() + '.')
    + (opportunity.commentsPending !== undefined ? ' Bình luận khớp từ khóa nằm trong trang Matched Comments.' : '')
    + ' Bản tải về ghi loại cơ hội và ngày đăng khi có dữ liệu.' : 'Tải bài viết từ Facebook và Threads về một file Excel.');
  if (!opportunity) {
    setText('opportunity-summary', '');
    element('opportunity-pending-reasons').hidden = true;
    setText('opportunity-pending-reasons', '');
    element('opportunity-quality-rejections').hidden = true;
    setText('opportunity-quality-rejections', '');
    updatePostList('', []);
    return;
  }
  element('preview-wrapper').hidden = true; element('empty-result').hidden = true;
  const counts = opportunity.counts;
  const weeklyUsd = weeklyCapUsd();
  setText('result-count', number(opportunity.targetCount ?? counts.suitable) + ' / ' + number(opportunity.totalTarget) + (opportunity.filterMode === 'OFF' ? ' BÀI CHƯA LỌC' : ' BÀI PHÙ HỢP'));
  setText('opportunity-summary', number(counts.raw) + ' bài đã tìm'
    + (counts.pending ? ' · ' + number(counts.pending) + (opportunity.filterMode === 'OFF' ? ' bài chưa lọc' : ' bài chưa lọc xong') : '')
    + ' · Đã dùng ' + formatCredits(opportunity.costUsd)
    + (opportunity.usageUnknown ? ' · Tối đa ' + formatCredits(opportunity.costUpperUsd) : '')
    + (weeklyUsd !== null ? ' / ' + formatCredits(weeklyUsd) : '')
    + (opportunity.resultPolicy === 'GLOBAL_FIRST_QUALIFIED' || opportunity.evaluationPolicy === 'GOAL_EVIDENCE' ? '' : ' · Kết quả cũ: hãy chạy lượt mới để áp dụng bộ lọc hiện tại.'));
  if (opportunity.commentsPending) element('opportunity-summary').textContent += ' · ' + number(opportunity.commentsPending) + ' bài chờ đọc bình luận';
  if (opportunity.commentsFailed) element('opportunity-summary').textContent += ' · ' + number(opportunity.commentsFailed) + ' bài lỗi khi đọc bình luận';
  if (opportunity.previouslyDelivered) element('opportunity-summary').textContent += ' · ' + number(opportunity.previouslyDelivered) + ' bài đã có ở lượt trước';
  if (opportunity.shortfallWarning) element('opportunity-summary').textContent += ' · Có thể chưa tìm đủ số bài bạn muốn nhận.';
  if (opportunity.extraCount) element('opportunity-summary').textContent += ' · ' + number(opportunity.extraCount) + ' bài tìm thêm (xem trong bản xuất tất cả)';
  if (opportunity.phase === 'MODEL_PAUSED') element('opportunity-summary').append(document.createTextNode(' · ' + reasonText(opportunity.lastError)));
  const detail = opportunity.assessmentDetails;
  const pendingReasons: Array<[number, string]> = detail ? [
    [detail.queued, active() && opportunity.phase !== 'MODEL_PAUSED' ? 'bài đang lọc hoặc chờ lượt lọc' : 'bài còn trong hàng chờ lọc'],
    [detail.language, 'bài chưa xác nhận được tiếng Việt'],
    [detail.incomplete, 'bài AI đã đọc nhưng thiếu căn cứ'],
    [detail.conflict, 'bài AI đã đọc nhưng các lượt chưa thống nhất'],
    [detail.stale, 'bài có kết quả cũ cần đánh giá lại'],
    [detail.failed, 'bài chưa có kết quả do lỗi lọc'],
    [detail.unrecorded, 'bài chưa có kết quả lọc hợp lệ'],
  ] : [];
  const pendingNote = pendingReasons.filter(([count]) => count > 0).map(([count, label]) => number(count) + ' ' + label).join(' · ');
  const qualityNote = [detail?.qualityConflict ? number(detail.qualityConflict) + ' bài vì hai lượt đánh giá mâu thuẫn' : '',
    detail?.qualityUnconfirmed ? number(detail.qualityUnconfirmed) + ' bài vì lượt hai chưa đủ căn cứ nhận' : ''].filter(Boolean).join(' · ');
  element('opportunity-pending-reasons').hidden = !pendingNote;
  setText('opportunity-pending-reasons', pendingNote);
  element('opportunity-quality-rejections').hidden = !qualityNote;
  setText('opportunity-quality-rejections', qualityNote ? 'Đã loại sau hai lượt QUALITY · ' + qualityNote : '');
  const retained = state?.run?.mode === 'RETAINED' ? state.run.retained : undefined;
  const importProgress = retained && retained.status !== 'IMPORTED'
    ? 'Đã đọc ' + number(retained.importedObservations) + '/' + number(retained.totalObservations) + ' nội dung. ' : '';
  const resourceNotice = collectionResourceNotice(state?.run);
  const action = state?.run?.state === 'STOPPING' ? 'Đang dừng và lưu các bài đã tìm.'
    : resourceNotice ? resourceNotice
    : state?.run?.platforms.some(platform => platform.reason === 'RESOURCE_MEMORY_WAIT') ? memoryPauseMessage
    : opportunity.phase === 'MODEL_PAUSED' ? (reasonText(opportunity.lastError) || 'Bộ lọc đang tạm dừng.')
      : active() ? retained ? (retained.status === 'IMPORTED' ? 'Đang lọc lại bài đã lưu.' : 'Đang đọc dữ liệu đã lưu.')
        : opportunity.phase === 'PROCESSING' ? 'Đã tìm xong. Đang lọc các bài đã lưu.'
          : opportunity.filterMode === 'OFF' ? 'Đang tìm và lưu bài viết.' : 'Đang tìm và lọc bài viết.'
        : 'Lượt này đã kết thúc. Bạn có thể tải các bài đã lưu.';
  const completedInput = retained?.status === 'IMPORTED' && state?.run?.platforms.some(platform => platform.reason === 'RETAINED_INPUT_COMPLETE')
    ? ' ' + reasonLabels.RETAINED_INPUT_COMPLETE : '';
  const asOf = retained?.assessmentAsOf ? ' Đánh giá theo dữ liệu tại ' + new Date(retained.assessmentAsOf).toLocaleString('vi-VN')
    + '; kết quả đã hết hạn không được tính là phù hợp hiện tại.' : '';
  setText('start-help', opportunity.phase === 'EVALUATION_REFRESH_REQUIRED' ? reasonLabels.EVALUATION_REFRESH_REQUIRED!
    : action + (importProgress ? ' ' + importProgress : '') + completedInput + asOf);
  if (opportunity.watchActive || opportunity.assessmentActive) {
    const monitoring: string[] = [];
    if (opportunity.watchActive) monitoring.push(number(opportunity.watchPending ?? 0) + ' lượt kiểm tra bình luận'
      + (opportunity.watchNextAt ? ' (kế tiếp ' + new Date(opportunity.watchNextAt).toLocaleString('vi-VN') + ')' : ''));
    if (opportunity.assessmentActive) monitoring.push('thời hạn phù hợp của các cuộc thảo luận'
      + (opportunity.assessmentNextAt ? ' (kế tiếp ' + new Date(opportunity.assessmentNextAt).toLocaleString('vi-VN') + ')' : ''));
    setText('start-help', 'Đang theo dõi ' + monitoring.join(' và ') + '. Dừng để kết thúc theo dõi.');
  }
  const labels = { SUITABLE: 'Phù hợp', NOT_SUITABLE: 'Không phù hợp' };
  const totals = { SUITABLE: counts.suitable, NOT_SUITABLE: counts.notSuitable ?? counts.notYet + counts.unrelated };
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-result-group]')) {
    button.hidden = opportunity.filterMode === 'OFF';
    const group = button.dataset.resultGroup as keyof typeof labels;
    button.textContent = labels[group] + ' · ' + number(totals[group]); button.setAttribute('aria-pressed', String(resultGroup === group));
  }
  const typeFilter = opportunity.filterMode === 'OFF' ? '' : element<HTMLSelectElement>('opportunity-type').value;
  element('opportunity-type-field').hidden = opportunity.filterMode === 'OFF';
  const cards = opportunity.preview.filter(result => !typeFilter || result.opportunityTypes?.includes(typeFilter)).filter(result => opportunity.filterMode === 'OFF' ? result.classification === 'UNASSESSED'
    : result.classification !== 'UNASSESSED' && (result.classification === 'SUITABLE' ? 'SUITABLE' : 'NOT_SUITABLE') === resultGroup)
    .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)).slice(0, 20);
  updatePostList(JSON.stringify([state?.run?.id, opportunity.filterMode, resultGroup, typeFilter]), cards);
}
function applyState(next: ProductionState, replaceConfig = false) {
  const wasActive = active();
  const wasPreparing = !!state?.campaignDraftPreparing;
  state = next; connected = true; const connNotice = element('connection-error'); connNotice.hidden = true; delete connNotice.dataset.dismissed;
  managedUi.enabled(next.managed === true);
  void managedUi.refresh((wasActive && !active()) || (wasPreparing && !next.campaignDraftPreparing));
  setText('version', 'v' + next.version);
  if (!initialized || replaceConfig) {
    performanceMode.value = 'BALANCED';
    keywords.value = next.config.keywords.join('\n'); minimumPosts.value = String(next.config.minimumPosts);
    const o = next.config.opportunity;
    intentEnabled.checked = !!o?.enabled; campaignPrompt.value = o?.prompt || ''; brandContext.value = o?.brandContext || '';
    suitableTarget.value = String(o?.totalTarget || 1000);
    filterMode.value = String(restoreFilterPercent(next.config.filterPercent, o?.filterMode));
    timeRangeInput.value = String(timeRangeIndex(o?.timeRange ?? DEFAULT_TIME_RANGE));
    languageScope.value = 'VIETNAMESE';
    intentEnabled.checked = true;
    spendTotal.value = String((next.config.spendLimits?.totalUsd ?? DEFAULT_USER_SPEND_LIMITS.totalUsd) * CREDITS_PER_USD);
    spendDaily.value = String((next.config.spendLimits?.dailyUsd ?? DEFAULT_USER_SPEND_LIMITS.dailyUsd) * CREDITS_PER_USD);
    rawCap.value = String(o?.rawCap ?? DEFAULT_RAW_CAP); modelBudget.value = String((o?.budgetUsd || DEFAULT_RUN_BUDGET_USD) * CREDITS_PER_USD);
    collectComments.checked = o?.commentsEnabled ?? false;
    savedConfig = key(next.config); initialized = true; configDirty = false; setSaveStatus('Đã lưu trên máy', 'saved');
    if (active() && next.run) for (const platform of next.run.platforms) {
      if (platform.profileId) { selectedProfileIds.add(platform.profileId); selectedSources.add(platform.platform); }
    }
  }
  renderAccounts(); renderRun(); updateControls(); void projectUi?.refresh();
  if (next.campaignDraftError && !commandPending) operation(friendlyError(next.campaignDraftError.code, 'Chưa lập được kế hoạch. Hãy thử lại.'), true);
}
async function refresh() {
  if (refreshPending || commandPending) return;
  refreshPending = true;
  const epoch = ++stateEpoch;
  try { const next = await window.csd.getState(); if (epoch === stateEpoch) applyState(next); }
  catch (error) {
    if (epoch === stateEpoch) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/PROJECT_BUSY/.test(msg)) {
        connected = false; const notice = element('connection-error'), wasHidden = notice.hidden; if (notice.dataset.dismissed !== 'true') { notice.hidden = false; if (wasHidden) revealNotice(notice); } updateControls();
      }
    }
  } finally { refreshPending = false; }
}

function saveConfiguration(): Promise<boolean> {
  savePending++; updateControls();
  const work = saveQueue.then(async () => {
    if (!initialized) return false;
    const snapshot = readConfig(), error = validateConfig(snapshot);
    if (error) { setError('config-error', error); setSaveStatus('Chưa lưu', 'error'); return false; }
    if (key(snapshot) === savedConfig) {
      configDirty = false; setError('config-error', ''); setSaveStatus('Đã lưu trên máy', 'saved'); return true;
    }
    const revision = editRevision; setSaveStatus('Đang lưu…', 'saving'); setError('config-error', '');
    try {
      const saved = await window.csd.saveConfig(snapshot); savedConfig = key(saved);
      if (state) state.config = saved;
      if (revision === editRevision) {
        keywords.value = saved.keywords.join('\n'); minimumPosts.value = String(saved.minimumPosts);
        configDirty = false; setSaveStatus('Đã lưu trên máy', 'saved');
      } else { configDirty = true; setSaveStatus('Chưa lưu thay đổi mới', 'dirty'); }
      return true;
    } catch (error) {
      configDirty = true; setSaveStatus('Lưu chưa thành công', 'error');
      setError('config-error', friendlyError(error, 'Không thể lưu cấu hình. Nội dung vẫn ở đây; hãy rời ô nhập lần nữa để lưu lại.'));
      return false;
    }
  });
  const result = work.finally(() => { savePending--; updateControls(); });
  saveQueue = result.catch(() => false);
  return result;
}
function configChanged() {
  if (pendingStart) { pendingStart = null; operation(''); }
  editRevision++; configDirty = true; setSaveStatus('Rời ô để lưu', 'dirty');
  setError('config-error', ''); updateControls();
}
const geminiKeyUi = bindGeminiKeySettings(window.csd.geminiKey, () => commandPending || active() || !!state?.campaignDraftPreparing);
const managedUi = bindManagedStarter(window.csd.managed, () => { updateControls(); renderOpportunities(); }, () => commandPending || active() || exportPending);
function startSignature() { return JSON.stringify([readConfig(), selectableProfiles()]); }
async function collectFromCurrentPlan() {
  const config = readConfig(), selected = selectableProfiles();
  if (!(config.opportunity?.enabled && config.opportunity.filterMode !== 'OFF' ? config.opportunity.prompt.trim() : config.keywords.length) || !selected.length) throw Error('START_INPUT_REQUIRED');
  const result = await planAndStart({ api: window.csd, profiles: selected,
    useAi: !!config.opportunity?.enabled && config.opportunity.filterMode !== 'OFF',
    draftReference: () => planner.draftReference(), prepared: next => { stateEpoch++; applyState(next, true); },
    phase: phase => { startPhase = phase; updateControls(); },
  });
  if (result.kind === 'CLARIFICATION') {
    pendingStart = startSignature(); operation('Cần làm rõ yêu cầu. Gửi câu trả lời bên dưới để FindLink tự tiếp tục thu thập.');
    revealNotice(element('campaign-dialogue'));
  } else { pendingStart = null; stateEpoch++; applyState(result.state); }
}
const planner = createCampaignPlanner({
  api: window.csd, state: () => state, config: readConfig,
  busy: () => !connected || active() || managedUi.blocked() || commandPending || savePending > 0 || loginPending.size > 0,
  changed: updateControls,
  reportError: message => operation(message, true),
  execute: async (action, message) => {
    if (commandPending || active() || !connected) return;
    commandPending = true; stateEpoch++; operation(''); if (pendingStart) startPhase = 'PLANNING'; updateControls();
    try {
      if (!await saveConfiguration()) return;
      const next = await action(); applyState(next, true);
      if (next.campaignDraftError) { pendingStart = null; operation(friendlyError(next.campaignDraftError.code, 'Chưa lập được kế hoạch. Hãy thử lại; chi phí đã ghi nhận vẫn được giữ.'), true); }
      else if (pendingStart && next.campaignDraft && planner.draftReference()) {
        if (pendingStart === startSignature()) await collectFromCurrentPlan();
        else { pendingStart = null; operation('Yêu cầu hoặc nguồn đã thay đổi. Bấm Bắt đầu thu thập để dùng lựa chọn hiện tại.'); }
      } else operation(message);
    } catch (error) {
      pendingStart = null;
      operation(friendlyError(error, 'Chưa lưu được kế hoạch. Nội dung đang sửa vẫn được giữ; hãy kiểm tra và thử lại.'), true);
      try { applyState(await window.csd.getState()); } catch { /* Keep edits and the original operation error. */ }
    } finally { startPhase = 'IDLE'; commandPending = false; updateControls(); }
  },
});
projectUi = bindProjectManager(window.csd.projects, {
  busy: () => !connected || active() || commandPending || savePending > 0 || exportPending || loginPending.size > 0 || !!state?.campaignDraftPreparing,
  execute: async work => {
    if (planner.hasUnsavedEdits()) throw Error('PROJECT_UNSAVED_PLAN');
    commandPending = true; stateEpoch++; updateControls();
    let workStarted = false;
    const reloadProject = async (projectId: string) => {
      if (projectId !== projectUi?.activeProjectId()) {
        initialized = false; lastRunKey = ''; pendingStart = null;
        selectedProfileIds.clear(); selectedSources.clear();
        resultGroup = 'SUITABLE'; element<HTMLSelectElement>('opportunity-type').value = '';
      }
      applyState(await window.csd.getState(), true);
    };
    try {
      if (configDirty && !await saveConfiguration()) throw Error('PROJECT_UNSAVED_CONFIG');
      workStarted = true;
      const next = await work();
      await reloadProject(next.activeProjectId);
      return next;
    } catch (error) {
      if (workStarted) {
        try {
          const current = await window.csd.projects.state();
          if (current.activeProjectId !== projectUi?.activeProjectId()) await reloadProject(current.activeProjectId);
        } catch { /* The next state refresh retries after a transport failure. */ }
      }
      throw error;
    } finally { commandPending = false; updateControls(); }
  },
});
document.querySelector('.project-manager')!.addEventListener('mousedown', event => {
  if ((event as MouseEvent).button === 0 && (event.target as Element).closest('button')
    && [keywords, minimumPosts, performanceMode, ...intentInputs].some(input => document.activeElement === input)) event.preventDefault();
});
for (const input of [keywords, minimumPosts, performanceMode, ...intentInputs]) {
  input.addEventListener('input', configChanged);
  input.addEventListener('blur', () => { if (configDirty) void saveConfiguration(); });
}
for (const input of [filterMode, timeRangeInput, collectComments]) input.addEventListener('change', () => { if (configDirty) void saveConfiguration(); });
for (const button of document.querySelectorAll<HTMLButtonElement>('.time-range-stop')) {
  button.addEventListener('click', () => {
    const value = button.dataset.timeRange;
    if (!isCollectionTimeRange(value) || timeRangeInput.disabled) return;
    timeRangeInput.value = String(timeRangeIndex(value));
    configChanged();
    void saveConfiguration();
  });
}
element<HTMLSelectElement>('off-saved-queries').addEventListener('change', event => {
  const select = event.target as HTMLSelectElement, plan = savedQueryPlans().find(p => p.id === select.value);
  if (plan) { keywords.value = [...new Set(plan.queries)].join('\n'); configChanged(); void saveConfiguration(); }
  select.value = '';
});
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-result-group]')) button.addEventListener('click', () => {
  resultGroup = button.dataset.resultGroup as typeof resultGroup; renderOpportunities();
});
for (const platform of platforms) {
  element<HTMLInputElement>('select-' + platform).addEventListener('change', event => {
    pendingStart = null;
    const checked = (event.target as HTMLInputElement).checked;
    const readyAccounts = (state?.accounts ?? []).filter(account => account.platform === platform && account.authenticated && !account.persistenceError);
    if (checked && readyAccounts.length) {
      selectedSources.add(platform);
      for (const account of readyAccounts) selectedProfileIds.add(account.id);
    } else {
      selectedSources.delete(platform);
      for (const account of state?.accounts ?? []) if (account.platform === platform) selectedProfileIds.delete(account.id);
    }
    renderAccounts();
    updateControls();
  });
  element<HTMLButtonElement>('login-' + platform).addEventListener('click', () => {
    void (async () => {
      if (loginPending.has(platform) || active() || commandPending) return;
      loginPending.add(platform); setError('account-error', ''); renderAccounts(); updateControls();
      try {
        await window.csd.login({ platform, openAll: true });
        await refresh();
      } catch (error) { setError('account-error', friendlyError(error, 'Chưa mở được cửa sổ tài khoản. Hãy thử lại.')); }
      finally { loginPending.delete(platform); renderAccounts(); updateControls(); }
    })();
  });
}
// Keep focus until click so saving on blur cannot swallow the user's Start click.
startButton.addEventListener('mousedown', event => {
  if (event.button === 0 && [keywords, minimumPosts, performanceMode, ...intentInputs].some(input => document.activeElement === input)) event.preventDefault();
});
startButton.addEventListener('click', () => {
  void (async () => {
    if (commandPending || active()) return;
    if (intentEnabled.checked && planner.hasUnsavedEdits()) { operation('Lưu hoặc hoàn tác thay đổi tiêu chí trước khi bắt đầu.', true); return; }
    commandPending = true; pendingStart = null; startPhase = 'SAVING'; operation(''); updateControls();
    try {
      if (!await saveConfiguration()) return;
      await collectFromCurrentPlan();
    } catch (error) { pendingStart = null; operation(friendlyError(error, 'Chưa bắt đầu được lượt thu thập. Hãy kiểm tra tài khoản và thử lại.'), true); }
    finally { startPhase = 'IDLE'; commandPending = false; updateControls(); }
  })();
});
element('prepare-campaign').addEventListener('click', () => { pendingStart = null; });
stopButton.addEventListener('click', () => {
  void (async () => {
    if (commandPending) return;
    commandPending = true; updateControls();
    try { stateEpoch++; applyState(await window.csd.stop()); operation('Yêu cầu dừng đã được gửi. Đang lưu dữ liệu còn lại.'); }
    catch (error) { operation(friendlyError(error, 'Chưa gửi được yêu cầu dừng. Hãy thử lại.'), true); }
    finally { commandPending = false; updateControls(); }
  })();
});
element<HTMLButtonElement>('resume').addEventListener('click', () => {
  void (async () => {
    if (commandPending || active()) return;
    commandPending = true; updateControls();
    try { stateEpoch++; applyState(await window.csd.resume()); operation('Đã tiếp tục từ dữ liệu và công việc đã lưu.'); }
    catch (error) { operation(friendlyError(error, 'Chưa tiếp tục được lượt thu. Dữ liệu đã lưu vẫn được giữ.'), true); }
    finally { commandPending = false; updateControls(); }
  })();
});
for (const format of ['json', 'xlsx'] as const) {
  element<HTMLButtonElement>('export-' + format).addEventListener('click', () => {
    void (async () => {
      if (exportPending || (active() && !state?.run?.opportunity)) return;
      exportPending = true; operation('Đang chuẩn bị file ' + (format === 'xlsx' ? 'Excel…' : 'dữ liệu…')); updateControls();
      try {
        const scope = exportScope();
        const result = await window.csd.exportResults({ format, ...(state?.run?.opportunity && state.run.opportunity.filterMode !== 'OFF' && scope !== 'ALL' ? { group: scope } : {}) });
        operation(result.canceled ? 'Đã hủy xuất file.' : 'Đã lưu file: ' + (result.path || ''));
      } catch (error) { operation(friendlyError(error, 'Không thể xuất file. Dữ liệu gốc vẫn được giữ; hãy thử lại.'), true); }
      finally { exportPending = false; updateControls(); }
    })();
  });
}
element<HTMLSelectElement>('export-scope').addEventListener('change', renderOpportunities);
element<HTMLButtonElement>('open-output').addEventListener('click', () => {
  void window.csd.openOutput().catch(error => operation(friendlyError(error, 'Không mở được thư mục kết quả.'), true));
});
element<HTMLButtonElement>('reload-state').addEventListener('click', () => { delete element('connection-error').dataset.dismissed; void refresh(); });
for (const closeBtn of document.querySelectorAll<HTMLButtonElement>('[data-dismiss-toast]')) {
  closeBtn.addEventListener('click', () => {
    const target = element(closeBtn.dataset.dismissToast!);
    target.dataset.dismissed = 'true';
    target.hidden = true;
  });
}
window.addEventListener('focus', () => { void refresh(); });
void refresh();
window.setInterval(() => { void refresh(); }, 2000);

element('opportunity-type').addEventListener('change', () => { if (state) renderRun(); });
