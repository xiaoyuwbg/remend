/* Lotmi 控制台前端逻辑（原生 ES Module，无构建） */

const TOKEN_KEY = 'lotmi_web_token';
const tokenFromUrl = new URLSearchParams(location.search).get('token');
if (tokenFromUrl) localStorage.setItem(TOKEN_KEY, tokenFromUrl);
const token = localStorage.getItem(TOKEN_KEY) || '';

const state = {
  shop: '',
  shops: [],
  health: null,
  products: [],
  lastProductQuery: {},
};

/* ------------------------------- 基础工具 ------------------------------- */

async function api(path, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  if (token) headers['X-Web-Token'] = token;
  const res = await fetch(path, Object.assign({}, options, { headers }));
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = (data && (data.error || data.hint)) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let toastTimer = null;
function toast(message, isError = false) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.className = `toast${isError ? ' err' : ''}`;
  el.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), isError ? 9000 : 4500);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

function $(sel) {
  return document.querySelector(sel);
}

/* ------------------------------- 初始化 ------------------------------- */

async function init() {
  try {
    state.health = await api('/api/health');
    state.shops = state.health.shops || [];
    renderWarnings(state.health.warnings || []);
    renderShopSelect();
    renderKillSwitch(state.health.killSwitch);
    bindTabs();
    bindTopbar();
    bindOverviewActions();
    bindProducts();
    bindPlans();
    bindTools();
    bindJobs();
    bindSchedules();
    bindLogs();
    await refreshAll();
    setInterval(() => {
      refreshJobs();
      refreshKillSwitch();
    }, 5000);
  } catch (err) {
    toast(`初始化失败：${err.message}`, true);
  }
}

function renderWarnings(list) {
  const box = $('#warnings');
  box.innerHTML = list.map((w) => `<div class="warn-item">⚠ ${esc(w)}</div>`).join('');
}

function renderShopSelect() {
  const sel = $('#shopSelect');
  sel.innerHTML = state.shops
    .map(
      (s) =>
        `<option value="${esc(s.code)}" ${s.configured ? '' : 'disabled'}>${esc(s.name)}（${esc(
          s.clientIdMasked || '未配置',
        )}${s.writeEnabled ? ' · 可写' : ' · 只读'}）</option>`,
    )
    .join('');
  const firstConfigured = state.shops.find((s) => s.configured);
  state.shop = (firstConfigured || state.shops[0] || {}).code || '';
  if (state.shop) sel.value = state.shop;
  sel.onchange = () => {
    state.shop = sel.value;
    refreshAll();
  };
}

function renderKillSwitch(on) {
  const el = $('#killSwitch');
  el.textContent = on ? '已停止' : '运行中';
  el.className = `badge ${on ? 'badge-stop' : 'badge-ok'}`;
}

