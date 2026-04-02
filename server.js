const express = require('express');
const axios   = require('axios');

const WALLET       = process.env.WALLET || '';
const PORT         = parseInt(process.env.PORT || '3000');
const CACHE_TTL_MS = 5000;

if (!WALLET) { console.error('Set WALLET=0x... env var'); process.exit(1); }

// ─── Cache ────────────────────────────────────────────────────────────────────
const cache = new Map();
function fromCache(k) {
  const e = cache.get(k);
  return e && Date.now() - e.ts < CACHE_TTL_MS ? e.data : null;
}
function toCache(k, d) { cache.set(k, { data: d, ts: Date.now() }); }

// ─── Polymarket API ───────────────────────────────────────────────────────────
async function fetchPositions() {
  const k = 'positions';
  if (fromCache(k)) return fromCache(k);

  // Try gamma API first, fall back to data API
  let rows = [];
  try {
    const { data } = await axios.get(`https://gamma-api.polymarket.com/positions`, {
      params: { user: WALLET, sizeThreshold: 0.01 },
      timeout: 10000,
    });
    rows = Array.isArray(data) ? data : (data.positions || []);
  } catch (e1) {
    try {
      const { data } = await axios.get(`https://data-api.polymarket.com/positions`, {
        params: { user: WALLET },
        timeout: 10000,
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

async function fetchClobMarket(conditionId) {
  const k = `clob:${conditionId}`;
  if (fromCache(k)) return fromCache(k);
  try {
    const { data } = await axios.get(`https://clob.polymarket.com/markets/${conditionId}`, { timeout: 8000 });
    toCache(k, data);
    return data;
  } catch { return null; }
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
  return null;
}

// ─── Data API ─────────────────────────────────────────────────────────────────
async function buildDashboardData() {
  const positions = await fetchPositions();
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

    if (size < 0.001) continue;

    const clob         = priceMap.get(conditionId);
    const currentPrice = getMidPrice(clob, outcome);
    const pnl          = currentPrice !== null ? (currentPrice - avgPrice) * size : null;
    const exposure     = currentPrice !== null ? size * currentPrice : size * avgPrice;
    const cost         = size * avgPrice;

    if (pnl !== null) { totalPnl += pnl; totalExposure += exposure; totalCost += cost; }

    rows.push({ conditionId, title, image, outcome, size, avgPrice, currentPrice, pnl, exposure, cost, endDate });
  }

  rows.sort((a, b) => (b.cost || 0) - (a.cost || 0));

  const totalValue = totalCost + totalPnl;
  const roiPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;

  return { rows, totalPnl, totalExposure, totalCost, totalValue, roiPct, updatedAt: new Date().toISOString() };
}

// ─── Express ──────────────────────────────────────────────────────────────────
const app = express();

app.get('/api/data', async (req, res) => {
  try {
    const data = await buildDashboardData();
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/', (req, res) => res.send(HTML));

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
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; min-height: 100vh; }

  header { background: #161b22; border-bottom: 1px solid #30363d; padding: 16px 24px; display: flex; align-items: center; justify-content: space-between; }
  header h1 { font-size: 18px; font-weight: 600; color: #58a6ff; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #3fb950; animation: pulse 2s infinite; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.4} }
  .updated { font-size: 12px; color: #8b949e; }

  .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; padding: 20px 24px; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 16px; }
  .card-label { font-size: 11px; text-transform: uppercase; letter-spacing: .8px; color: #8b949e; margin-bottom: 6px; }
  .card-value { font-size: 24px; font-weight: 700; }
  .card-sub { font-size: 12px; color: #8b949e; margin-top: 4px; }
  .pos { color: #3fb950; } .neg { color: #f85149; } .neu { color: #e6edf3; }

  .positions { padding: 0 24px 32px; }
  .section-title { font-size: 14px; font-weight: 600; color: #8b949e; text-transform: uppercase; letter-spacing: .8px; margin-bottom: 12px; }

  .pos-grid { display: grid; gap: 10px; }
  .pos-card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 16px; display: grid; grid-template-columns: auto 1fr; gap: 12px; align-items: start; transition: border-color .2s; }
  .pos-card:hover { border-color: #58a6ff44; }

  .pos-img { width: 44px; height: 44px; border-radius: 8px; object-fit: cover; background: #21262d; flex-shrink: 0; }
  .pos-img-placeholder { width: 44px; height: 44px; border-radius: 8px; background: #21262d; display: flex; align-items: center; justify-content: center; font-size: 18px; flex-shrink:0; }

  .pos-body { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .pos-title { font-size: 14px; font-weight: 500; color: #e6edf3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pos-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

  .badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 20px; }
  .badge-yes { background: #1f4d2b; color: #3fb950; }
  .badge-no  { background: #4d1f1f; color: #f85149; }
  .badge-end { background: #21262d; color: #8b949e; }

  .pos-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(100px, 1fr)); gap: 8px; }
  .stat { background: #0d1117; border-radius: 6px; padding: 8px 10px; }
  .stat-label { font-size: 10px; text-transform: uppercase; letter-spacing: .6px; color: #8b949e; margin-bottom: 3px; }
  .stat-value { font-size: 14px; font-weight: 600; }

  .pnl-bar-wrap { height: 4px; background: #21262d; border-radius: 2px; margin-top: 6px; overflow: hidden; }
  .pnl-bar { height: 100%; border-radius: 2px; transition: width .5s; }

  .loading { display: flex; align-items: center; justify-content: center; height: 200px; color: #8b949e; gap: 10px; font-size: 14px; }
  .spinner { width: 20px; height: 20px; border: 2px solid #30363d; border-top-color: #58a6ff; border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .error { background: #4d1f1f; border: 1px solid #f85149; border-radius: 8px; padding: 16px; margin: 20px 24px; color: #f85149; font-size: 13px; }

  .empty { text-align: center; padding: 60px 24px; color: #8b949e; }
  .empty-icon { font-size: 40px; margin-bottom: 12px; }
</style>
</head>
<body>

<header>
  <h1><div class="dot"></div> Polymarket Dashboard</h1>
  <span class="updated" id="updated">—</span>
</header>

<div id="summary" class="summary">
  <div class="loading"><div class="spinner"></div> Loading positions...</div>
</div>

<div class="positions">
  <div class="section-title">Open Positions</div>
  <div class="pos-grid" id="positions"></div>
</div>

<script>
const fmt  = (v, decimals=2) => v === null || v === undefined ? '—' : (v >= 0 ? '+' : '') + v.toFixed(decimals);
const usd  = v => v === null ? '—' : (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
const pct  = v => v === null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
const cls  = v => v === null ? 'neu' : v >= 0 ? 'pos' : 'neg';
const f2   = v => v === null ? '—' : v.toFixed(2);
const f3   = v => v === null ? '—' : v.toFixed(3);

function summaryCard(label, value, sub, cls) {
  return \`<div class="card">
    <div class="card-label">\${label}</div>
    <div class="card-value \${cls}">\${value}</div>
    \${sub ? \`<div class="card-sub">\${sub}</div>\` : ''}
  </div>\`;
}

function posCard(p) {
  const outCls = p.outcome === 'YES' ? 'badge-yes' : 'badge-no';
  const pnlCls = cls(p.pnl);
  const cp = p.currentPrice !== null ? p.currentPrice : p.avgPrice;
  const movePct = p.avgPrice > 0 && p.currentPrice !== null
    ? ((p.currentPrice - p.avgPrice) / p.avgPrice * 100)
    : null;
  const barPct = Math.min(Math.abs(movePct || 0), 30) / 30 * 100;
  const barColor = (movePct || 0) >= 0 ? '#3fb950' : '#f85149';

  const endStr = p.endDate ? new Date(p.endDate).toLocaleDateString('en-US', {month:'short', day:'numeric'}) : null;

  const imgEl = p.image
    ? \`<img class="pos-img" src="\${p.image}" onerror="this.style.display='none'" />\`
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
        <div class="stat"><div class="stat-label">Cost</div><div class="stat-value neu">$\${f2(p.cost)}</div></div>
        <div class="stat"><div class="stat-label">Value</div><div class="stat-value neu">$\${f2(p.exposure)}</div></div>
        <div class="stat"><div class="stat-label">PnL</div><div class="stat-value \${pnlCls}">\${usd(p.pnl)}</div></div>
      </div>
      <div class="pnl-bar-wrap"><div class="pnl-bar" style="width:\${barPct}%;background:\${barColor}"></div></div>
    </div>
  </div>\`;
}

async function refresh() {
  try {
    const res  = await fetch('/api/data');
    const data = await res.json();

    if (data.error) {
      document.getElementById('summary').innerHTML = \`<div class="error">⚠️ \${data.error}</div>\`;
      return;
    }

    document.getElementById('updated').textContent = 'Updated ' + new Date(data.updatedAt).toLocaleTimeString();

    document.getElementById('summary').innerHTML = [
      summaryCard('Total Value',    '$' + data.totalValue.toFixed(2),       'Current mark value',        'neu'),
      summaryCard('Total Cost',     '$' + data.totalCost.toFixed(2),        'Amount invested',           'neu'),
      summaryCard('Total PnL',      usd(data.totalPnl),                     pct(data.roiPct) + ' ROI',   cls(data.totalPnl)),
      summaryCard('Exposure',       '$' + data.totalExposure.toFixed(2),    'Open positions value',      'neu'),
      summaryCard('Positions',      data.rows.length,                        'Open markets',              'neu'),
    ].join('');

    if (data.rows.length === 0) {
      document.getElementById('positions').innerHTML = \`<div class="empty"><div class="empty-icon">📭</div><div>No open positions found</div></div>\`;
      return;
    }

    document.getElementById('positions').innerHTML = data.rows.map(posCard).join('');
  } catch (e) {
    document.getElementById('summary').innerHTML = \`<div class="error">⚠️ Failed to load: \${e.message}</div>\`;
  }
}

refresh();
setInterval(refresh, 10000);
</script>
</body>
</html>`;