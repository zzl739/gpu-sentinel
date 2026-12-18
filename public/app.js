import { marketPanel } from './market.js';
import { notificationPanel, alertButton } from './notifications.js';
import { accountIdentity, coalescedRead, monitorStatus } from './dashboard-sync.js';

const state = { dashboard: null, activeApproval: null, autoDlSessionToken: null, accountFormRevision: 0, savingAccount: false, capabilities: null, adminAuthenticated: false };
const $ = (selector) => document.querySelector(selector);
const fmtTime = (value) => value ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value)) : '—';
const approvalPath = () => location.pathname.startsWith('/approve/');
let decisionPending = false;
let changingInstance = false;
let requireSelection = false;

const legacyViews = new Map([
  ['#overview', 'monitor'], ['#targets', 'monitor'],
  ['#accountBinding', 'accounts'], ['#audit', 'logs'],
  ['#channels', 'settings'], ['#safety', 'settings']
]);
const views = [...document.querySelectorAll('main > [data-view]')];
const navigation = [...document.querySelectorAll('#navigation a')];
const market = marketPanel({ api, render, refresh, toast, fmtTime, escapeHtml });
const notifications = notificationPanel({ api, render, refresh, toast });
let stream, deferredUpdate, lastUpdate = 0;
const dashboardReads = coalescedRead({
  read: (signal, force) => force ? api('/api/monitor/check', { method: 'POST', signal }) : api('/api/dashboard', { signal }),
  apply: render,
  failed(error, force) {
    $('#monitorStatus').textContent = force ? '检测失败' : '连接异常';
    $('#monitorStatus').className = 'error';
    toast(error.message);
  },
  retry: updateWhenReady
});
const accountReads = coalescedRead({
  read: signal => api('/api/autodl/accounts', { signal }),
  apply: result => renderSavedAccounts(result.accounts),
  failed: error => toast(error.message),
  retry: () => loadAccounts()
});

function updateWhenReady() {
  clearTimeout(deferredUpdate);
  if (!state.adminAuthenticated) return;
  if (decisionPending || changingInstance || state.savingAccount || notifications.busy() ||
      $('.toolbar [aria-busy="true"], .market-actions [aria-busy="true"], [data-market-pause][aria-busy="true"], #marketApply[aria-busy="true"]')) {
    deferredUpdate = setTimeout(updateWhenReady, 300);
    return;
  }
  refresh();
}

function connectUpdates() {
  stream?.close();
  if (!window.EventSource || !state.adminAuthenticated) return;
  stream = new EventSource('/api/dashboard/events');
  stream.addEventListener('update', updateWhenReady);
  stream.onerror = () => {
    // EventSource reconnects on transient failures. A normal request also
    // handles expired admin sessions and proxies without streaming support.
    lastUpdate = 0;
    if (stream?.readyState === EventSource.CLOSED) updateWhenReady();
  };
}

function syncNavigation() {
  const requested = legacyViews.get(location.hash) || (location.hash.startsWith('#/') ? location.hash.slice(2) : 'monitor');
  const active = navigation.find(link => !link.hidden && link.hash === '#/' + requested) || navigation[0];
  const view = active.hash.slice(2);
  for (const panel of views) panel.hidden = panel.dataset.view !== view;
  for (const link of navigation) {
    if (link === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.title = 'GPU 哨兵 · ' + active.textContent;
  if (view === 'market' && state.dashboard) market.update(state.dashboard);
  if (location.hash && location.hash !== active.hash) history.replaceState(null, '', active.hash);
}
window.addEventListener('hashchange', () => {
  if (!state.adminAuthenticated) return;
  syncNavigation();
  if (!$('#accountBinding').hidden) loadAccounts();
  window.scrollTo(0, 0);
  $('#content').focus({ preventScroll: true });
});
$('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  $('#content').focus();
});

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove('show'), 2400);
}

async function api(path, options = {}) {
  const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const body = await response.json();
  if (!response.ok) {
    const error = Object.assign(new Error(body.error || '请求失败'), { status: response.status });
    if (response.status === 401 && !options.signal?.aborted && !path.startsWith('/api/admin/')) showLogin('登录已过期，请重新登录');
    throw error;
  }
  return body;
}