function bindTabs() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`#tab-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'jobs') refreshJobs();
      if (btn.dataset.tab === 'plans') refreshPlans();
      if (btn.dataset.tab === 'schedules') refreshSchedules();
      if (btn.dataset.tab === 'logs') refreshLogs();
    };
  });
}

function bindTopbar() {
  $('#btnStop').onclick = async () => {
    if (!confirm('确认触发紧急停止？所有排队任务将停止执行，定时任务也不会再触发。')) return;
    await api('/api/system/stop', { method: 'POST', body: '{}' });
    toast('已触发紧急停止');
    refreshKillSwitch();
  };
  $('#btnResume').onclick = async () => {
    await api('/api/system/resume', { method: 'POST', body: '{}' });
    toast('已解除紧急停止');
    refreshKillSwitch();
  };
}

async function refreshKillSwitch() {
  try {
    const h = await api('/api/health');
    renderKillSwitch(h.killSwitch);
  } catch {
    /* 忽略 */
  }
}

function bindOverviewActions() {
  document.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.act;
      try {
        if (act === 'probe') {
          btn.disabled = true;
          const r = await api(`/api/shops/${encodeURIComponent(state.shop)}/probe`, { method: 'POST', body: '{}' });
          toast(
            `探测完成：读接口成功 ${r.readOk}，失败 ${r.readFail}；商品总数 ${r.totalProducts}`,
            r.readFail > 0,
          );
          await refreshOverview();
        } else if (act === 'sync5') {
          await enqueueJob('sync', { maxProducts: 5, pageSize: 5 });
        } else if (act === 'syncAll') {
          await enqueueJob('sync', {});
        } else if (act === 'diagnose') {
          await enqueueJob('diagnose', {});
        } else if (act === 'ai') {
          await enqueueJob('ai', { limit: 5, kinds: ['title', 'description'] });
        } else if (act === 'report') {
          await api('/api/jobs', { method: 'POST', body: JSON.stringify({ type: 'monitor', shop: state.shop }) });
          toast('已提交运营报告任务');
        }
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
        refreshJobs();
      }
    };
  });
}

async function enqueueJob(type, params) {
  const r = await api('/api/jobs', {
    method: 'POST',
    body: JSON.stringify({ type, shop: state.shop, params }),
  });
  toast(r.deduped ? `同类任务已在队列中（${r.jobId}）` : `任务已入队：${r.jobId}`);
}

/* ------------------------------- 概览 ------------------------------- */

async function refreshAll() {
  await refreshOverview();
  await refreshProducts();
  await refreshPlans();
  await refreshJobs();
}

async function refreshOverview() {
  const data = await api('/api/shops');
  state.shops = data.shops;
  const cards = data.shops
    .map((s) => {
      const sync = s.syncState;
      const probeOk = s.probes.filter((p) => p.ok).length;
      return `<div class="shop-card">
        <div class="row"><strong>${esc(s.name)} (${esc(s.code)})</strong>
          <span class="pill ${s.configured ? '' : 'pill-high'}">${s.configured ? '凭据已配置' : '缺凭据'}</span></div>
        <div class="row muted"><span>Client-Id</span><span>${esc(s.clientIdMasked || '—')}</span></div>
        <div class="row muted"><span>网关</span><span>${esc(s.baseUrl)}</span></div>
        <div class="row muted"><span>本地商品数</span><span>${s.productCount}</span></div>
        <div class="row muted"><span>同步游标</span><span>${esc(
          sync ? `${sync.status} · 已处理 ${sync.processed}${sync.total ? ` / ${sync.total}` : ''}` : '未开始',
        )}</span></div>
        <div class="row muted"><span>最近探测</span><span>${s.probes.length ? `${probeOk}/${s.probes.length} 通过` : '未探测'}</span></div>
      </div>`;
    })
    .join('');
  $('#shopCards').innerHTML = cards;

  const cur = data.shops.find((s) => s.code === state.shop);
  const endpoints = await api('/api/endpoints');
  const probeMap = new Map((cur?.probes || []).map((p) => [p.endpoint, p]));
  const matrix = endpoints.endpoints
    .map((e) => {
      const p = probeMap.get(e.path);
      const status = p ? (p.ok ? '✔ 通过' : `✘ ${p.status || '失败'}`) : e.write ? '可写接口' : '未探测';
      const cls = p ? (p.ok ? 'ok' : 'fail') : '';
      return `<div>${esc(e.path)}<span class="pill ${e.confidence === 'contract' ? '' : 'pill-low'}">${
        e.confidence === 'contract' ? '契约已核对' : '仅路径'
      }</span></div><div class="${cls}">${esc(status)}</div><div></div>`;
    })
    .join('');
  $('#endpointMatrix').innerHTML = `<div class="head">接口</div><div class="head">状态</div><div></div>${matrix}`;

  // 概览指标
  const [all, zero, archived] = await Promise.all([
    api(`/api/products?shop=${encodeURIComponent(state.shop)}&limit=1`),
    api(`/api/products?shop=${encodeURIComponent(state.shop)}&limit=1&zeroStock=1`),
    api(`/api/products?shop=${encodeURIComponent(state.shop)}&limit=1&status=archived`),
  ]);
  const metrics = [
    ['商品总数', all.total],
    ['零库存', zero.total],
    ['已归档', archived.total],
    ['AI 供应商', (state.health?.ai?.provider || '') + (state.health?.ai?.model ? ` / ${state.health.ai.model}` : '')],
  ];
  $('#overview').innerHTML = metrics
    .map(([k, v]) => `<div class="metric"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`)
    .join('');
}

/* ------------------------------- 商品 ------------------------------- */

function bindProducts() {
  $('#btnSearch').onclick = refreshProducts;
  $('#pq').onkeydown = (e) => {
    if (e.key === 'Enter') refreshProducts();
  };
  $('#btnExport').onclick = exportCsv;
}

function currentProductQuery(limitOverride) {
  const p = new URLSearchParams();
  p.set('shop', state.shop);
  if ($('#pq').value.trim()) p.set('q', $('#pq').value.trim());
  if ($('#pstatus').value) p.set('status', $('#pstatus').value);
  if ($('#pzero').checked) p.set('zeroStock', '1');
  p.set('sort', $('#psort').value);
  p.set('limit', String(limitOverride || Number($('#plimit').value) || 20));
  return p;
}

async function refreshProducts() {
  const params = currentProductQuery();
  state.lastProductQuery = Object.fromEntries(params.entries());
  try {
    const data = await api(`/api/products?${params.toString()}`);
    state.products = data.items;
    const tbody = $('#productTable tbody');
    tbody.innerHTML = data.items.length
      ? data.items
          .map(
            (p) => `<tr data-id="${esc(p.productId)}">
              <td>${esc(p.productId)}</td>
              <td>${esc(p.offerId)}</td>
              <td class="wrap">${esc(p.name)}</td>
              <td>${esc(p.price || '—')} ${esc(p.currency || '')}</td>
              <td>${p.stockPresent === null ? '—' : esc(p.stockPresent)}</td>
              <td>${esc(p.status || '')}</td>
              <td>${esc(p.imageCount ?? 0)}</td>
              <td>${esc(fmtTime(p.lastSyncedAt))}</td>
            </tr>`,
          )
          .join('')
      : `<tr><td colspan="8" style="color:var(--muted)">暂无数据。请先在「连接与概览」执行一次同步。</td></tr>`;
    tbody.querySelectorAll('tr[data-id]').forEach((tr) => {
      tr.onclick = () => loadProductDetail(tr.dataset.id);
    });
    $('#productMeta').textContent = `共 ${data.total} 条，当前显示 ${data.items.length} 条（offset ${data.offset}）`;
  } catch (err) {
    toast(err.message, true);
  }
}

async function loadProductDetail(productId) {
  const box = $('#productDetail');
  box.hidden = false;
  box.innerHTML = '<p class="hint">加载中…</p>';
  try {
    const data = await api(`/api/products/${encodeURIComponent(productId)}?shop=${encodeURIComponent(state.shop)}`);
    const p = data.product;
    const issues = data.issues || [];
    const suggestions = data.suggestions || [];
    box.innerHTML = `<h2>商品详情 · ${esc(p.offer_id || p.product_id)}</h2>
      <div class="detail-grid">
        <div>
          <div class="kv">
            <span class="k">product_id</span><span>${esc(p.product_id)}</span>
            <span class="k">标题</span><span>${esc(p.name)}</span>
            <span class="k">价格</span><span>${esc(p.price || '—')} ${esc(p.currency || '')}</span>
            <span class="k">划线价</span><span>${esc(p.old_price || '—')}</span>
            <span class="k">库存/预留</span><span>${esc(p.stock_present ?? '—')} / ${esc(p.stock_reserved ?? '—')}</span>
            <span class="k">状态</span><span>${esc(p.status || '')}</span>
            <span class="k">类目/类型</span><span>${esc(p.description_category_id || '—')} / ${esc(p.type_id || '—')}</span>
            <span class="k">图片</span><span>${(p.images || []).length} 张</span>
            <span class="k">描述已同步</span><span>${p.detail_synced_at ? '是' : '否（AI 生成时会按需读取）'}</span>
          </div>
          <h3>描述</h3>
          <div class="pre">${esc((p.description || '(未同步)').slice(0, 2000))}</div>
        </div>
        <div>
          <h3>体检问题（${issues.length}）</h3>
          ${
            issues.length
              ? issues
                  .map(
                    (i) => `<div class="issue ${esc(i.severity)}">
                      <span class="pill pill-${esc(i.severity)}">${esc(i.severity)}</span> ${esc(i.code)}
                      <div>${esc(i.message)}</div>
                      ${i.evidence ? `<div class="hint">证据：${esc(i.evidence)}</div>` : ''}
                    </div>`,
                  )
                  .join('')
              : '<p class="hint">暂无问题</p>'
          }
          <h3>AI / 模板建议（${suggestions.length}）</h3>
          ${
            suggestions.length
              ? suggestions
                  .map((s) => {
                    const payload = s.payload || {};
                    const sug = payload.suggestion || {};
                    const risks = s.risks || [];
                    return `<div class="suggestion">
                      <div class="src">#${s.id} · ${esc(s.kind)} · 来源 ${esc(s.source)} · 供应商 ${esc(s.provider)} · ${esc(fmtTime(s.createdAt))}</div>
                      ${sug.title ? `<div class="pre">${esc(sug.title)}</div>` : ''}
                      ${sug.description ? `<div class="pre">${esc(String(sug.description).slice(0, 1200))}</div>` : ''}
                      ${sug.rationale ? `<div class="hint">${esc(sug.rationale)}</div>` : ''}
                      ${
                        risks.length
                          ? `<div class="hint">风险：${risks
                              .map((r) => `[${esc(r.severity)}] ${esc(r.message)}`)
                              .join('；')}</div>`
                          : ''
                      }
                    </div>`;
                  })
                  .join('')
              : '<p class="hint">还没有建议。点击「生成 AI 建议」。</p>'
          }
        </div>
      </div>`;
  } catch (err) {
    box.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

function exportCsv() {
  if (state.products.length === 0) {
    toast('没有可导出的数据', true);
    return;
  }
  const header = ['product_id', 'offer_id', 'name', 'price', 'currency', 'stock', 'status', 'image_count', 'last_synced_at'];
  const lines = [header.join(',')];
  for (const p of state.products) {
    lines.push(
      [p.productId, p.offerId, p.name, p.price, p.currency, p.stockPresent, p.status, p.imageCount, p.lastSyncedAt]
        .map((v) => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`)
        .join(','),
    );
  }
  const blob = new Blob([`\ufeff${lines.join('\n')}`], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `lotmi-products-${state.shop}-${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ------------------------------- 计划 ------------------------------- */

function bindPlans() {
  $('#btnCreatePlan').onclick = async () => {
    const kind = $('#planKind').value;
    const body = { shop: state.shop, kind, limit: Number($('#planLimit').value) || 5 };
    if (kind === 'price') {
      if ($('#planPrice').value) body.price = { price: $('#planPrice').value };
      else if ($('#planPercent').value) body.price = { percent: Number($('#planPercent').value) };
      else {
        toast('请填写新价格或百分比', true);
        return;
      }
    }
    if (kind === 'stock') {
      body.stock = { stock: Number($('#planStock').value), warehouseId: Number($('#planWarehouse').value) };
    }
    if (kind === 'content') {
      toast('标题/描述批量更新默认禁用，需要先验证整卡导入字段契约', true);
      return;
    }
    const qs = currentProductQuery(body.limit).toString();
    try {
      const r = await api(`/api/plans?${qs}`, { method: 'POST', body: JSON.stringify(body) });
      toast(
        `计划 #${r.planId} 已创建：${r.itemCount} 条待变更，跳过 ${r.skipped.length} 条${
          r.executable ? '' : `；不可执行：${r.blockReason}`
        }`,
        !r.executable,
      );
      await refreshPlans();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

async function refreshPlans() {
  try {
    const data = await api(`/api/plans?shop=${encodeURIComponent(state.shop)}`);
    const tbody = $('#planTable tbody');
    tbody.innerHTML = data.plans.length
      ? data.plans
          .map(
            (p) => `<tr data-plan="${p.id}">
              <td>#${p.id}</td>
              <td>${esc(p.shop_code)}</td>
              <td>${esc(p.kind)} / ${esc(p.op)}</td>
              <td>${esc(p.status)}</td>
              <td>${p.item_count}</td>
              <td>${p.executable ? '是' : `<span class="pill pill-high">否</span>`}</td>
              <td>${esc(fmtTime(p.created_at))}</td>
              <td><button class="btn btn-ghost" data-open="${p.id}">查看</button>
                  <button class="btn btn-ghost" data-recheck="${p.id}">复核</button></td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="8" style="color:var(--muted)">暂无计划</td></tr>';
    tbody.querySelectorAll('[data-open]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        openPlan(Number(btn.dataset.open));
      };
    });
    tbody.querySelectorAll('[data-recheck]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        btn.disabled = true;
        try {
          const r = await api(`/api/plans/${btn.dataset.recheck}/recheck`, { method: 'POST', body: '{}' });
          toast(`复核 #${btn.dataset.recheck}：检查 ${r.checked} 条，一致 ${r.verified}，不一致 ${r.mismatched}`);
          openPlan(Number(btn.dataset.recheck));
        } catch (err) {
          toast(err.message, true);
        } finally {
          btn.disabled = false;
        }
      };
    });
  } catch (err) {
    toast(err.message, true);
  }
}

