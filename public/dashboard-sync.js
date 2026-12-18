// A slow read must still be displayed even if more updates arrived in flight.
// Collapse those updates into one follow-up. Explicit actions can supersede a
// read, in which case even a late response that ignores abort cannot commit.
export function coalescedRead({ read, apply, failed, retry }) {
  let current;

  function cancel() {
    current?.controller.abort();
    current = null;
  }

  async function run(job, force) {
    const { signal } = job.controller;
    try {
      const result = await read(signal, force);
      if (signal.aborted) return false;
      current = null;
      apply(result);
      return true;
    } catch (error) {
      if (!signal.aborted) failed(error, force);
      return false;
    } finally {
      if (current === job) current = null;
      if (!signal.aborted && job.again) retry();
    }
  }

  function request(force = false) {
    if (current && !force) {
      current.again = true;
      return current.promise;
    }
    cancel();
    const job = current = { controller: new AbortController() };
    job.promise = run(job, force);
    return job.promise;
  }

  return { request, cancel };
}

// These fields affect the saved-account list. Fluctuating inventory does not.
export function accountIdentity(account) {
  return account && JSON.stringify([account.id, account.name, account.monitorAll, account.boundAt]);
}

export function monitorStatus({ providerType, accountSession, paused, market }) {
  const unbound = providerType === 'managed' && !accountSession;
  const instancesOn = !unbound && !paused && accountSession?.selectedCount !== 0;
  const waiting = !paused && accountSession?.monitorAll && !instancesOn;
  const marketOn = market?.settings.enabled && !market.paused;
  const text = instancesOn ? (marketOn ? '实例和市场监控中' : '实例监控中')
    : marketOn ? '市场监控中' : unbound ? '尚未绑定账号' : waiting ? '等待新增实例'
    : paused || market?.paused ? '监控已暂停' : '未监控';
  return { text, className: instancesOn || marketOn || waiting ? 'ok' : 'paused' };
}
