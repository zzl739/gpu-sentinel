const state = { dashboard: null, activeApproval: null, autoDlSessionToken: null, capabilities: null, adminAuthenticated: false };
const $ = (selector) => document.querySelector(selector);
const fmtTime = (value) => value ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value)) : '—';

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
    if (response.status === 401 && !path.startsWith('/api/admin/')) showLogin('登录已过期，请重新登录');
    throw error;
  }
  return body;
}

function showLogin(message = '') {
  state.adminAuthenticated = false;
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

function renderTargets(targets) {
  $('#targetCount').textContent = `(${targets.length})`;
  const available = targets.filter((item) => item.available).length;
  $('#targetSummary').textContent = `可用 ${available} / 不可用 ${targets.length - available}`;
  $('#targetsBody').innerHTML = targets.map((target) => `<tr>
    <td>${escapeHtml(target.name)}</td><td>${escapeHtml(target.provider)}</td><td>${escapeHtml(target.model)}</td><td>${escapeHtml(target.region)}</td>
    <td class="price">${Number(target.price) > 0 ? `¥ ${Number(target.price).toFixed(2)}` : '以控制台为准'}</td><td><span class="availability ${target.available ? 'yes' : ''}">${escapeHtml(target.availabilityLabel || (target.available ? '可用' : '不可用'))}</span></td>
    <td>${fmtTime(target.checkedAt)}</td><td><button class="row-action" data-target="${target.id}" ${target.available ? '' : 'disabled'}>${target.available ? '查看确认' : '暂无库存'}</button></td>
  </tr>`).join('') || '<tr><td colspan="8" class="empty">还没有监控目标</td></tr>';
}

function renderEvents(events) {
  $('#eventList').innerHTML = events.map((event) => `<li class="${event.type}"><div class="event-time">${fmtTime(event.at)}</div><div class="event-message">${escapeHtml(event.message)}</div></li>`).join('') || '<li class="empty">尚无事件</li>';
}

function selectApproval(approval) {
  state.activeApproval = approval || null;
  const card = $('#approvalCard');
  card.hidden = !approval;
  if (!approval) return;
  $('#approvalModel').textContent = approval.target.model;
  $('#approvalTarget').textContent = approval.target.name;
  $('#approvalRegion').textContent = approval.target.region;
  $('#approvalPrice').textContent = `¥ ${Number(approval.target.price).toFixed(2)} / 小时`;
  $('#approvalExpiry').textContent = fmtTime(approval.expiresAt);
  if (location.pathname.startsWith('/approve/')) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function render(dashboard) {
  state.dashboard = dashboard;
  const available = dashboard.targets.filter((item) => item.available).length;
  $('#availableCount').textContent = available;
  $('#summarySuffix').textContent = dashboard.providerType?.startsWith('autodl-') ? '个可确认开机实例' : '个可用 GPU';
  $('#lastChecked').textContent = dashboard.lastCheckedAt ? `${new Date(dashboard.lastCheckedAt).toLocaleDateString('zh-CN')} ${fmtTime(dashboard.lastCheckedAt)}` : '等待首次检测';
  $('#sinceText').textContent = dashboard.paused ? '监控已暂停' : `上次检测 ${fmtTime(dashboard.lastCheckedAt)}`;
  $('.side-status span').textContent = dashboard.paused ? '监控已暂停' : '监控运行中';
  $('#pauseButton span').textContent = dashboard.paused ? '继续监控' : '暂停监控';
  const accountState = $('#accountState');
  if (accountState) accountState.textContent = dashboard.accountSession ? `已绑定 · ${dashboard.accountSession.selectedCount} 个实例` : '尚未绑定';
  const serverChanStatus = $('#serverChanStatus');
  if (serverChanStatus) {
    serverChanStatus.textContent = dashboard.notificationChannels?.serverChan ? '已加载' : '未配置';
    serverChanStatus.className = dashboard.notificationChannels?.serverChan ? 'ok' : '';
  }
  renderTargets(dashboard.targets);
  renderEvents(dashboard.events);
  const tokenFromPath = location.pathname.match(/^\/approve\/([^/]+)/)?.[1];
  const approval = dashboard.approvals.find((item) => item.token === tokenFromPath) || dashboard.approvals[0];
  selectApproval(approval);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
}

async function refresh(force = false) {
  try {
    render(force ? await api('/api/monitor/check', { method: 'POST' }) : await api('/api/dashboard'));
  } catch (error) { toast(error.message); }
}

$('#refreshButton').addEventListener('click', () => refresh(true));
$('#pauseButton').addEventListener('click', async () => {
  try { render(await api('/api/monitor/pause', { method: 'POST', body: JSON.stringify({ paused: !state.dashboard.paused }) })); } catch (error) { toast(error.message); }
});
$('#targetsBody').addEventListener('click', (event) => {
  const button = event.target.closest('[data-target]');
  if (!button) return;
  const approval = state.dashboard.approvals.find((item) => item.targetId === button.dataset.target);
  if (approval) { selectApproval(approval); $('#approvalCard').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
});
$('#approvalCard').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-decision]');
  if (!button || !state.activeApproval) return;
  const buttons = [...document.querySelectorAll('[data-decision]')];
  buttons.forEach((item) => item.disabled = true);
  try {
    const result = await api(`/api/approvals/${state.activeApproval.token}/decision`, { method: 'POST', body: JSON.stringify({ decision: button.dataset.decision }) });
    toast(result.status === 'approved' ? '开机请求已提交' : '已选择暂不开机');
    if (location.pathname.startsWith('/approve/')) history.replaceState({}, '', '/');
    await refresh();
  } catch (error) { toast(error.message); } finally { buttons.forEach((item) => item.disabled = false); }
});
$('#copyLink').addEventListener('click', async () => {
  if (!state.activeApproval) return;
  const url = `${location.origin}/approve/${state.activeApproval.token}`;
  try { await navigator.clipboard.writeText(url); toast('确认链接已复制'); } catch { toast(url); }
});

