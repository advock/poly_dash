const express = require('express');
const axios   = require('axios');

const WALLET       = process.env.WALLET || '';
const PORT         = parseInt(process.env.PORT || '4000');
const CACHE_TTL_MS = 5000;
const ACTIVITY_CACHE_TTL = 30000;

if (!WALLET) { console.error('Set WALLET=0x... env var'); process.exit(1); }

// ─── Cache ────────────────────────────────────────────────────────────────────
const cache = new Map();
function fromCache(k, ttl) {
  const e = cache.get(k);
  return e && Date.now() - e.ts < (ttl || CACHE_TTL_MS) ? e.data : null;
}
function toCache(k, d) { cache.set(k, { data: d, ts: Date.now() }); }

// ─── Polymarket API ───────────────────────────────────────────────────────────
async function fetchPositions() {
  const k = 'positions';
  if (fromCache(k)) return fromCache(k);
  let rows = [];
  try {
    const { data } = await axios.get('https://gamma-api.polymarket.com/positions', {
      params: { user: WALLET, sizeThreshold: 0.01 }, timeout: 10000,
    });
    rows = Array.isArray(data) ? data : (data.positions || []);
  } catch (e1) {
    try {
      const { data } = await axios.get('https://data-api.polymarket.com/positions', {
        params: { user: WALLET }, timeout: 10000,
      });
      rows = Array.isArray(data) ? data : (data.positions || []);
    } catch (e2) {
      throw new Error(`Positions API failed: ${e1.message} / ${e2.message}`);
    }
  }
  const open = rows.filter(p => parseFloat(p.size || p.currentSize || 0) > 0.001);
  toCache(k, open);
  return open;
}

async function fetchActivity() {
  const k = 'activity';
  if (fromCache(k, ACTIVITY_CACHE_TTL)) return fromCache(k, ACTIVITY_CACHE_TTL);
  try {
    const { data } = await axios.get(`https://data-api.polymarket.com/activity`, {
      params: { user: WALLET, limit: 50 }, timeout: 10000,
    });
    const items = Array.isArray(data) ? data : [];
    if (items.length > 0) console.log('[activity sample]', JSON.stringify(items[0], null, 2));
    toCache(k, items);
    return items;
  } catch { return []; }
}

async function fetchClobMarket(conditionId) {
  const k = `clob:${conditionId}`;
  if (fromCache(k)) return fromCache(k);
  try {
    const { data } = await axios.get(`https://clob.polymarket.com/markets/${conditionId}`, { timeout: 8000 });
    toCache(k, data);
    return data;
  } catch(e) { console.log("[clob-fail]", conditionId.slice(0,20), e.message); return null; }
}

async function fetchAllPrices(conditionIds) {
  const map = new Map();
  const ids = [...new Set(conditionIds)];
  const chunks = [];
  for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
  for (const chunk of chunks) {
    const results = await Promise.allSettled(chunk.map(id => fetchClobMarket(id)));
    results.forEach((r, i) => { if (r.status === 'fulfilled' && r.value) map.set(chunk[i], r.value); });
  }
  return map;
}

function getMidPrice(clobMarket, outcome) {
  if (!clobMarket) return null;
  const tokens = clobMarket.tokens || [];
  const token = tokens.find(t => (t.outcome || '').toUpperCase() === outcome.toUpperCase());
  if (token) {
    const bid = parseFloat(token.best_bid ?? token.price ?? 0);
    const ask = parseFloat(token.best_ask ?? token.price ?? 0);
    if (bid > 0 && ask > 0) return (bid + ask) / 2;
    if (bid > 0) return bid;
  }
  const bid = parseFloat(clobMarket.best_bid ?? 0);
  const ask = parseFloat(clobMarket.best_ask ?? 0);
  if (bid > 0 && ask > 0) {
    const mid = (bid + ask) / 2;
    return outcome.toUpperCase() === 'YES' ? mid : 1 - mid;
  }
  console.log("[no-price]", outcome, JSON.stringify(clobMarket).slice(0,200));
  return null;
}

