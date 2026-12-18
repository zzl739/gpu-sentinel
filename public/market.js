import { alertButton } from './notifications.js';

// Direct links come from the inventory provider, not from the editable model labels.
const directLink = row => row.rentalUrl?.startsWith('https://www.autodl.com/create/') ? row.rentalUrl : '';

export function marketPanel({ api, render, refresh, toast, fmtTime, escapeHtml }) {
  const $ = selector => document.querySelector(selector);
  const toggle = $('#marketToggle'), apply = $('#marketApply'), search = $('#marketSearch');
  const region = $('#marketRegion'), all = $('#marketAll'), choices = $('#marketChoices');
  const feedback = $('#marketFeedback'), retry = $('#marketRetry');
  const pauseButtons = document.querySelectorAll('[data-market-pause]');
  let current, identity, catalog, loading, saved, saving = false;
  let pendingRefresh, lastRows;
  const inputs = () => [...choices.querySelectorAll('input')];
  const checked = () => inputs().filter(input => input.checked).map(input => input.value);

  function reset() {
    clearTimeout(pendingRefresh);
    current = identity = catalog = loading = saved = null;
    saving = false;
    choices.replaceChildren();
    search.value = feedback.textContent = '';
    $('#marketEditor').hidden = $('#marketResults').hidden = retry.hidden = true;
    $('#marketList').replaceChildren();
    lastRows = null;
    $('#marketAccount').textContent = '';
  }

  function filterChoices() {
    const value = search.value.trim().toLowerCase();
    for (const input of inputs()) input.closest('.market-choice').hidden = !input.value.toLowerCase().includes(value);
    $('#marketNoMatch').hidden = Boolean(choices.querySelector('.market-choice:not([hidden])'));
  }

  function editState() {
    const settings = current.market.settings;
    const selected = checked();
    const every = selected.length > 0 && selected.length === catalog.models.length;
    all.checked = every;
    all.indeterminate = selected.length > 0 && !every;
    const dirty = every !== settings.all || region.value !== settings.region ||
      (!every && (settings.models.length !== selected.length || selected.some(model => !settings.models.includes(model))));
    $('#marketSelection').textContent = selected.length ? '已选 ' + selected.length + ' / ' + catalog.models.length + ' 个型号' +
      (every ? ' · 含新增型号，不同机器会分别触发提醒' : '') + (dirty && settings.enabled ? ' · 尚未保存' : '') :
      settings.enabled ? '请选择至少一种型号，或关闭监控。' : '勾选一个或多个型号后，即可开启监控。';
    apply.hidden = !settings.enabled || !dirty;
    apply.disabled = !selected.length || saving;
    toggle.disabled = saving || (!settings.enabled && !selected.length);
  }

  function populate() {
    const settings = current.market.settings;
    saved = JSON.stringify(settings);
    region.replaceChildren(new Option('全部地区', ''), ...catalog.regions.map(name => new Option(name, name)));
    region.value = settings.region;
    if (region.selectedIndex < 0) region.selectedIndex = 0;
    choices.innerHTML = catalog.models.map(model => `<div class="market-choice">
      <label><input type="checkbox" value="${escapeHtml(model)}" ${settings.all || settings.models.includes(model) ? 'checked' : ''}>
      <span>${escapeHtml(model)}</span><small></small></label>
      <a hidden target="_blank" rel="noopener noreferrer"></a></div>`).join('');
    $('#marketEditor').hidden = false;
    feedback.textContent = '';
    filterChoices();
  }

  async function load() {
    const request = loading = {};
    retry.hidden = true;
    feedback.textContent = '正在读取 GPU 型号…';
    try {
      const data = await api('/api/market/catalog');
      if (request !== loading) return;
      catalog = data;
      update(current);
    } catch (error) {
      if (request !== loading) return;
      feedback.textContent = error.message;
      retry.hidden = false;
    } finally { if (request === loading) loading = null; }
  }

  function results(market) {
    const { checkedAt, machines, settings, checking, error, paused } = market;
    $('#marketResults').hidden = !settings.enabled;
    if (!settings.enabled) return;
    $('#marketFound').textContent = paused || error || !checkedAt ? '' : '· ' + machines.length + ' 台';
    $('#marketTime').textContent = (settings.region || '全部地区') + ' · ' +
      (paused ? '已暂停' : checking ? '检测中…' : checkedAt ? '更新 ' + fmtTime(checkedAt) : '等待检测');
    const list = $('#marketList');
    if (paused || error || !machines.length) {
      const message = paused ? '市场监控已暂停，继续后将重新查询空卡。'
        : error ? '检测失败，' + error : checkedAt ? '所选型号暂无可租机器' : '正在查询空闲 GPU…';
      list.innerHTML = '<p class="empty">' + escapeHtml(message) + '</p>';
      lastRows = null;
      return;
    }
    const html = machines.map(row => {
      const url = directLink(row);
      const details = `<strong>${escapeHtml(row.model)}</strong><span>${escapeHtml(row.region)} · ${escapeHtml(row.name)}</span>
        <span class="price">${row.price == null ? '价格待确认' : '¥' + row.price.toFixed(2) + ' / 卡时'}</span>
        <strong class="ok">可租 ${row.idle} 卡</strong>`;
      if (current.providerType === 'mock') return `<div class="market-row">${details}</div>`;
      const href = url || 'https://www.autodl.com/market/list';
      const alert = alertButton(current, 'market', row.machineId, row.name, true, escapeHtml);
      return `<div class="market-host"><a class="market-row" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${details}
        <span class="rent-action">${url ? '去租用' : '查看市场'} ↗</span></a>${alert}</div>`;
    }).join('');
    // Don't interrupt a click or keyboard focus on unchanged inventory during polling.
    if (lastRows !== html) {
      const focused = list.contains(document.activeElement) && document.activeElement;
      list.innerHTML = html;
      lastRows = html;
      if (focused) [...list.querySelectorAll('a,button')].find(item => focused.href
        ? item.href === focused.href : item.dataset.alertId === focused.dataset.alertId)?.focus({ preventScroll: true });
    }
  }

  function update(dashboard) {
    const { market, accountSession: account, providerType } = dashboard;
    if (!market) return;
    const key = account?.id || providerType;
    if (identity !== key) reset();
    identity = key;
    current = dashboard;
    const { settings, machines, error, checkedAt, supported, paused } = market;
    const status = !settings.enabled ? '已关闭' : paused ? '已暂停' : error ? '检测失败' : !checkedAt ? '等待检测' : '监控中';
    $('#marketOverview').hidden = !settings.enabled;
    $('#marketOverview span').textContent = (status === '监控中' ? machines.length + ' 台可租' : status) + ' →';
    for (const button of pauseButtons) {
      button.hidden = !supported || !settings.enabled;
      button.textContent = paused ? '继续市场监控' : '暂停市场监控';
      button.disabled = saving;
    }
    if ($('[data-view="market"]').hidden) return;
    $('#marketAccount').textContent = (account?.name || (providerType === 'mock' ? '模拟数据' : 'AutoDL')) + ' · 按量计费 · 只提醒，不自动租用';
    $('#marketState').textContent = supported ? status : '未绑定';
    $('#marketState').className = paused ? 'paused' : error ? 'error' : settings.enabled ? 'ok' : '';
    $('#marketUnavailable').hidden = supported;
    toggle.hidden = !supported;
    toggle.textContent = settings.enabled ? '关闭监控' : '开启监控';
    toggle.classList.toggle('primary', !settings.enabled);
    toggle.setAttribute('aria-checked', String(settings.enabled));
    toggle.disabled = saving || (!catalog && !settings.enabled);
    const selected = dashboard.notificationPolicy?.channels.market;
    const channels = Object.entries(dashboard.notificationChannels).filter(([id, enabled]) => enabled && (!selected || selected.includes(id)))
      .map(([id]) => ({ serverChan: 'Server酱', bark: 'Bark', webhook: 'Webhook' })[id]);
    $('#marketChannel').textContent = !supported ? '' : providerType === 'mock' ? '演示模式不发送通知，退出演示后不保留设置。' :
      !channels.length ? '未启用通知渠道，请先在「通知与安全」核对配置。' : '空卡通知将发送至 ' + channels.join('、');
    if (!supported) return;
    results(market);
    if (!catalog) {
      if (!loading && retry.hidden) load();
      return;
    }
    // Never rebuild the user's draft or steal focus during dashboard polling.
    if (saved !== JSON.stringify(settings)) populate();
    const counts = new Map(market.counts.map(item => [item.model, item]));
    const best = new Map();
    if (!paused && !error && checkedAt && settings.enabled && providerType !== 'mock') {
      for (const row of machines) {
        if (directLink(row) && row.idle > (best.get(row.model)?.idle ?? 0)) best.set(row.model, row);
      }
    }
    for (const input of inputs()) {
      const badge = input.parentElement.querySelector('small');
      const link = input.closest('.market-choice').querySelector('a');
      const count = !paused && counts.get(input.value);
      const visible = input.checked && settings.region === region.value && count;
      const row = visible && count.idle > 0 && best.get(input.value);
      link.hidden = !row;
      if (row) {
        link.href = row.rentalUrl;
        link.textContent = '空闲 ' + count.idle + ' ↗';
        link.title = `前往 AutoDL 租用 ${row.model} · ${row.region} · ${row.name}（按量 1 卡）`;
        link.setAttribute('aria-label', link.title);
      } else {
        link.removeAttribute('href');
      }
      badge.textContent = visible && !row ? '空闲 ' + count.idle : '';
      badge.title = count?.total ? '市场汇总：' + count.idle + ' / ' + count.total + ' 卡空闲' : '';
      badge.className = count?.idle > 0 ? 'ok' : '';
    }
    editState();
  }

  async function changeMarket(button, path, body) {
    if (saving || !current) return;
    const owner = identity;
    const accountId = current.accountSession?.id ?? null;
    saving = true;
    button.setAttribute('aria-busy', 'true');
    toggle.disabled = apply.disabled = true;
    for (const control of pauseButtons) control.disabled = true;
    $('#marketEditor').inert = true;
    feedback.textContent = '';
    try {
      const dashboard = await api(path, { method: 'POST', body: JSON.stringify({ accountId, ...body }) });
      if (identity !== owner) return;
      render(dashboard);
      if ('paused' in body) toast(body.paused ? '市场监控已暂停' : '市场监控已继续');
      else toast(!body.enabled ? '市场监控已关闭' : dashboard.market.paused ? '设置已保存，市场监控仍暂停' : '市场监控已开启');
      clearTimeout(pendingRefresh);
      // Only read the cached dashboard here; never launch another inventory scan.
      const showFirstScan = async () => {
        if (identity !== owner || !current?.market.checking || current.market.checkedAt) return;
        if (await refresh()) pendingRefresh = setTimeout(showFirstScan, 2000);
      };
      if (dashboard.market.checking) pendingRefresh = setTimeout(showFirstScan, 1200);
    } catch (error) {
      if (identity === owner) {
        if ($('[data-view="market"]').hidden) toast(error.message);
        else feedback.textContent = error.message;
      }
      if (error.status === 409 && current) refresh();
    } finally {
      button.removeAttribute('aria-busy');
      $('#marketEditor').inert = false;
      saving = false;
      if (current) update(current);
    }
  }

  function save(enabled) {
    const button = enabled && current.market.settings.enabled ? apply : toggle;
    return changeMarket(button, '/api/market/settings', { enabled, all: all.checked,
      models: all.checked ? [] : checked(), region: region.value });
  }
  for (const button of pauseButtons) {
    button.addEventListener('click', () => changeMarket(button, '/api/market/pause', { paused: !current.market.paused }));
  }
  all.addEventListener('change', () => {
    for (const input of inputs()) input.checked = all.checked;
    update(current);
  });
  search.addEventListener('input', filterChoices);
  region.addEventListener('change', () => update(current));
  choices.addEventListener('change', () => update(current));
  toggle.addEventListener('click', () => save(!current.market.settings.enabled));
  apply.addEventListener('click', () => save(true));
  retry.addEventListener('click', load);
  return { update, reset };
}