async function openPlan(planId) {
  const box = $('#planDetail');
  box.hidden = false;
  box.innerHTML = '<p class="hint">加载中…</p>';
  try {
    const data = await api(`/api/plans/${planId}`);
    const plan = data.plan;
    const rows = data.items
      .map((item) => {
        const diff = Object.keys(item.after || {})
          .filter((k) => !['offer_id', 'product_id'].includes(k))
          .map((k) => {
            const before = item.before && item.before[k] !== undefined ? item.before[k] : '';
            return `<div><span class="diff-before">${esc(before)}</span> → <span class="diff-after">${esc(
              item.after[k],
            )}</span> <span class="hint">(${esc(k)})</span></div>`;
          })
          .join('');
        return `<tr>
          <td>${esc(item.offer_id || item.product_id)}</td>
          <td class="diff-table">${diff || '—'}</td>
          <td>${esc(item.status)}${item.verified === 1 ? ' ✔' : item.verified === 0 ? ' ✘' : ''}</td>
          <td>${esc(item.error || '')}</td>
        </tr>`;
      })
      .join('');

    box.innerHTML = `<h2>计划 #${plan.id} · ${esc(plan.kind)} · ${esc(plan.status)}</h2>
      <p class="hint">${esc(plan.note || '')}${plan.block_reason ? `｜不可执行原因：${esc(plan.block_reason)}` : ''}</p>
      <div class="actions">
        <button class="btn" id="btnApprove">审核通过</button>
        <button class="btn btn-ghost" id="btnReject">驳回</button>
        <button class="btn" id="btnDry">dry_run（校验请求体）</button>
        <button class="btn" id="btnTest">test（≤5 条真实提交）</button>
        <button class="btn btn-danger" id="btnLive">live（正式执行）</button>
      </div>
      <div class="table-wrap" style="margin-top:12px">
        <table><thead><tr><th>商品</th><th>变更</th><th>状态</th><th>错误</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      <div id="execResult"></div>`;

    $('#btnApprove').onclick = async () => {
      const r = await api(`/api/plans/${planId}/approve`, { method: 'POST', body: '{}' });
      toast(r.message, !r.ok);
      openPlan(planId);
      refreshPlans();
    };
    $('#btnReject').onclick = async () => {
      const r = await api(`/api/plans/${planId}/reject`, { method: 'POST', body: '{}' });
      toast(r.message, !r.ok);
      openPlan(planId);
      refreshPlans();
    };
    $('#btnDry').onclick = () => runPlan(planId, 'dry_run');
    $('#btnTest').onclick = () => {
      if (!confirm('test 模式会向平台真实提交最多 5 条变更，确认继续？')) return;
      runPlan(planId, 'test');
    };
    $('#btnLive').onclick = () => {
      const t = prompt(`正式执行会修改线上商品。请输入确认令牌：LIVE-${planId}`);
      if (t !== `LIVE-${planId}`) {
        toast('确认令牌不正确，已取消', true);
        return;
      }
      runPlan(planId, 'live', t);
    };
  } catch (err) {
    box.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

async function runPlan(planId, mode, confirmToken) {
  try {
    const r = await api(`/api/plans/${planId}/execute`, {
      method: 'POST',
      body: JSON.stringify({ mode, confirmToken }),
    });
    const box = $('#execResult');
    if (box) {
      box.innerHTML = `<h3>执行结果（${esc(r.mode)} · ${esc(r.status)}）</h3>
        <div class="pre">成功 ${r.success} · 失败 ${r.failed} · 模拟 ${r.simulated} · 回读不一致 ${r.verificationFailed}${
          r.message ? `\n${esc(r.message)}` : ''
        }</div>`;
    }
    toast(`执行结束：${r.status}`, r.status === 'refused' || r.status === 'failed');
    openPlan(planId);
    refreshPlans();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------- 工具 ------------------------------- */

/** 浏览器内等比压缩并转 JPEG，返回 base64（不含 data: 前缀） */
function compressImage(file, maxSide = 1600, quality = 0.9) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', quality).split(',')[1] || '');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解码失败，请换一张'));
    };
    img.src = url;
  });
}