// ─── Data API ─────────────────────────────────────────────────────────────────
async function buildDashboardData() {
  const [positions, activity] = await Promise.all([fetchPositions(), fetchActivity()]);
  const conditionIds = [...new Set(positions.map(p => p.conditionId || p.market || p.market_id || '').filter(Boolean))];
  const priceMap = await fetchAllPrices(conditionIds);

  let totalPnl = 0, totalExposure = 0, totalCost = 0;
  const rows = [];

  for (const p of positions) {
    const conditionId = p.conditionId || p.market || p.market_id || '';
    const outcome     = (p.outcome || p.side || 'YES').toUpperCase();
    const size        = parseFloat(p.size || p.currentSize || 0);
    const avgPrice    = parseFloat(p.avgPrice || p.average_price || p.avg_price || 0);
    const title       = p.title || p.question || p.slug || conditionId;
    const image       = p.image || p.icon || null;
    const endDate     = p.endDate || p.end_date_iso || null;
    const startDate   = p.startDate || p.created_at || null;

    if (size < 0.001) continue;

    const clob         = priceMap.get(conditionId);
    const currentPrice = getMidPrice(clob, outcome);
    const pnl          = currentPrice !== null ? (currentPrice - avgPrice) * size : null;
    const exposure     = currentPrice !== null ? size * currentPrice : size * avgPrice;
    const cost         = size * avgPrice;
    const pnlPct       = cost > 0 && pnl !== null ? (pnl / cost) * 100 : null;

    if (pnl !== null) { totalPnl += pnl; totalExposure += exposure; totalCost += cost; }

    rows.push({ conditionId, title, image, outcome, size, avgPrice, currentPrice, pnl, pnlPct, exposure, cost, endDate, startDate });
  }

  const totalValue = totalCost + totalPnl;
  const roiPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;

  // Format activity
  const activityRows = activity.slice(0, 30).map(a => ({
    title:    a.title || a.market_slug || '—',
    side:     a.side || '—',
    outcome:  a.outcome || a.outcomeName || a.outcome_name || (a.outcomeIndex === 0 ? 'YES' : a.outcomeIndex === 1 ? 'NO' : '—'),
    price:    parseFloat(a.price || 0),
    size:     parseFloat(a.usdcSize || a.size || 0),
    ts:       a.createdAt || a.timestamp || a.created_at || null,
    image:    a.image || null,
  }));

  return { rows, totalPnl, totalExposure, totalCost, totalValue, roiPct, activity: activityRows, updatedAt: new Date().toISOString() };
}

// ─── Express ──────────────────────────────────────────────────────────────────
const app = express();

