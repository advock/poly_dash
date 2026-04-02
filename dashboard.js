#!/usr/bin/env node
/**
 * Polymarket Position Dashboard
 * Fetches positions, live prices, and computes PnL / exposure / EV.
 * Usage: WALLET=0x... node dashboard.js [--watch] [--ws]
 */

const axios = require('axios');
const WebSocket = require('ws');
const chalk = require('chalk');

// ─── Config ──────────────────────────────────────────────────────────────────
const WALLET       = process.env.WALLET || '';
const REFRESH_SECS = parseInt(process.env.REFRESH_SECS || '10');
const CACHE_TTL_MS = 5000;
const WATCH_MODE   = process.argv.includes('--watch');
const WS_MODE      = process.argv.includes('--ws');

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB  = 'https://clob.polymarket.com';

if (!WALLET) {
  console.error('Error: set WALLET=0x... env var');
  process.exit(1);
}

// ─── Cache ───────────────────────────────────────────────────────────────────
const cache = new Map(); // key → { data, ts }

function fromCache(key) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.ts < CACHE_TTL_MS) return entry.data;
  return null;
}

function toCache(key, data) {
  cache.set(key, { data, ts: Date.now() });
}

// ─── API helpers ─────────────────────────────────────────────────────────────
async function fetchPositions(wallet) {
  const key = `positions:${wallet}`;
  const cached = fromCache(key);
  if (cached) return cached;

  const { data } = await axios.get(`${GAMMA}/positions`, {
    params: { user: wallet },
    timeout: 10000,
  });

  // Filter only open positions
  const positions = (Array.isArray(data) ? data : data.positions || [])
    .filter(p => parseFloat(p.size || p.currentSize || 0) > 0);

  toCache(key, positions);
  return positions;
}

async function fetchClobMarket(marketId) {
  const key = `clob:${marketId}`;
  const cached = fromCache(key);
  if (cached) return cached;

  try {
    const { data } = await axios.get(`${CLOB}/markets/${marketId}`, { timeout: 8000 });
    toCache(key, data);
    return data;
  } catch {
    return null;
  }
}

// Fetch CLOB prices for many market_ids in parallel, max 10 concurrent
async function fetchAllPrices(marketIds) {
  const results = new Map();
  const unique = [...new Set(marketIds)];

  const chunks = [];
  for (let i = 0; i < unique.length; i += 10) chunks.push(unique.slice(i, i + 10));

  for (const chunk of chunks) {
    const fetched = await Promise.allSettled(chunk.map(id => fetchClobMarket(id)));
    fetched.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value) results.set(chunk[i], r.value);
    });
  }
  return results;
}

// ─── Price extraction ─────────────────────────────────────────────────────────
function extractMidPrice(clobMarket, outcome) {
  if (!clobMarket) return null;

  // CLOB market has tokens array with bid/ask per token
  const tokens = clobMarket.tokens || [];
  const token = tokens.find(t =>
    (t.outcome || '').toUpperCase() === outcome.toUpperCase()
  );

  if (token) {
    const bid = parseFloat(token.price || 0);
    // Some endpoints return best_bid/best_ask directly on token
    const bestBid = parseFloat(token.best_bid ?? bid);
    const bestAsk = parseFloat(token.best_ask ?? bid);
    if (bestBid > 0 && bestAsk > 0) return (bestBid + bestAsk) / 2;
    if (bid > 0) return bid;
  }

  // Fallback: market-level bid/ask
  const bid = parseFloat(clobMarket.best_bid ?? clobMarket.midpoint ?? 0);
  const ask = parseFloat(clobMarket.best_ask ?? clobMarket.midpoint ?? 0);
  if (bid > 0 && ask > 0) {
    const mid = (bid + ask) / 2;
    return outcome.toUpperCase() === 'YES' ? mid : 1 - mid;
  }

  return null;
}

