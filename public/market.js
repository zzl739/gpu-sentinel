export function marketPanel({ api, render, refresh, toast, fmtTime, escapeHtml }) {
  const $ = selector => document.querySelector(selector);
  const toggle = $('#marketToggle'), apply = $('#marketApply'), search = $('#marketSearch');
  const region = $('#marketRegion'), all = $('#marketAll'), choices = $('#marketChoices');
  const feedback = $('#marketFeedback'), retry = $('#marketRetry');
  let current, identity, catalog, loading, saved, saving = false;
  let pendingRefresh;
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
    $('#marketAccount').textContent = '';
  }

  function filterChoices() {
    const value = search.value.trim().toLowerCase();
    for (const input of inputs()) input.parentElement.hidden = !input.value.toLowerCase().includes(value);
    $('#marketNoMatch').hidden = Boolean(choices.querySelector('label:not([hidden])'));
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
      settings.enabled ? '请选择至少一种型号，或关闭监控。当前仍按原设置监控。' : '勾选一个或多个型号后，即可开启监控。';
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
    choices.innerHTML = catalog.models.map(model => `<label>
      <input type="checkbox" value="${escapeHtml(model)}" ${settings.all || settings.models.includes(model) ? 'checked' : ''}>
      <span>${escapeHtml(model)}</span><small></small></label>`).join('');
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
    const { checkedAt, machines, settings, checking, error } = market;
    $('#marketResults').hidden = !settings.enabled;
    if (!settings.enabled) return;
    $('#marketFound').textContent = error || !checkedAt ? '' : '· ' + machines.length + ' 台';
    $('#marketTime').textContent = (settings.region || '全部地区') + ' · ' +
      (current.paused ? '监控已暂停' : checking ? '检测中…' : checkedAt ? '更新 ' + fmtTime(checkedAt) : '等待检测');
    const list = $('#marketList');
    if (error || !machines.length) {
      const message = error ? '检测失败，' + error : checkedAt ? '所选型号暂无可租机器' : current.paused ? '请在监控台继续监控' : '正在查询空闲 GPU…';
      list.innerHTML = '<p class="empty">' + escapeHtml(message) + '</p>';
      return;
    }
    list.innerHTML = machines.map(row => `<div class="market-row">
      <strong>${escapeHtml(row.model)}</strong><span>${escapeHtml(row.region)} · ${escapeHtml(row.name)}</span>
      <span class="price">${row.price == null ? '价格待确认' : '¥' + row.price.toFixed(2) + ' / 卡时'}</span>
      <strong class="ok">可租 ${row.idle} 卡</strong></div>`).join('');
  }

  function update(dashboard) {
    const { market, accountSession: account, paused, providerType } = dashboard;
    if (!market) return;
    const key = account?.id || providerType;
    if (identity !== key) reset();
    identity = key;
    current = dashboard;
    const { settings, machines, error, checkedAt, supported } = market;
    const status = !settings.enabled ? '已关闭' : paused ? '已暂停' : error ? '检测失败' : !checkedAt ? '等待检测' : '监控中';
    $('#marketOverview').hidden = !settings.enabled;
    $('#marketOverview span').textContent = (status === '监控中' ? machines.length + ' 台可租' : status) + ' →';
    if ($('[data-view="market"]').hidden) return;
    $('#marketAccount').textContent = (account?.name || (providerType === 'mock' ? '模拟数据' : 'AutoDL')) + ' · 按量计费 · 只提醒，不自动租用';
    $('#marketState').textContent = supported ? status : '未绑定';
    $('#marketState').className = error ? 'error' : settings.enabled && !paused ? 'ok' : '';
    $('#marketUnavailable').hidden = supported;
    toggle.hidden = !supported;
    toggle.textContent = settings.enabled ? '关闭监控' : '开启监控';
    toggle.classList.toggle('primary', !settings.enabled);
    toggle.setAttribute('aria-checked', String(settings.enabled));
    toggle.disabled = saving || (!catalog && !settings.enabled);
    const channels = Object.entries(dashboard.notificationChannels).filter(([, enabled]) => enabled)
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
    for (const input of inputs()) {
      const badge = input.parentElement.querySelector('small');
      const count = counts.get(input.value);
      badge.textContent = settings.region === region.value && count ? '空闲 ' + count.idle : '';
      badge.title = count?.total ? '市场汇总：' + count.idle + ' / ' + count.total + ' 卡空闲' : '';
      badge.className = count?.idle > 0 ? 'ok' : '';
    }
    editState();
  }

  async function save(enabled) {
    const owner = identity;
    const button = enabled && current.market.settings.enabled ? apply : toggle;
    const settings = { accountId: current.accountSession?.id ?? null, enabled, all: all.checked,
      models: all.checked ? [] : checked(), region: region.value };
    saving = true;
    button.setAttribute('aria-busy', 'true');
    toggle.disabled = apply.disabled = true;
    $('#marketEditor').inert = true;
    feedback.textContent = '';
    try {
      const dashboard = await api('/api/market/settings', { method: 'POST', body: JSON.stringify(settings) });
      if (identity !== owner) return;
      render(dashboard);
      toast(!enabled ? '市场监控已关闭' : dashboard.paused ? '设置已保存，请在监控台继续监控' : '市场监控已开启');
      clearTimeout(pendingRefresh);
      // Only read the cached dashboard here; never launch another inventory scan.
      const showFirstScan = async () => {
        if (identity !== owner || !current?.market.checking || current.market.checkedAt) return;
        if (await refresh()) pendingRefresh = setTimeout(showFirstScan, 2000);
      };
      if (dashboard.market.checking) pendingRefresh = setTimeout(showFirstScan, 1200);
    } catch (error) {
      if (identity === owner) feedback.textContent = error.message;
      if (error.status === 409 && current) refresh();
    } finally {
      button.removeAttribute('aria-busy');
      $('#marketEditor').inert = false;
      saving = false;
      if (current) update(current);
    }
  }

  all.addEventListener('change', () => {
    for (const input of inputs()) input.checked = all.checked;
    editState();
  });
  search.addEventListener('input', filterChoices);
  region.addEventListener('change', () => update(current));
  choices.addEventListener('change', editState);
  toggle.addEventListener('click', () => save(!current.market.settings.enabled));
  apply.addEventListener('click', () => save(true));
  retry.addEventListener('click', load);
  return { update, reset };
}