function showLogin(message = '') {
  stream?.close();
  clearTimeout(deferredUpdate);
  notifications.reset();
  dashboardReads.cancel();
  accountReads.cancel();
  savedAccountsHtml = '';
  $('#savedAccountList').replaceChildren();
  state.adminAuthenticated = false;
  state.dashboard = null;
  market.reset();
  selectApproval(null);
  showAccountManager(false);
  setAccountForm();
  $('#app').hidden = true;
  $('#loginGate').hidden = false;
  $('#loginError').textContent = message;
  $('#loginPassword').focus();
}

function showDashboard() {
  state.adminAuthenticated = true;
  $('#loginGate').hidden = true;
  $('#app').hidden = false;
  $('#loginError').textContent = '';
}

function targetApproval(targetId) {
  return state.dashboard?.approvals.find((item) => String(item.targetId) === targetId && Date.parse(item.expiresAt) > Date.now());
}

const instanceStates = new Map(Object.entries({
  running: '运行中', shutdown: '已关机', stopped: '已关机', starting: '开机中',
  booting: '开机中', stopping: '关机中', shutting_down: '关机中', creating: '创建中',
  restarting: '重启中', migrating: '迁移中', released: '已释放', error: '异常', unknown: '状态未知'
}));

function renderTargets({ targets, unmonitoredInstances = [], lastCheckedAt, paused, accountSession }) {
  const rows = [...targets, ...unmonitoredInstances];
  const canEdit = !approvalPath() && typeof accountSession?.monitorAll === 'boolean';
  const selected = new Set(targets);
  if (canEdit) rows.sort((a, b) => a.instanceOrder - b.instanceOrder);
  const running = rows.filter(item => item.instanceStatus === 'running').length;
  $('#targetCount').textContent = `(${rows.length})`;
  $('#runningCount').textContent = running;
  $('#totalCount').textContent = rows.length;
  $('#targetSummary').textContent = (paused ? '已暂停 · ' : '') + `已选监控 ${targets.length} / ${rows.length}`;
  const focusKey = document.activeElement?.hasAttribute('data-monitor-id') ? 'monitorId'
    : document.activeElement?.hasAttribute('data-alert-id') ? 'alertId' : 'target';
  const focusedId = $('#targetsBody').contains(document.activeElement) && document.activeElement.dataset[focusKey];
  $('#targetsBody').innerHTML = rows.map(target => {
    const monitored = selected.has(target);
    const actionable = monitored && target.available && targetApproval(String(target.id));
    const status = target.instanceStatus;
    const stopped = status === 'shutdown' || status === 'stopped';
    const starting = stopped && monitored && target.availabilityLabel === '开机中';
    const label = starting ? '开机中' : instanceStates.get(status) || status || target.availabilityLabel || (target.available ? '可用' : '不可用');
    const capacity = monitored && stopped && !starting ? target.availabilityLabel : '';
    const action = !monitored ? '未监控' : paused ? '已暂停' : '监控中';
    const review = actionable ? `<button data-target="${escapeHtml(target.id)}" aria-label="查看 ${escapeHtml(target.name)} 的开机确认">查看确认</button>` : '';
    const toggle = canEdit ? `<button type="button" class="instance-toggle" role="switch" aria-checked="${monitored}"
      data-monitor-id="${escapeHtml(target.id)}" aria-label="监控 ${escapeHtml(target.name)}"
      title="${monitored ? '关闭此实例监控' : '开启此实例监控'}">${review ? '' : action}<span aria-hidden="true"></span></button>` : '';
    return `<tr>
      <td><strong>${escapeHtml(target.name)}</strong><small>${escapeHtml(target.provider)}</small></td>
      <td>${escapeHtml(target.model)}${target.gpuAmount ? ' × ' + escapeHtml(target.gpuAmount) : ''}<small>${escapeHtml(target.region)}</small></td>
      <td class="price">${Number(target.price) > 0 ? `¥ ${Number(target.price).toFixed(2)}` : '以控制台为准'}</td>
      <td><span class="availability ${status === 'running' ? 'running' : ''}">${escapeHtml(label)}</span>${capacity ? `<small class="${target.available ? 'ok' : ''}">${escapeHtml(capacity)}</small>` : ''}</td>
      <td class="checked">${fmtTime(target.checkedAt || lastCheckedAt)}</td>
      <td class="alert-cell">${monitored ? alertButton(state.dashboard, 'instances', target.id, target.name, target.available, escapeHtml) : ''}</td>
      <td class="target-action"><div>${review}${toggle || (review ? '' : action)}</div></td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" class="empty">暂无实例，请检查当前账号或稍后刷新。</td></tr>';
  if (focusedId) [...$('#targetsBody').querySelectorAll('button')].find(button => button.dataset[focusKey] === focusedId)?.focus({ preventScroll: true });
}

const eventTypes = {
  check: '检测', notification: '通知', started: '开机', declined: '暂不开机', system: '系统', error: '错误'
};
function eventRow(event, detailed = false) {
  const type = escapeHtml(event.type);
  const label = escapeHtml(eventTypes[event.type] || event.type);
  const date = detailed ? new Date(event.at).toLocaleDateString('zh-CN') + ' ' : '';
  return `<li class="${type}"><time>${date}${fmtTime(event.at)}</time>${detailed ? '<strong>' + label + '</strong>' : ''}<span>${escapeHtml(event.message)}</span></li>`;
}

function renderEvents() {
  const events = state.dashboard?.events || [];
  const filter = $('#eventFilter').value;
  const query = $('#eventSearch').value.trim().toLowerCase();
  const visible = events.filter(({ type, message }) => {
    const matches = !filter || type === filter || (filter === 'decision' && ['started', 'declined'].includes(type));
    return matches && message.toLowerCase().includes(query);
  });
  $('#eventCount').textContent = `${visible.length} / ${events.length} 条`;
  $('#resetFilter').disabled = !filter && !$('#eventSearch').value;
  $('#eventList').innerHTML = visible.map(event => eventRow(event, true)).join('') || '<li class="empty">暂无匹配的记录</li>';
}
$('#eventFilter').addEventListener('change', renderEvents);
$('#eventSearch').addEventListener('input', renderEvents);
$('#resetFilter').addEventListener('click', () => {
  $('#eventFilter').value = $('#eventSearch').value = '';
  renderEvents();
});

function selectApproval(approval) {
  state.activeApproval = approval || null;
  const card = $('#approvalCard');
  card.hidden = !approval;
  if (!approval) return;
  $('#approvalModel').textContent = approval.target.model;
  $('#approvalTarget').textContent = approval.target.name;
  $('#approvalRegion').textContent = approval.target.region;
  $('#approvalPrice').textContent = Number(approval.target.price) > 0 ? `¥ ${Number(approval.target.price).toFixed(2)} / 小时` : '以控制台为准';
  $('#approvalExpiry').textContent = fmtTime(approval.expiresAt);
  $('#linkHint').textContent = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) ? '链接仅限本机访问' : '一次性确认链接';
}

function render(dashboard) {
  if (!state.adminAuthenticated) return;
  dashboardReads.cancel();
  const changedAccount = accountIdentity(state.dashboard?.accountSession) !== accountIdentity(dashboard.accountSession);
  state.dashboard = dashboard;
  if (changedAccount) loadAccounts(true);
  lastUpdate = Date.now();
  $('#availableCount').textContent = dashboard.approvals.filter(item => Date.parse(item.expiresAt) > Date.now()).length;
  $('#currentAccount').textContent = dashboard.accountSession ? '当前账号：' + dashboard.accountSession.name : '监控台';
  const inventory = dashboard.market;
  const rental = !inventory?.settings.enabled ? '未开启' : inventory.paused ? '已暂停' :
    inventory.error ? '异常' : !inventory.checkedAt ? '检测中' : inventory.machines.length;
  $('#rentalCount').textContent = rental;
  $('#rentalCount').classList.toggle('metric-note', typeof rental === 'string');
  $('#loginExpired').hidden = !dashboard.loginExpired;
  $('.env').textContent = ({ mock: '模拟数据', managed: '账号托管', http: 'HTTP', 'autodl-pro': 'AutoDL Pro', 'autodl-standard': 'AutoDL' })[dashboard.providerType] || '监控服务';
  $('#lastChecked').textContent = dashboard.lastCheckedAt ? `${new Date(dashboard.lastCheckedAt).toLocaleDateString('zh-CN')} ${fmtTime(dashboard.lastCheckedAt)}` : '等待首次检测';
  const status = monitorStatus(dashboard);
  $('#monitorStatus').textContent = status.text;
  $('#monitorStatus').className = status.className;
  $('#pauseButton').disabled = Boolean($('.toolbar [aria-busy="true"]'));
  $('#pauseButton span').textContent = dashboard.paused ? '继续实例监控' : '暂停实例监控';
  $('#pauseButton path').setAttribute('d', dashboard.paused ? 'M7 5v14l11-7z' : 'M8 5v14M16 5v14');
  $('#refreshButton span').textContent = dashboard.paused ? '刷新状态' : '检测实例';
  const accountState = $('#accountState');
  if (accountState) accountState.textContent = dashboard.accountSession
    ? `${accountTypeLabel(dashboard.accountSession.accountType)} · ${dashboard.accountSession.selectedCount} 个实例`
    : '尚未绑定';
  for (const [selector, channel] of [['#serverChanStatus', 'serverChan'], ['#barkStatus', 'bark']]) {
    const element = $(selector);
    if (element) {
      const enabled = dashboard.notificationChannels?.[channel];
      element.textContent = enabled ? '已启用' : '未启用';
      element.className = enabled ? 'ok' : '';
    }
  }
  $('#webhookRow').hidden = !dashboard.notificationChannels?.webhook;
  const enabled = Object.values(dashboard.notificationChannels || {}).some(Boolean);
  $('#testNotificationButton').disabled = !enabled || $('#testNotificationButton').hasAttribute('aria-busy');
  $('#testNotificationButton').textContent = enabled ? '发送测试通知' : '未启用通知渠道';
  renderTargets(dashboard);
  market.update(dashboard);
  notifications.update(dashboard);
  $('#recentEvents').innerHTML = dashboard.events.filter(e => e.type !== 'check').slice(0, 6)
    .map(event => eventRow(event)).join('') || '<li class="empty">暂无重要活动</li>';
  renderEvents();
  const tokenFromPath = location.pathname.match(/^\/approve\/([^/]+)/)?.[1];
  // Never substitute another instance for a confirmation the user is reviewing.
  const pinned = tokenFromPath || state.activeApproval?.token;
  const approval = dashboard.approvals.find((item) =>
    (pinned ? item.token === pinned : !approvalPath() && !requireSelection) && Date.parse(item.expiresAt) > Date.now());
  $('#approvalLinkNotice').hidden = !approvalPath() || Boolean(approval);
  if (pinned && !approval && !tokenFromPath) {
    requireSelection = true;
    toast('该确认已失效，请重新选择实例');
  }
  if (!dashboard.approvals.length) requireSelection = false;
  selectApproval(approval);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
}

function refresh(force = false) {
  return state.adminAuthenticated && dashboardReads.request(force);
}

async function monitorAction(button, action) {
  if ($('.toolbar [aria-busy="true"]') || decisionPending || changingInstance) return;
  button.setAttribute('aria-busy', 'true');
  $('#refreshButton').disabled = $('#pauseButton').disabled = true;
  try { await action(); }
  catch (error) { toast(error.message); }
  finally {
    button.removeAttribute('aria-busy');
    $('#refreshButton').disabled = false;
    $('#pauseButton').disabled = !state.dashboard;
  }
}
$('#refreshButton').addEventListener('click', (event) => monitorAction(event.currentTarget, async () => {
  const check = state.dashboard && !state.dashboard.paused;
  if (await refresh(check)) toast(check ? '检测完成' : '状态已刷新');
}));
$('#pauseButton').addEventListener('click', (event) => monitorAction(event.currentTarget, async () => {
  if (!state.dashboard) return;
  const next = await api('/api/monitor/pause', { method: 'POST', body: JSON.stringify({ paused: !state.dashboard.paused }) });
  render(next);
  toast(next.paused ? '实例监控已暂停' : '实例监控已继续');
}));
function showConfirmation() {
  const panel = state.activeApproval ? $('#approvalCard') : $('#approvalLinkNotice');
  panel.scrollIntoView({ block: 'center' });
  panel.focus({ preventScroll: true });
}
async function changeInstance(button) {
  if (changingInstance || decisionPending || $('.toolbar [aria-busy="true"]')) return;
  const accountId = state.dashboard.accountSession.id;
  const instanceId = button.dataset.monitorId;
  const enabled = button.getAttribute('aria-checked') !== 'true';
  const name = button.closest('tr').querySelector('strong').textContent;
  changingInstance = true;
  dashboardReads.cancel();
  button.setAttribute('aria-busy', 'true');
  try {
    const dashboard = await api('/api/autodl/instances/monitor', {
      method: 'POST', body: JSON.stringify({ accountId, instanceId, enabled })
    });
    if (state.dashboard?.accountSession?.id !== accountId) return;
    if ($('#accountId').value === accountId && state.autoDlSessionToken) invalidateAccountInspection();
    render(dashboard);
    toast(`${name} · ${!enabled ? '已关闭监控' : dashboard.paused ? '已选中，继续实例监控后生效' : '已开启监控'}`);
  } catch (error) {
    if (state.adminAuthenticated) {
      await refresh();
      toast(error.message);
    }
  } finally {
    changingInstance = false;
    button.removeAttribute('aria-busy');
  }
}
$('#targetsBody').addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-monitor-id]');
  if (toggle) return changeInstance(toggle);
  const button = event.target.closest('[data-target]');
  if (!button || decisionPending) return;
  const approval = targetApproval(button.dataset.target);
  if (!approval) return toast('确认链接已失效，请刷新状态');
  if (approvalPath()) {
    history.replaceState({}, '', '/approve/' + encodeURIComponent(approval.token));
    $('#approvalLinkNotice').hidden = true;
    syncNavigation();
  }
  selectApproval(approval);
  showConfirmation();
});
$('#approvalCard').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-decision]');
  if (!button || !state.activeApproval || decisionPending || changingInstance) return;
  if (Date.parse(state.activeApproval.expiresAt) <= Date.now()) return toast('确认已过期，请刷新状态');
  decisionPending = true;
  dashboardReads.cancel();
  const buttons = [...document.querySelectorAll('[data-decision]')];
  buttons.forEach((item) => item.disabled = true);
  try {
    const result = await api(`/api/approvals/${state.activeApproval.token}/decision`, { method: 'POST', body: JSON.stringify({ decision: button.dataset.decision }) });
    toast(result.status === 'approved' ? '开机请求已提交' : '已选择暂不开机');
    requireSelection = true;
    selectApproval(null);
    if (approvalPath()) {
      history.replaceState({}, '', '/');
      syncNavigation();
      await configureAccountManagement();
    }
    await refresh();
  } catch (error) { toast(error.message); } finally {
    decisionPending = false;
    buttons.forEach((item) => item.disabled = false);
  }
});
$('#copyLink').addEventListener('click', async () => {
  if (!state.activeApproval) return;
  const url = `${location.origin}/approve/${state.activeApproval.token}`;
  try { await navigator.clipboard.writeText(url); toast('确认链接已复制'); } catch { prompt('浏览器未允许自动复制，请手动复制：', url); }
});

const accountTypeLabel = (type) => type === 'main' ? '主账号' : '子账号';

function invalidateAccountInspection() {
  state.accountFormRevision += 1;
  state.autoDlSessionToken = null;
  $('#instanceChoices').replaceChildren();
  $('#instanceSelection').hidden = true;
  $('#accountFeedback').hidden = true;
}
for (const input of document.querySelectorAll('#accountAuthorization, #accountCookie, #accountAppVersion')) {
  input.addEventListener('input', invalidateAccountInspection);
}

function renderAccountTypeFields() {
  const main = $('#accountType').value === 'main';
  $('#accountCookie').required = !main;
  $('#accountCookieLabel').textContent = main ? 'Cookie（可选）' : 'Cookie（必填）';
}

function setAccountForm({ id = '', name = '', type = 'main' } = {}) {
  invalidateAccountInspection();
  $('#accountForm').reset();
  $('#accountId').value = id;
  $('#accountName').value = name;
  $('#accountType').value = type;
  $('#accountType').disabled = Boolean(id);
  $('#accountFormMode').textContent = id ? `更新登录：${name}` : '新增 AutoDL 账号';
  $('#newAccount').hidden = !id;
  renderAccountTypeFields();
}

$('#accountType').addEventListener('change', () => {
  invalidateAccountInspection();
  $('#accountAuthorization').value = '';
  $('#accountCookie').value = '';
  $('#accountAppVersion').value = '';
  renderAccountTypeFields();
});

$('#newAccount').addEventListener('click', () => {
  if (state.savingAccount) return;
  setAccountForm();
  $('#accountName').focus();
});

let savedAccountsHtml = '';
function renderSavedAccounts(accounts) {
  if (!state.adminAuthenticated || approvalPath()) return;
  const html = accounts.map((account) => `<div class="saved-account ${account.active ? 'active' : ''}">
    <div><strong>${escapeHtml(account.name)}</strong><small>${accountTypeLabel(account.accountType)} · ${account.monitorAll ? '自动监控新增实例' : account.instanceUuids.length ? account.instanceUuids.length + ' 个实例' : '仅市场'}${account.active ? ' · 当前监控' : ''}</small></div>
    <div class="saved-account-actions">
      ${account.active ? '' : `<button type="button" data-account-action="activate" data-account-id="${escapeHtml(account.id)}">启用</button>`}
      <button type="button" data-account-action="update" data-account-id="${escapeHtml(account.id)}" data-account-name="${escapeHtml(account.name)}" data-account-type="${account.accountType === 'main' ? 'main' : 'sub'}">更新登录</button>
      <button type="button" data-account-action="delete" data-account-id="${escapeHtml(account.id)}">删除</button>
    </div>
  </div>`).join('') || '<p class="empty">还没有保存账号</p>';
  if (html === savedAccountsHtml) return;
  // Refresh the list only. Never reset a credential draft on a remote change.
  $('#savedAccountList').innerHTML = savedAccountsHtml = html;
  const editing = $('#accountId').value;
  if (editing && !accounts.some(account => account.id === editing)) {
    invalidateAccountInspection();
    $('#accountFeedback').hidden = false;
    $('#accountFeedback').textContent = '该账号已被删除，无法更新登录。要重新绑定，请点击「改为新增账号」。';
  }
}

function loadAccounts(force = false) {
  if (!state.adminAuthenticated || state.savingAccount || approvalPath() || $('#accountManagerContent').hidden) return;
  return accountReads.request(force);
}

function showAccountManager(unlocked) {
  $('#navigation a[href="#/accounts"]').hidden = !unlocked;
  if (!unlocked) $('#accountBinding').hidden = true;
  $('#accountManagerContent').hidden = !unlocked;
  $('#testNotificationButton').hidden = !unlocked;
}

async function configureAccountManagement() {
  state.capabilities = await api('/api/config/capabilities');
  const unlocked = !approvalPath() && (state.capabilities.remoteAccountManagement || state.capabilities.localAccountManagement);
  showAccountManager(unlocked);
  syncNavigation();
  if (unlocked) loadAccounts();
}

async function enterDashboard() {
  showDashboard();
  if (['#/accounts', '#accountBinding'].includes(location.hash)) {
    for (const panel of views) panel.hidden = true;
  } else syncNavigation();
  try {
    await refresh();
    if (!state.adminAuthenticated) return;
    await configureAccountManagement();
    connectUpdates();
    if (approvalPath() && state.dashboard && !$('[data-view="monitor"]').hidden) showConfirmation();
  } catch (error) {
    if (error.status === 401) showLogin('登录已过期，请重新登录');
    else { syncNavigation(); toast(error.message); }
  }
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  $('#loginError').textContent = '';
  try {
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: $('#loginPassword').value }) });
    $('#loginPassword').value = '';
    await enterDashboard();
    toast('登录成功');
  } catch (error) {
    showLogin(error.message);
  } finally { button.disabled = false; }
});

$('#adminLogout').addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch { return toast('退出失败，请重试'); }
  showLogin('已安全退出');
});

$('#testNotificationButton').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.setAttribute('aria-busy', 'true');
  button.disabled = true;
  try {
    const result = await api('/api/notifications/test', { method: 'POST' });
    toast(`测试通知发送成功（${result.succeeded}/${result.attempted}）`);
    await refresh();
  } catch (error) { toast(error.message); } finally {
    button.removeAttribute('aria-busy');
    button.disabled = !Object.values(state.dashboard?.notificationChannels || {}).some(Boolean);
  }
});

$('#savedAccountList').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-account-action]');
  if (!button || state.savingAccount) return;
  const { accountAction: action, accountId: id, accountName: name, accountType: type } = button.dataset;
  if (action === 'update') {
    setAccountForm({ id, name, type });
    $('#accountAuthorization').focus();
    toast('请粘贴该账号最新的请求标头');
    return;
  }
  if (action === 'delete' && !confirm(`确定删除“${button.closest('.saved-account').querySelector('strong').textContent}”吗？加密凭证也会一并删除。`)) return;
  state.savingAccount = true;
  accountReads.cancel();
  dashboardReads.cancel();
  button.disabled = true;
  try {
    if (action === 'activate') {
      const dashboard = await api(`/api/autodl/accounts/${encodeURIComponent(id)}`, { method: 'POST' });
      render(dashboard);
      toast('已切换监控账号');
    } else if (action === 'delete') {
      const result = await api(`/api/autodl/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if ($('#accountId').value === id) setAccountForm();
      renderSavedAccounts(result.accounts);
      render(result.dashboard);
      toast('本地账号已删除');
    }
  } catch (error) { toast(error.message); } finally {
    state.savingAccount = false;
    button.disabled = false;
    loadAccounts(true);
  }
});