// ─── Compute metrics ─────────────────────────────────────────────────────────
function computeMetrics(positions, priceMap) {
  const results = [];

  for (const pos of positions) {
    const marketId  = pos.market || pos.conditionId || pos.market_id || '';
    const outcome   = (pos.outcome || pos.side || 'YES').toUpperCase();
    const size      = parseFloat(pos.size || pos.currentSize || 0);
    const avgPrice  = parseFloat(pos.avgPrice || pos.average_price || pos.avg_price || 0);
    const title     = pos.title || pos.question || pos.market_slug || marketId;

    if (size <= 0) continue;

    const clobData     = priceMap.get(marketId);
    const currentPrice = extractMidPrice(clobData, outcome);

    if (currentPrice === null) {
      results.push({ marketId, title, outcome, size, avgPrice, currentPrice: null, pnl: null, exposure: null, ev: null });
      continue;
    }

    const pnl      = (currentPrice - avgPrice) * size;
    const exposure = size * currentPrice;
    const ev       = pnl; // same as pnl for held positions

    results.push({ marketId, title, outcome, size, avgPrice, currentPrice, pnl, exposure, ev });
  }

  return results;
}

// ─── Display ─────────────────────────────────────────────────────────────────
function pnlColor(v) {
  if (v === null || v === undefined) return chalk.gray('N/A');
  return v >= 0 ? chalk.green(`+$${v.toFixed(2)}`) : chalk.red(`-$${Math.abs(v).toFixed(2)}`);
}

function pct(current, avg) {
  if (!current || !avg || avg === 0) return '';
  const p = ((current - avg) / avg) * 100;
  return p >= 0 ? chalk.green(`(+${p.toFixed(1)}%)`) : chalk.red(`(${p.toFixed(1)}%)`);
}

function printDashboard(metrics) {
  // Clear screen in watch mode
  if (WATCH_MODE) process.stdout.write('\x1Bc');

  console.log(chalk.bold.cyan('\n╔══════════════════════════════════════════════════════╗'));
  console.log(chalk.bold.cyan('║         POLYMARKET POSITION DASHBOARD                ║'));
  console.log(chalk.bold.cyan('╚══════════════════════════════════════════════════════╝'));
  console.log(chalk.gray(`  Wallet : ${WALLET}`));
  console.log(chalk.gray(`  Time   : ${new Date().toLocaleTimeString()}\n`));

  if (metrics.length === 0) {
    console.log(chalk.yellow('  No open positions found.\n'));
    return;
  }

  // Group by marketId
  const byMarket = new Map();
  for (const m of metrics) {
    if (!byMarket.has(m.marketId)) byMarket.set(m.marketId, []);
    byMarket.get(m.marketId).push(m);
  }

  let totalPnl = 0, totalExposure = 0, totalEv = 0;
  let pnlValues = [];

  for (const [, positions] of byMarket) {
    const first = positions[0];
    const shortTitle = (first.title || first.marketId).slice(0, 60);
    console.log(chalk.bold.white(`  Market: ${shortTitle}`));
    console.log(chalk.gray(`  ID    : ${first.marketId}`));

    for (const p of positions) {
      const cpStr = p.currentPrice !== null ? p.currentPrice.toFixed(3) : 'N/A';
      console.log(
        `    ${chalk.bold(p.outcome.padEnd(4))} ` +
        `size=${chalk.yellow(p.size.toFixed(2).padStart(8))}  ` +
        `entry=${chalk.blue(p.avgPrice.toFixed(3))}  ` +
        `current=${chalk.magenta(cpStr)}  ${pct(p.currentPrice, p.avgPrice)}  ` +
        `PnL=${pnlColor(p.pnl)}  ` +
        `exposure=${p.exposure !== null ? chalk.cyan('$' + p.exposure.toFixed(2)) : chalk.gray('N/A')}`
      );

      if (p.pnl !== null) { totalPnl += p.pnl; pnlValues.push(p.pnl); }
      if (p.exposure !== null) totalExposure += p.exposure;
      if (p.ev !== null) totalEv += p.ev;
    }
    console.log();
  }

  // Sharpe (simple: mean/std of per-position pnl)
  let sharpe = null;
  if (pnlValues.length > 1) {
    const mean = totalPnl / pnlValues.length;
    const variance = pnlValues.reduce((s, v) => s + (v - mean) ** 2, 0) / pnlValues.length;
    const std = Math.sqrt(variance);
    sharpe = std > 0 ? mean / std : null;
  }

  console.log(chalk.bold.cyan('  ─────────────────────────────────────────'));
  console.log(chalk.bold('  SUMMARY'));
  console.log(`    Total PnL      : ${pnlColor(totalPnl)}`);
  console.log(`    Total Exposure : ${chalk.cyan('$' + totalExposure.toFixed(2))}`);
  console.log(`    Total EV       : ${pnlColor(totalEv)}`);
  if (sharpe !== null) {
    const sc = sharpe >= 0 ? chalk.green(sharpe.toFixed(3)) : chalk.red(sharpe.toFixed(3));
    console.log(`    Sharpe (cross-position) : ${sc}`);
  }
  console.log(chalk.bold.cyan('  ─────────────────────────────────────────\n'));
}

