// Market rows are read-only inventory. They must never become instance targets.
const isGpu = name => typeof name === 'string' && name.trim() && !/^cpu(?:\b|_)/i.test(name.trim());
const unique = items => [...new Set(items)];

// AutoDL's "1 卡可租" link uses region_sign (not the displayed region name).
// The idle count is inventory, never the number the user intends to rent.
const routePart = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export function rentalUrl({ regionSign, machineId }) {
  if (!routePart(regionSign) || !routePart(machineId)) return '';
  return `https://www.autodl.com/create/${regionSign}/${machineId}/1/payg`;
}

export function machineQuery(regionSigns, models, amount = 1, page = 1, size = 100) {
  return {
    charge_type: 'payg', chip_corp: [], cpu_arch: [], date_from: '', date_range: '', date_to: '',
    default_order: true, gpu_idle_num: amount, gpu_idle_type: '', gpu_type_name: models,
    instance_disk_size_order: '', machine_tag_name: [], mount_net_disk: false,
    page_index: page, page_size: size, pay_price_order: '', region_sign: '', region_sign_list: regionSigns
  };
}

function marketMachine(row, selected, signs) {
  const model = String(row.gpu_name || row.gpu_type_name || '').trim();
  const machineId = String(row.machine_id ?? '').trim();
  // A free physical card is not necessarily orderable (e.g. instance quota full).
  const free = Number(row.gpu_idle_num);
  const idle = row.gpu_order_num == null ? free : Math.min(free, Number(row.gpu_order_num));
  if (!selected.has(model) || !machineId || !Number.isSafeInteger(idle) || idle < 1) return;
  if (row.region_sign && !signs.includes(row.region_sign)) return;
  // The market includes offline hosts with nonzero idle counts.
  if ((row.on_line != null && Number(row.on_line) !== 2) ||
      (row.health_status != null && Number(row.health_status) !== 0) ||
      (row.heart_status != null && Number(row.heart_status) !== 0) ||
      (Number(row.max_instance_num) > 0 && Number(row.binding_instance_num) >= Number(row.max_instance_num)) ||
      row.payg === false || row.payg === 0) return;
  const price = Number(row.payg_price);
  const regionSign = row.region_sign || '';
  return {
    machineId, regionSign, rentalUrl: rentalUrl({ machineId, regionSign }),
    model, idle, name: String(row.machine_alias || row.machine_name || machineId),
    region: String(row.region_name || row.region_sign || '未知地区'),
    price: Number.isFinite(price) && price > 0 ? price / 1000 : null
  };
}

export class AutoDLMarket {
  constructor(provider) { this.provider = provider; }

  async catalog() {
    if (this.expiresAt > Date.now()) return this.directory;
    if (!this.loading) {
      this.loading = this.loadCatalog().finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  async loadCatalog() {
    const [{ data: types }, { data: regions }] = await Promise.all([
      this.provider.request('/api/v1/machine/gpu_type'),
      this.provider.request('/api/v1/region/list')
    ]);
    const models = unique((types || []).map(item => item.gpu_name).filter(isGpu).map(name => name.trim()));
    const sites = (regions || []).filter(item => item.region_sign && item.region_name &&
      (!item.visible || item.visible === 'all') && (!item.used_for || item.used_for === 'all'));
    if (!models.length || !sites.length) throw new Error('市场型号或地区列表为空');
    this.sites = sites;
    this.directory = { models, regions: unique(sites.map(item => item.region_name)) };
    this.expiresAt = Date.now() + 15 * 60_000;
    return this.directory;
  }

  async scan(settings, signal) {
    await this.catalog();
    signal.throwIfAborted();
    const signs = unique(this.sites.filter(site => !settings.region || settings.region === site.region_name)
      .map(site => site.region_sign));
    if (!signs.length) throw new Error('监控地区已不可用，请重新选择');
    const path = this.provider.accountType === 'sub' ? '/api/v1/sub_user' : '/api/v1';
    const { data } = await this.provider.request(path + '/machine/region/gpu_type', { region_sign_list: signs }, signal);
    if (!Array.isArray(data) || !data.length) throw new Error('市场库存格式异常');
    // Fetch host details only for selected models reporting idle stock this round.
    const counts = new Map();
    for (const entry of data) {
      for (const [model, stats] of Object.entries(entry || {})) {
        if (!isGpu(model) || (!settings.all && !settings.models.includes(model))) continue;
        const idle = Number(stats?.idle_gpu_num), total = Number(stats?.total_gpu_num);
        if (Number.isSafeInteger(idle) && idle >= 0) counts.set(model, { model, idle, total });
      }
    }
    const selected = new Set([...counts.values()].filter(row => row.idle > 0).map(row => row.model));
    const machines = new Map();
    if (selected.size) {
      const size = 500;
      for (let page = 1; ; page++) {
        signal.throwIfAborted();
        if (page > 100) throw new Error('算力市场页数过多，请缩小监控范围');
        const { data: block } = await this.provider.request(this.provider.machineListPath,
          machineQuery(signs, [...selected], 1, page, size), signal);
        if (!Array.isArray(block?.list)) throw new Error('市场机器列表格式异常');
        for (const row of block.list) {
          const machine = marketMachine(row, selected, signs);
          if (machine && (!settings.region || !row.region_name || machine.region === settings.region)) {
            machines.set(machine.machineId, machine);
          }
        }
        const pages = Number(block.max_page) || Math.ceil(Number(block.result_total ?? block.total_count ?? block.total) / (Number(block.page_size) || size));
        if (!block.list.length || (pages > 0 ? page >= pages : block.list.length < size)) break;
      }
    }
    return { counts: [...counts.values()], machines: [...machines.values()] };
  }
}

export const demoMarket = {
  async catalog() {
    return { models: ['RTX 5090', 'RTX 4090', 'RTX 4090D', 'RTX 3080 Ti', 'H800', 'A800-80GB', 'vGPU-32GB'],
      regions: ['华东区', '华北区', '西南区'] };
  },
  async scan(settings) {
    const { models, regions } = await this.catalog();
    const counts = [], machines = [];
    models.forEach((model, index) => {
      if (!settings.all && !settings.models.includes(model)) return;
      const region = regions[index % regions.length];
      const idle = (!settings.region || settings.region === region) && index % 2 === 0 ? index % 3 + 1 : 0;
      counts.push({ model, idle, total: 24 });
      if (idle) machines.push({ machineId: 'demo-' + index, name: '演示机 ' + (index + 1), region, model, idle, price: 3.2 });
    });
    return { counts, machines };
  }
};