$('#accountForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.savingAccount) return;
  invalidateAccountInspection();
  const revision = state.accountFormRevision;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api('/api/autodl/session/inspect', {
      method: 'POST',
      body: JSON.stringify({
        accountType: $('#accountType').value,
        accountId: $('#accountId').value,
        authorization: $('#accountAuthorization').value,
        cookie: $('#accountCookie').value,
        appVersion: $('#accountAppVersion').value
      })
    });
    if (revision !== state.accountFormRevision) return;
    state.autoDlSessionToken = result.token;
    $('#accountAuthorization').value = '';
    $('#accountCookie').value = '';
    const selected = new Set(result.selectedInstanceUuids);
    $('#instanceChoices').innerHTML = result.instances.map((instance) => `<label class="instance-choice">
      <input type="checkbox" name="instanceUuid" value="${escapeHtml(instance.id)}" ${selected.has(instance.id) ? 'checked' : ''}>
      <span><strong>${escapeHtml(instance.name)}</strong><small>${escapeHtml(instance.model)} · ${escapeHtml(instance.region)} · ${escapeHtml(instance.status)}</small></span>
    </label>`).join('') || '<p class="empty">当前账号没有可选择的实例</p>';
    $('#instanceSelection').hidden = false;
    $('#instanceSelection .primary').textContent = result.instances.length ? '开始监控所选实例' : '自动监控以后新增的实例';
    $('#accountFeedback').hidden = false;
    $('#accountFeedback').textContent = '验证成功，请确认监控范围，或仅绑定账号看市场。';
    $('#instanceChoices input')?.focus();
  } catch (error) {
    if (revision === state.accountFormRevision) {
      $('#accountFeedback').hidden = false;
      $('#accountFeedback').textContent = error.message;
    }
  }
  finally { button.disabled = false; }
});