// ─── WebSocket real-time updates ─────────────────────────────────────────────
const wsBooks = new Map(); // conditionId → { best_bid, best_ask }

function subscribeWs(conditionIds, onUpdate) {
  const ws = new WebSocket('wss://ws-subscriptions-clob.polymarket.com/ws/market');

  ws.on('open', () => {
    for (const id of conditionIds) {
      ws.send(JSON.stringify({ type: 'subscribe', channel: 'market', markets: [id] }));
    }
    console.log(chalk.gray(`[ws] Subscribed to ${conditionIds.length} market(s)`));
  });

  ws.on('message', (raw) => {
    try {
      const events = JSON.parse(raw.toString());
      for (const ev of (Array.isArray(events) ? events : [events])) {
        if (ev.event_type === 'book' || ev.type === 'book') {
          const id = ev.asset_id || ev.market;
          if (id) {
            const bids = ev.bids || [];
            const asks = ev.asks || [];
            const bestBid = bids.length ? parseFloat(bids[0].price) : 0;
            const bestAsk = asks.length ? parseFloat(asks[0].price) : 0;
            wsBooks.set(id, { best_bid: bestBid, best_ask: bestAsk });
            onUpdate(id);
          }
        }
      }
    } catch {}
  });

  ws.on('error', (e) => console.error(chalk.red('[ws] error:'), e.message));
  ws.on('close', () => {
    console.log(chalk.yellow('[ws] closed, reconnecting in 5s...'));
    setTimeout(() => subscribeWs(conditionIds, onUpdate), 5000);
  });
}

// ─── Main loop ────────────────────────────────────────────────────────────────
async function run() {
  console.log(chalk.bold.cyan('Fetching positions...'));

  let positions;
  try {
    positions = await fetchPositions(WALLET);
  } catch (e) {
    console.error(chalk.red('Failed to fetch positions:'), e.message);
    process.exit(1);
  }

  if (positions.length === 0) {
    console.log(chalk.yellow('No open positions found.'));
    return;
  }

  const marketIds = [...new Set(positions.map(p => p.market || p.conditionId || p.market_id || '').filter(Boolean))];
  console.log(chalk.gray(`Found ${positions.length} position(s) across ${marketIds.length} market(s)\n`));

  // Initial fetch
  const priceMap = await fetchAllPrices(marketIds);
  const metrics  = computeMetrics(positions, priceMap);
  printDashboard(metrics);

  if (!WATCH_MODE && !WS_MODE) return;

  if (WS_MODE) {
    // Real-time via WebSocket — redraw on each price update
    let debounce = null;
    subscribeWs(marketIds, () => {
      // Inject WS prices into priceMap cache
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        // Re-fetch positions every 30s, prices come from WS
        const fresh = computeMetrics(positions, priceMap);
        printDashboard(fresh);
      }, 200);
    });

    // Refresh positions every 30s
    setInterval(async () => {
      try {
        positions = await fetchPositions(WALLET);
      } catch {}
    }, 30000);
    return; // don't exit — WS keeps process alive
  }

  // Poll mode (--watch)
  setInterval(async () => {
    try {
      positions = await fetchPositions(WALLET);
      const fresh = await fetchAllPrices(marketIds);
      const m = computeMetrics(positions, fresh);
      printDashboard(m);
    } catch (e) {
      console.error(chalk.red('Refresh error:'), e.message);
    }
  }, REFRESH_SECS * 1000);
}

run().catch(e => { console.error(e); process.exit(1); });