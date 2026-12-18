const $ = selector => document.querySelector(selector);
const names = { bark: 'Bark', serverChan: 'Server酱', webhook: 'Webhook' };
const groups = { instances: '#instanceChannels', market: '#marketChannels' };
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const when = date => {
  const value = new Date(date), today = new Date();
  const day = today.toDateString() === value.toDateString() ? '' : (value.getMonth() + 1) + '/' + value.getDate() + ' ';
  return day + clock.format(value);
};

function timing(row, available, paused) {
  const last = row.lastSentAt ? '上次成功 ' + when(row.lastSentAt) : '暂无成功记录';
  const summary = row.lastFailed ? '上次发送失败' : row.lastSentAt ? '上次 ' + when(row.lastSentAt)
    : row.lastAttemptAt ? '上次尝试 ' + when(row.lastAttemptAt) : '暂无发送记录';
  const next = paused ? '已暂停' : !row.enabled ? '未启用' : row.waitingForChange ? '再次空闲时'
    : !available ? '等待空卡' : Date.parse(row.nextAt) <= Date.now() ? '下轮检测' : '下次 ' + when(row.nextAt);
  return { last, next, summary };
}

export function alertButton(dashboard, scope, id, name, available, escapeHtml) {
  const info = dashboard.notificationState?.[scope]?.[id];
  if (!info || location.pathname.startsWith('/approve/')) return '';
  if (!dashboard.notificationPolicy) return '<span class="muted">演示模式</span>';
  const paused = scope === 'instances' ? dashboard.paused : dashboard.market.paused;
  const { summary, next } = timing(info, available, paused);
  const subtitle = info.mutedUntil ? '静音至 ' + when(info.mutedUntil) : next;
  return `<button type="button" class="host-alert" data-alert-id="${escapeHtml(id)}" data-scope="${scope}"
    aria-label="${escapeHtml(name)}，${summary}，${subtitle}，设置静音">
    <span class="${info.lastFailed ? 'error' : ''}">${summary}</span><span class="${info.mutedUntil ? 'paused' : ''}">${subtitle} ›</span></button>`;
}