function renderSavedAccounts(accounts) {
  $('#savedAccountList').innerHTML = accounts.map((account) => `<div class="saved-account ${account.active ? 'active' : ''}">
    <div><strong>${escapeHtml(account.name)}</strong><small>${account.instanceUuids.length} 个实例${account.active ? ' · 当前监控' : ''}</small></div>
    <div class="saved-account-actions">
      <button type="button" data-account-action="activate" data-account-id="${escapeHtml(account.id)}" ${account.active ? 'disabled' : ''}>启用</button>
      <button type="button" data-account-action="update" data-account-id="${escapeHtml(account.id)}" data-account-name="${escapeHtml(account.name)}">更新登录</button>
      <button type="button" data-account-action="delete" data-account-id="${escapeHtml(account.id)}">删除</button>
    </div>
  </div>`).join('') || '<p class="empty">还没有保存子账户</p>';
}

async function loadAccounts() {
  const result = await api('/api/autodl/accounts');
  renderSavedAccounts(result.accounts);
}

function showAccountManager(unlocked) {
  $('#accountManagerContent').hidden = !unlocked;
  $('#testNotificationButton').hidden = !unlocked;
}

async function configureAccountManagement() {
  state.capabilities = await api('/api/config/capabilities');
  if (location.pathname.startsWith('/approve/')) {
    $('#accountBinding').hidden = true;
    $('#testNotificationButton').hidden = true;
    return;
  }
  if (!state.capabilities.remoteAccountManagement) {
    if (!state.capabilities.localAccountManagement) $('#accountBinding').hidden = true;
    $('#testNotificationButton').hidden = true;
    if (!state.capabilities.localAccountManagement) return;
  }
  showAccountManager(true);
  await loadAccounts();
}

async function enterDashboard() {
  showDashboard();
  try {
    await refresh();
    await configureAccountManagement();
  } catch (error) {
    if (error.status === 401) showLogin('登录已过期，请重新登录');
    else toast(error.message);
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
  try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* Clear the local UI even if the request fails. */ }
  showLogin('已安全退出');
});

$('#testNotificationButton').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api('/api/notifications/test', { method: 'POST' });
    toast(`测试通知发送成功（${result.succeeded}/${result.attempted}）`);
    await refresh();
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});

$('#savedAccountList').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-account-action]');
  if (!button) return;
  const { accountAction: action, accountId: id, accountName: name } = button.dataset;
  if (action === 'update') {
    $('#accountId').value = id;
    $('#accountName').value = name;
    $('#accountAuthorization').focus();
    toast('请粘贴该子账户最新的 Authorization 和 Cookie');
    return;
  }
  if (action === 'delete' && !confirm('确定删除这个本地子账户吗？加密凭证也会一并删除。')) return;
  button.disabled = true;
  try {
    if (action === 'activate') {
      const dashboard = await api(`/api/autodl/accounts/${encodeURIComponent(id)}`, { method: 'POST' });
      render(dashboard);
      toast('已切换监控子账户');
    } else if (action === 'delete') {
      const result = await api(`/api/autodl/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      renderSavedAccounts(result.accounts);
      render(result.dashboard);
      toast('本地子账户已删除');
    }
    await loadAccounts();
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});

$('#accountForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api('/api/autodl/session/inspect', {
      method: 'POST',
      body: JSON.stringify({
        authorization: $('#accountAuthorization').value,
        cookie: $('#accountCookie').value
      })
    });
    state.autoDlSessionToken = result.token;
    $('#accountAuthorization').value = '';
    $('#accountCookie').value = '';
    $('#instanceChoices').innerHTML = result.instances.map((instance) => `<label class="instance-choice">
      <input type="checkbox" name="instanceUuid" value="${escapeHtml(instance.id)}" checked>
      <span><strong>${escapeHtml(instance.name)}</strong><small>${escapeHtml(instance.model)} · ${escapeHtml(instance.region)} · ${escapeHtml(instance.status)}</small></span>
    </label>`).join('') || '<p class="empty">当前账号没有可选择的实例</p>';
    $('#instanceSelection').hidden = result.instances.length === 0;
    toast(`账号验证成功，发现 ${result.instances.length} 个实例`);
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});

$('#instanceSelection').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const instanceUuids = [...document.querySelectorAll('input[name="instanceUuid"]:checked')].map((input) => input.value);
  button.disabled = true;
  try {
    const dashboard = await api('/api/autodl/session/select', {
      method: 'POST',
      body: JSON.stringify({
        token: state.autoDlSessionToken,
        instanceUuids,
        name: $('#accountName').value,
        accountId: $('#accountId').value
      })
    });
    state.autoDlSessionToken = null;
    $('#instanceSelection').hidden = true;
    $('#accountForm').reset();
    render(dashboard);
    await loadAccounts();
    toast('已开始监控所选子账号实例');
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});

async function initialize() {
  try {
    const session = await api('/api/admin/session');
    if (!session.authenticated) return showLogin();
    await enterDashboard();
  } catch (error) {
    showLogin(error.message);
  }
}

await initialize();
setInterval(() => { if (state.adminAuthenticated) refresh(); }, 15000);