app.get('/api/data', async (req, res) => {
  try { res.json(await buildDashboardData()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/', (_, res) => res.send(HTML));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Dashboard running → http://0.0.0.0:${PORT}`);
  console.log(`Wallet: ${WALLET}`);
});

// ─── HTML ─────────────────────────────────────────────────────────────────────
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Polymarket Dashboard</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;min-height:100vh}
header{background:#161b22;border-bottom:1px solid #30363d;padding:14px 24px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
header h1{font-size:17px;font-weight:600;color:#58a6ff;display:flex;align-items:center;gap:8px}
.dot{width:8px;height:8px;border-radius:50%;background:#3fb950;animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.updated{font-size:12px;color:#8b949e}

/* tabs */
.tabs{display:flex;gap:0;border-bottom:1px solid #30363d;padding:0 24px;background:#161b22}
.tab{padding:12px 20px;font-size:13px;font-weight:500;color:#8b949e;cursor:pointer;border-bottom:2px solid transparent;transition:all .15s}
.tab.active{color:#58a6ff;border-bottom-color:#58a6ff}
.tab:hover:not(.active){color:#e6edf3}
.tab-content{display:none}.tab-content.active{display:block}

/* summary cards */
.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;padding:20px 24px}
.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:16px}
.card-label{font-size:11px;text-transform:uppercase;letter-spacing:.8px;color:#8b949e;margin-bottom:6px}
.card-value{font-size:22px;font-weight:700}
.card-sub{font-size:12px;color:#8b949e;margin-top:4px}
.pos{color:#3fb950}.neg{color:#f85149}.neu{color:#e6edf3}

/* filters */
.filters{display:flex;gap:10px;padding:0 24px 14px;flex-wrap:wrap;align-items:center}
.filter-label{font-size:12px;color:#8b949e;margin-right:2px}
select{background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:6px 10px;border-radius:6px;font-size:12px;cursor:pointer;outline:none}
select:hover{border-color:#58a6ff88}

/* positions */
.positions{padding:0 24px 32px}
.section-title{font-size:13px;font-weight:600;color:#8b949e;text-transform:uppercase;letter-spacing:.8px;margin-bottom:12px}
.pos-grid{display:grid;gap:10px}
.pos-card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px 16px;display:grid;grid-template-columns:auto 1fr;gap:12px;align-items:start;transition:border-color .2s;cursor:default}
.pos-card:hover{border-color:#58a6ff44}
.pos-img{width:42px;height:42px;border-radius:8px;object-fit:cover;background:#21262d;flex-shrink:0}
.pos-img-placeholder{width:42px;height:42px;border-radius:8px;background:#21262d;display:flex;align-items:center;justify-content:center;font-size:18px;flex-shrink:0}
.pos-body{display:flex;flex-direction:column;gap:7px;min-width:0}
.pos-title{font-size:14px;font-weight:500;color:#e6edf3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pos-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.badge{font-size:11px;font-weight:600;padding:2px 8px;border-radius:20px}
.badge-yes{background:#1f4d2b;color:#3fb950}
.badge-no{background:#4d1f1f;color:#f85149}
.badge-end{background:#21262d;color:#8b949e}
.pos-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(90px,1fr));gap:7px}
.stat{background:#0d1117;border-radius:6px;padding:7px 10px}
.stat-label{font-size:10px;text-transform:uppercase;letter-spacing:.6px;color:#8b949e;margin-bottom:3px}
.stat-value{font-size:13px;font-weight:600}
.pnl-bar-wrap{height:3px;background:#21262d;border-radius:2px;overflow:hidden}
.pnl-bar{height:100%;border-radius:2px;transition:width .5s}

/* activity */
.activity{padding:0 24px 32px}
.act-list{display:flex;flex-direction:column;gap:8px}
.act-row{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px 14px;display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center}
.act-img{width:32px;height:32px;border-radius:6px;object-fit:cover;background:#21262d;flex-shrink:0}
.act-img-ph{width:32px;height:32px;border-radius:6px;background:#21262d;display:flex;align-items:center;justify-content:center;font-size:14px;flex-shrink:0}
.act-title{font-size:13px;font-weight:500;color:#e6edf3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.act-meta{font-size:11px;color:#8b949e;margin-top:2px}
.act-right{text-align:right;flex-shrink:0}
.act-amount{font-size:13px;font-weight:600}
.act-time{font-size:11px;color:#8b949e;margin-top:2px}

.loading{display:flex;align-items:center;justify-content:center;height:200px;color:#8b949e;gap:10px;font-size:14px}
.spinner{width:20px;height:20px;border:2px solid #30363d;border-top-color:#58a6ff;border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.error{background:#4d1f1f;border:1px solid #f85149;border-radius:8px;padding:16px;margin:20px 24px;color:#f85149;font-size:13px}
.empty{text-align:center;padding:60px 24px;color:#8b949e}
.empty-icon{font-size:36px;margin-bottom:10px}
.count-badge{background:#21262d;color:#8b949e;font-size:11px;padding:2px 7px;border-radius:10px;margin-left:6px}
</style>
</head>
<body>

<header>
  <h1><div class="dot"></div> Polymarket Dashboard</h1>
  <span class="updated" id="updated">—</span>
</header>

<div id="summary" class="summary">
  <div class="loading"><div class="spinner"></div> Loading...</div>
</div>

<div class="tabs">
  <div class="tab active" onclick="switchTab('positions')">Positions <span class="count-badge" id="pos-count">—</span></div>
  <div class="tab" onclick="switchTab('activity')">Activity <span class="count-badge" id="act-count">—</span></div>
</div>

<!-- POSITIONS TAB -->
<div id="tab-positions" class="tab-content active">
  <div class="filters">
    <span class="filter-label">Sort:</span>
    <select id="sort-select" onchange="renderPositions()">
      <option value="pnl-desc">Highest Profit</option>
      <option value="pnl-asc">Highest Loss</option>
      <option value="end-asc">End Date (soonest)</option>
      <option value="end-desc">End Date (latest)</option>
      <option value="cost-desc">Largest Position</option>
      <option value="cost-asc">Smallest Position</option>
    </select>
    <span class="filter-label" style="margin-left:8px">Outcome:</span>
    <select id="outcome-filter" onchange="renderPositions()">
      <option value="all">All</option>
      <option value="YES">YES only</option>
      <option value="NO">NO only</option>
    </select>
    <span class="filter-label" style="margin-left:8px">PnL:</span>
    <select id="pnl-filter" onchange="renderPositions()">
      <option value="all">All</option>
      <option value="profit">Profitable only</option>
      <option value="loss">Losing only</option>
    </select>
  </div>
  <div class="positions">
    <div class="section-title" id="pos-section-title">Open Positions</div>
    <div class="pos-grid" id="positions"><div class="loading"><div class="spinner"></div> Loading...</div></div>
  </div>
</div>

<!-- ACTIVITY TAB -->
<div id="tab-activity" class="tab-content">
  <div class="activity" style="padding-top:20px">
    <div class="section-title">Recent Activity</div>
    <div class="act-list" id="activity"><div class="loading"><div class="spinner"></div> Loading...</div></div>
  </div>
</div>

<script>
let allData = null;

const usd   = v => v === null ? '—' : (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
const pct   = v => v === null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
const cls   = v => v === null ? 'neu' : v >= 0 ? 'pos' : 'neg';
const f2    = v => v === null || v === undefined ? '—' : v.toFixed(2);
const f3    = v => v === null || v === undefined ? '—' : v.toFixed(3);
const money = v => v === null || v === undefined ? '—' : '$' + v.toFixed(2);

function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.querySelector(\`.tab[onclick="switchTab('\${name}')"]\`).classList.add('active');
  document.getElementById('tab-' + name).classList.add('active');
}

function summaryCard(label, value, sub, c) {
  return \`<div class="card"><div class="card-label">\${label}</div><div class="card-value \${c}">\${value}</div>\${sub ? \`<div class="card-sub">\${sub}</div>\` : ''}</div>\`;
}

function posCard(p) {
  const outCls = p.outcome === 'YES' ? 'badge-yes' : 'badge-no';
  const pnlCls = cls(p.pnl);
  const movePct = p.avgPrice > 0 && p.currentPrice !== null ? ((p.currentPrice - p.avgPrice) / p.avgPrice * 100) : null;
  const barPct = Math.min(Math.abs(movePct || 0), 50) / 50 * 100;
  const barColor = (movePct || 0) >= 0 ? '#3fb950' : '#f85149';
  const endStr = p.endDate ? new Date(p.endDate).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'}) : null;
  const imgEl = p.image
    ? \`<img class="pos-img" src="\${p.image}" onerror="this.style.display='none'">\`
    : \`<div class="pos-img-placeholder">🎲</div>\`;
  return \`<div class="pos-card">
    \${imgEl}
    <div class="pos-body">
      <div class="pos-title" title="\${p.title}">\${p.title}</div>
      <div class="pos-meta">
        <span class="badge \${outCls}">\${p.outcome}</span>
        \${endStr ? \`<span class="badge badge-end">Ends \${endStr}</span>\` : ''}
        \${movePct !== null ? \`<span class="\${pnlCls}" style="font-size:12px;font-weight:600">\${pct(movePct)}</span>\` : ''}
      </div>
      <div class="pos-stats">
        <div class="stat"><div class="stat-label">Shares</div><div class="stat-value neu">\${f2(p.size)}</div></div>
        <div class="stat"><div class="stat-label">Avg Price</div><div class="stat-value neu">\${f3(p.avgPrice)}</div></div>
        <div class="stat"><div class="stat-label">Current</div><div class="stat-value neu">\${f3(p.currentPrice)}</div></div>
        <div class="stat"><div class="stat-label">Cost</div><div class="stat-value neu">\${money(p.cost)}</div></div>
        <div class="stat"><div class="stat-label">Value</div><div class="stat-value neu">\${money(p.exposure)}</div></div>
        <div class="stat"><div class="stat-label">PnL</div><div class="stat-value \${pnlCls}">\${usd(p.pnl)}</div></div>
        \${p.pnlPct !== null ? \`<div class="stat"><div class="stat-label">Return</div><div class="stat-value \${pnlCls}">\${pct(p.pnlPct)}</div></div>\` : ''}
      </div>
      <div class="pnl-bar-wrap"><div class="pnl-bar" style="width:\${barPct}%;background:\${barColor}"></div></div>
    </div>
  </div>\`;
}

function timeAgo(ts) {
  if (!ts) return '—';
  const d = new Date(typeof ts === 'number' ? ts * 1000 : ts);
  const s = Math.floor((Date.now() - d) / 1000);
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s/60) + 'm ago';
  if (s < 86400) return Math.floor(s/3600) + 'h ago';
  return Math.floor(s/86400) + 'd ago';
}

function actRow(a) {
  const isBuy = (a.side || '').toUpperCase() === 'BUY';
  const outCls = a.outcome === 'YES' ? 'badge-yes' : 'badge-no';
  const amtCls = isBuy ? 'neu' : 'pos';
  const verb   = isBuy ? 'Bought' : 'Sold';
  const imgEl  = a.image
    ? \`<img class="act-img" src="\${a.image}" onerror="this.style.display='none'">\`
    : \`<div class="act-img-ph">🎲</div>\`;
  return \`<div class="act-row">
    \${imgEl}
    <div>
      <div class="act-title" title="\${a.title}">\${a.title}</div>
      <div class="act-meta">\${verb} · <span class="badge \${outCls}" style="font-size:10px;padding:1px 6px">\${a.outcome}</span> · \${f3(a.price)} avg</div>
    </div>
    <div class="act-right">
      <div class="act-amount \${amtCls}">\$\${Math.abs(a.size).toFixed(2)}</div>
      <div class="act-time">\${timeAgo(a.ts)}</div>
    </div>
  </div>\`;
}

function renderPositions() {
  if (!allData) return;
  let rows = [...allData.rows];

  // Filters
  const outcome = document.getElementById('outcome-filter').value;
  const pnlF    = document.getElementById('pnl-filter').value;
  if (outcome !== 'all') rows = rows.filter(r => r.outcome === outcome);
  if (pnlF === 'profit') rows = rows.filter(r => r.pnl !== null && r.pnl >= 0);
  if (pnlF === 'loss')   rows = rows.filter(r => r.pnl !== null && r.pnl < 0);

  // Sort
  const sort = document.getElementById('sort-select').value;
  rows.sort((a, b) => {
    if (sort === 'pnl-desc') return (b.pnl ?? -Infinity) - (a.pnl ?? -Infinity);
    if (sort === 'pnl-asc')  return (a.pnl ?? Infinity)  - (b.pnl ?? Infinity);
    if (sort === 'cost-desc') return (b.cost || 0) - (a.cost || 0);
    if (sort === 'cost-asc')  return (a.cost || 0) - (b.cost || 0);
    if (sort === 'end-asc') {
      const da = a.endDate ? new Date(a.endDate) : new Date('9999');
      const db = b.endDate ? new Date(b.endDate) : new Date('9999');
      return da - db;
    }
    if (sort === 'end-desc') {
      const da = a.endDate ? new Date(a.endDate) : new Date(0);
      const db = b.endDate ? new Date(b.endDate) : new Date(0);
      return db - da;
    }
    return 0;
  });

  document.getElementById('pos-section-title').textContent = \`Open Positions (\${rows.length})\`;
  document.getElementById('positions').innerHTML = rows.length
    ? rows.map(posCard).join('')
    : \`<div class="empty"><div class="empty-icon">📭</div><div>No positions match filters</div></div>\`;
}

async function refresh() {
  try {
    const res  = await fetch('/api/data');
    const data = await res.json();
    if (data.error) {
      document.getElementById('summary').innerHTML = \`<div class="error">⚠️ \${data.error}</div>\`;
      return;
    }
    allData = data;
    document.getElementById('updated').textContent = 'Updated ' + new Date(data.updatedAt).toLocaleTimeString();
    document.getElementById('pos-count').textContent = data.rows.length;
    document.getElementById('act-count').textContent = data.activity.length;

    document.getElementById('summary').innerHTML = [
      summaryCard('Total Value',  '$' + data.totalValue.toFixed(2),    'Current mark value',      'neu'),
      summaryCard('Total Cost',   '$' + data.totalCost.toFixed(2),     'Amount invested',         'neu'),
      summaryCard('Total PnL',    usd(data.totalPnl),                  pct(data.roiPct) + ' ROI', cls(data.totalPnl)),
      summaryCard('Exposure',     '$' + data.totalExposure.toFixed(2), 'Open value',              'neu'),
      summaryCard('Positions',    data.rows.length,                     'Open markets',            'neu'),
    ].join('');

    renderPositions();

    document.getElementById('activity').innerHTML = data.activity.length
      ? data.activity.map(actRow).join('')
      : \`<div class="empty"><div class="empty-icon">📭</div><div>No recent activity</div></div>\`;

  } catch (e) {
    document.getElementById('summary').innerHTML = \`<div class="error">⚠️ \${e.message}</div>\`;
  }
}

refresh();
setInterval(refresh, 10000);
</script>
</body>
</html>`;