function bindTools() {
  $('#btnAttrReport').onclick = async () => {
    const btn = $('#btnAttrReport');
    btn.disabled = true;
    $('#attrStatus').textContent = '正在扫描（会按需同步类目字典，商品多时较慢）…';
    try {
      const r = await api('/api/attrs-report', {
        method: 'POST',
        body: JSON.stringify({
          shop: state.shop,
          limit: Number($('#attrLimit').value || 50),
          search: $('#attrSearch').value.trim() || undefined,
        }),
      });
      if (!r.count) {
        $('#attrStatus').textContent = `扫描 ${r.scanned} 个商品，没有缺失的必填属性。`;
        toast('没有属性缺口');
        return;
      }
      const blob = new Blob([`\uFEFF${r.csv}`], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `attr-choices-${state.shop}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
      $('#attrStatus').innerHTML =
        `扫描 ${r.scanned} 个商品，发现 <b>${r.count}</b> 个缺失必填属性，已下载 CSV（同时保存到 ${esc(r.file)}）。` +
        `填写 chosen_value 后执行：<code>node src/main.ts plan --shop ${esc(state.shop)} --kind attributes --from-csv ${esc(r.file)}</code>`;
      toast(`已导出 ${r.count} 行`);
    } catch (err) {
      $('#attrStatus').textContent = `失败：${err.message}`;
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };

  $('#btnUpload').onclick = async () => {
    const input = $('#uploadFile');
    const file = input.files && input.files[0];
    if (!file) {
      toast('请先选择一张图片', true);
      return;
    }
    const btn = $('#btnUpload');
    btn.disabled = true;
    $('#uploadStatus').textContent = `处理中（原始 ${Math.round(file.size / 1024)} KB）…`;
    try {
      // 图床对单文件有 3–5MB 限制：先在浏览器内等比压缩到长边 1600px 的 JPEG
      const data = await compressImage(file, 1600, 0.9);
      $('#uploadStatus').textContent = `上传中（压缩后约 ${Math.round((data.length * 0.75) / 1024)} KB）…`;
      const r = await api('/api/upload', {
        method: 'POST',
        body: JSON.stringify({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', data }),
      });
      $('#uploadStatus').innerHTML =
        `上传成功（${Math.round((r.bytes || 0) / 1024)} KB）：<code id="uploadUrl">${esc(r.url)}</code> ` +
        `<button class="btn btn-ghost" id="btnCopyUrl">复制</button>`;
      $('#btnCopyUrl').onclick = () => {
        navigator.clipboard?.writeText(r.url);
        toast('已复制 URL');
      };
      toast('图片已上传');
    } catch (err) {
      $('#uploadStatus').textContent = `失败：${err.message}`;
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };
}

/* ------------------------------- 任务 ------------------------------- */

function bindJobs() {
  $('#btnRefreshJobs').onclick = refreshJobs;
}

async function refreshJobs() {
  try {
    const data = await api(`/api/jobs?limit=30&shop=${encodeURIComponent(state.shop)}`);
    const tbody = $('#jobTable tbody');
    tbody.innerHTML = data.jobs.length
      ? data.jobs
          .map((j) => {
            const created = new Date(j.created_at).getTime();
            const finished = j.finished_at ? new Date(j.finished_at).getTime() : Date.now();
            const dur = Number.isNaN(created) ? '' : `${Math.round((finished - created) / 1000)}s`;
            const progress = j.progress && j.progress.done !== undefined ? `${j.progress.done}/${j.progress.total}` : '';
            return `<tr>
              <td>${esc(j.id)}</td><td>${esc(j.type)}</td><td>${esc(j.shop_code || '')}</td>
              <td>${esc(j.status)}</td><td>${esc(progress)}</td>
              <td>${esc(fmtTime(j.created_at))}</td><td>${esc(dur)}</td>
              <td class="wrap">${esc(j.error || '')}</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="8" style="color:var(--muted)">暂无任务</td></tr>';
  } catch {
    /* 忽略轮询错误 */
  }
}

/* ------------------------------- 定时任务 ------------------------------- */

function bindSchedules() {
  $('#btnAddSchedule').onclick = async () => {
    const name = $('#schName').value.trim() || `${$('#schType').value}-${state.shop}`;
    try {
      await api('/api/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name,
          jobType: $('#schType').value,
          shop: state.shop,
          intervalMinutes: Number($('#schInterval').value) || 360,
          params: {},
          enabled: true,
        }),
      });
      toast('定时任务已添加');
      refreshSchedules();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

async function refreshSchedules() {
  try {
    const data = await api('/api/schedules');
    const tbody = $('#scheduleTable tbody');
    tbody.innerHTML = data.schedules.length
      ? data.schedules
          .map(
            (s) => `<tr>
              <td>#${s.id}</td><td>${esc(s.name)}</td><td>${esc(s.job_type)}</td><td>${esc(s.shop_code)}</td>
              <td>${s.interval_minutes}</td><td>${s.enabled ? '是' : '否'}</td>
              <td>${esc(fmtTime(s.next_run_at))}</td><td>${esc(s.last_job_id || '')}</td>
              <td><button class="btn btn-ghost" data-del="${s.id}">删除</button></td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="9" style="color:var(--muted)">暂无定时任务</td></tr>';
    tbody.querySelectorAll('[data-del]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/schedules/${btn.dataset.del}`, { method: 'DELETE' });
        toast('已删除');
        refreshSchedules();
      };
    });
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------- 日志 ------------------------------- */

function bindLogs() {
  $('#btnLoadLogs').onclick = refreshLogs;
}

async function refreshLogs() {
  try {
    const level = $('#logLevel').value;
    const params = new URLSearchParams({ limit: '200', shop: state.shop });
    if (level) params.set('level', level);
    const data = await api(`/api/logs?${params.toString()}`);
    $('#logBox').textContent = data.logs
      .map((l) => `${l.ts} ${l.level.toUpperCase()} ${l.scope} ${l.message}${l.data_json ? ` ${l.data_json}` : ''}`)
      .join('\n');
  } catch (err) {
    $('#logBox').textContent = err.message;
  }
}

init();