$('#instanceSelection').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.autoDlSessionToken || state.savingAccount) return;
  const marketOnly = event.submitter === $('#bindMarketOnly');
  const button = event.submitter || event.currentTarget.querySelector('.primary');
  const instanceUuids = marketOnly ? [] : [...event.currentTarget.querySelectorAll('input[name="instanceUuid"]:checked')].map((input) => input.value);
  if (!marketOnly && !instanceUuids.length && $('#instanceChoices input') && !confirm('当前实例将全部关闭监控，以后新增的实例仍会自动加入。确定保存吗？')) return;
  if (marketOnly && $('#accountId').value && !confirm('仅绑定账号将取消此账号原来的实例监控。确定继续吗？')) return;
  if (!$('#accountName').reportValidity()) return;
  state.savingAccount = true;
  accountReads.cancel();
  dashboardReads.cancel();
  $('#accountType').disabled = true;
  button.disabled = true;
  try {
    const dashboard = await api('/api/autodl/session/select', {
      method: 'POST',
      body: JSON.stringify({
        token: state.autoDlSessionToken,
        instanceUuids,
        monitorAll: !marketOnly,
        marketOnly,
        name: $('#accountName').value,
        accountId: $('#accountId').value
      })
    });
    setAccountForm();
    render(dashboard);
    if (marketOnly) location.hash = '#/market';
    toast(marketOnly ? '账号已绑定，请选择市场 GPU 型号' : '已开始监控所选实例');
  } catch (error) { toast(error.message); }
  finally {
    state.savingAccount = false;
    loadAccounts(true);
    $('#accountType').disabled = Boolean($('#accountId').value);
    button.disabled = false;
  }
});

async function initialize() {
  try {
    const session = await api('/api/admin/session');
    $('#adminLogout').hidden = session.localBypass;
    if (!session.authenticated) return showLogin();
    await enterDashboard();
  } catch (error) {
    showLogin(error.message);
  }
}

await initialize();
setInterval(() => {
  if (Date.now() - lastUpdate >= 14000 || stream?.readyState !== 1) updateWhenReady();
  // Removing an inactive account doesn't change the monitor snapshot or emit SSE.
  if (!$('#accountBinding').hidden) loadAccounts();
}, 15000);