export function notificationPanel({ api, render, toast, refresh }) {
  const form = $('#policy'), feedback = $('#policyFeedback'), dialog = $('#muteDialog');
  let current, editing, loaded, dirty = false, saving = false, muting = false;

  function controls() {
    const custom = $('#notifyInterval').value === 'custom';
    $('#customField').hidden = $('#customMinutes').disabled = !custom;
    $('#quietStart').disabled = $('#quietEnd').disabled = !$('#quietEnabled').checked;
    $('#quietEnd').setCustomValidity('');
    for (const group of Object.values(groups)) {
      const follow = $(group).querySelector('[data-follow]').checked;
      for (const input of $(group).querySelectorAll('[data-channel]')) {
        const active = Boolean(current.notificationChannels[input.value]);
        input.disabled = follow || !active;
        if (follow) input.checked = active;
      }
    }
    $('#savePolicy').disabled = $('#resetPolicy').disabled = !dirty || saving;
  }

  function populate() {
    const p = current.notificationPolicy;
    loaded = JSON.stringify([p, current.notificationChannels]);
    $('#notifyMode').value = p.mode;
    $('#notifyInterval').value = [1, 5, 10].includes(p.intervalMinutes) ? String(p.intervalMinutes) : 'custom';
    $('#customMinutes').value = p.intervalMinutes;
    $('#quietEnabled').checked = p.quiet.enabled;
    $('#quietStart').value = p.quiet.start;
    $('#quietEnd').value = p.quiet.end;
    for (const [scope, group] of Object.entries(groups)) {
      const values = p.channels[scope];
      const rows = Object.entries(names).map(([id, label]) =>
        `<label><input type="checkbox" data-channel value="${id}" ${values?.includes(id) ? 'checked' : ''}>${label}</label>`);
      $(group).querySelector('.channel-options')?.remove();
      $(group).insertAdjacentHTML('beforeend', `<div class="channel-options">
        <label><input type="checkbox" data-follow ${values === null ? 'checked' : ''}>跟随已启用渠道</label>${rows.join('')}</div>`);
    }
    dirty = false;
    feedback.className = 'muted';
    feedback.textContent = '取消跟随后可单独选渠道。全部取消则该类不推送。';
    controls();
  }

  form.addEventListener('input', () => {
    dirty = true;
    controls();
    feedback.className = 'muted';
    feedback.textContent = '尚未保存 · 免打扰只暂停自动通知，不影响检测。';
  });
  $('#resetPolicy').addEventListener('click', populate);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || !dirty) return;
    const channels = {};
    for (const [scope, group] of Object.entries(groups)) {
      channels[scope] = $(group).querySelector('[data-follow]').checked ? null
        : [...$(group).querySelectorAll('[data-channel]:checked')].map(item => item.value);
    }
    const quiet = { enabled: $('#quietEnabled').checked, start: $('#quietStart').value || '01:00', end: $('#quietEnd').value || '08:00' };
    if (quiet.enabled && quiet.start === quiet.end) {
      $('#quietEnd').setCustomValidity('开始时间和结束时间不能相同');
      return $('#quietEnd').reportValidity();
    }
    const interval = $('#notifyInterval').value;
    const intervalMinutes = Number(interval === 'custom' ? $('#customMinutes').value : interval);
    const policy = { mode: $('#notifyMode').value, quiet, channels, intervalMinutes };
    saving = form.inert = true;
    feedback.textContent = '正在保存…';
    try {
      const dashboard = await api('/api/notifications/settings', { method: 'POST', body: JSON.stringify(policy) });
      if (!current) return;
      dirty = false;
      loaded = null;
      render(dashboard);
      toast('通知设置已保存');
    } catch (error) {
      feedback.className = 'error';
      feedback.textContent = error.message;
    } finally {
      saving = form.inert = false;
      if (current) controls();
    }
  });

  function updateDialog() {
    const { id, scope, accountId } = editing;
    const market = scope === 'market';
    const row = market ? current.market.machines.find(item => String(item.machineId) === id)
      : current.targets.find(item => String(item.id) === id);
    if (!row || (current.accountSession?.id ?? null) !== accountId) {
      dialog.close();
      return false;
    }
    const info = current.notificationState[scope][id];
    const { last, next } = timing(info, market || row.available, market ? current.market.paused : current.paused);
    $('#muteName').textContent = row.name + ' · ' + row.model;
    $('#muteTimes').textContent = last + ' · ' + next;
    $('#muteHint').textContent = (info.lastFailed ? '上次发送失败，请查看活动日志。' : '') +
      (info.mutedUntil ? '已静音至 ' + when(info.mutedUntil) + '。' : '') +
      (market ? '仅静音这台机器的市场通知。' : '仅静音这台机器上的实例通知。') + '检测继续。';
    dialog.querySelector('[data-minutes="0"]').hidden = !info.mutedUntil;
    return true;
  }
  $('#content').addEventListener('click', event => {
    const button = event.target.closest('[data-alert-id]');
    if (!button || !current || muting) return;
    editing = { scope: button.dataset.scope, id: button.dataset.alertId, accountId: current.accountSession?.id ?? null };
    $('#muteError').textContent = '';
    if (updateDialog()) dialog.showModal();
  });
  $('#muteClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', async event => {
    const button = event.target.closest('[data-minutes]');
    if (!button || muting || !current) return;
    const minutes = Number(button.dataset.minutes);
    muting = true;
    button.setAttribute('aria-busy', 'true');
    try {
      const dashboard = await api('/api/notifications/mute', {
        method: 'POST', body: JSON.stringify({ ...editing, minutes })
      });
      if (!current || (current.accountSession?.id ?? null) !== editing.accountId) return;
      render(dashboard);
      dialog.close();
      toast(minutes ? '已静音 ' + minutes + ' 分钟' : '已取消静音');
    } catch (error) {
      $('#muteError').textContent = error.message;
      if (current && [404, 409].includes(error.status)) refresh();
    } finally {
      muting = false;
      button.removeAttribute('aria-busy');
    }
  });

  return {
    update(data) {
      current = data;
      form.hidden = !data.notificationPolicy || location.pathname.startsWith('/approve/');
      if (!form.hidden && !dirty && loaded !== JSON.stringify([data.notificationPolicy, data.notificationChannels])) populate();
      if (dialog.open) updateDialog();
    },
    reset() {
      dialog.close();
      loaded = current = null;
      dirty = false;
      form.hidden = true;
    },
    busy: () => saving || muting
  };
}
