// Two Dollars, One Replay -- a small, patient momentum bot for pump.fun replay.
//
// Idea in one paragraph: most bonding-curve coins die quietly, and the round-trip
// fee (about 125 bps each way) eats any timid scalp. So this bot only buys a coin
// that is already proving demand: real SOL reserve in a sane band, several
// distinct recent buyers, buy volume clearly beating sell volume over the last
// couple of minutes, and a price that has climbed a few percent without going
// vertical. Positions are small (roughly 0.05-0.18 SOL of the 10 SOL paper
// stack), exits are mechanical (trailing take-profit, hard stop, time stop),
// and until twenty distinct coins have been round-tripped it prefers fresh
// mints over repeats so the guardrail is met with ordinary trades, not forced
// ones. Everything is deterministic: no clock, no randomness, ties broken by
// mint string. Standard library only; the wire protocol is implemented here.

const LAMPORTS = 1_000_000_000;
const FEE_KEEP = 0.9875; // what survives ~95+30 bps of curve fees on a sell

interface CurveInfo {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  virtualQuote: number; // lamports, as a float (magnitudes are safe)
  virtualToken: number;
  realQuote: number; // lamports
  complete: boolean;
  trades: number;
  // Recent flow, pruned to a rolling window. Parallel arrays keep it simple.
  flowSlot: number[];
  flowBuy: number[]; // lamports bought in that trade (0 for a sell)
  flowSell: number[]; // lamports sold in that trade (0 for a buy)
  flowUser: string[];
  // Sparse price samples for momentum lookback: [slot, price] pairs.
  samples: Array<[number, number]>;
  lastSampleSlot: number;
  peakPrice: number;
  peakSlot: number;
}

interface Holding {
  tokens: bigint;
  costLamports: number;
  entrySlot: number;
  peakPnl: number; // best estimated pnl ratio seen since entry
  sellPending: boolean;
}

interface OrderOut {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const curves = new Map<string, CurveInfo>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Set<string>(); // mints with a buy order in flight
const pendingSellIds = new Map<string, string>(); // client_id -> mint
const pendingBuyIds = new Map<string, string>(); // client_id -> mint
const pendingBuyAmounts = new Map<string, number>(); // client_id -> lamports committed
const boughtMints = new Set<string>(); // buys that filled at >= 0.01 SOL
const roundTripped = new Set<string>(); // bought and later sold (filled)
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();

let cashLamports = 10 * LAMPORTS;
let firstSlot = -1;
let currentSlot = -1;
let batchCount = 0;
let orderSeq = 0;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let txFeeLamports = 105_000;

function priceOf(c: CurveInfo): number {
  if (c.virtualToken <= 0 || c.virtualQuote <= 0) return 0;
  return c.virtualQuote / c.virtualToken;
}

function newCurve(mint: string, slot: number, created: number | null): CurveInfo {
  const c: CurveInfo = {
    mint,
    createdSlot: created,
    firstSeenSlot: slot,
    lastTradeSlot: slot,
    virtualQuote: 0,
    virtualToken: 0,
    realQuote: 0,
    complete: false,
    trades: 0,
    flowSlot: [],
    flowBuy: [],
    flowSell: [],
    flowUser: [],
    samples: [],
    lastSampleSlot: -1000,
    peakPrice: 0,
    peakSlot: slot,
  };
  curves.set(mint, c);
  return c;
}

function getCurve(mint: string, slot: number): CurveInfo {
  const existing = curves.get(mint);
  if (existing) return existing;
  return newCurve(mint, slot, null);
}

// Drop flow older than the window we ever look at, and old price samples.
function prune(c: CurveInfo, nowSlot: number): void {
  const flowCut = nowSlot - 700;
  let drop = 0;
  while (drop < c.flowSlot.length && c.flowSlot[drop] < flowCut) drop++;
  if (drop > 0) {
    c.flowSlot.splice(0, drop);
    c.flowBuy.splice(0, drop);
    c.flowSell.splice(0, drop);
    c.flowUser.splice(0, drop);
  }
  const sampleCut = nowSlot - 900;
  let sDrop = 0;
  while (sDrop < c.samples.length && c.samples[sDrop][0] < sampleCut) sDrop++;
  if (sDrop > 1) c.samples.splice(0, sDrop - 1); // keep one anchor before the cut
}

interface FlowStats {
  buyVol: number;
  sellVol: number;
  buyers: number;
  trades: number;
  biggestSell: number;
}

function flowStats(c: CurveInfo, nowSlot: number, windowSlots: number): FlowStats {
  const from = nowSlot - windowSlots;
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (let i = c.flowSlot.length - 1; i >= 0; i--) {
    if (c.flowSlot[i] < from) break;
    trades++;
    buyVol += c.flowBuy[i];
    sellVol += c.flowSell[i];
    if (c.flowSell[i] > biggestSell) biggestSell = c.flowSell[i];
    if (c.flowBuy[i] > 0) buyers.add(c.flowUser[i]);
  }
  return { buyVol, sellVol, buyers: buyers.size, trades, biggestSell };
}

// Price roughly `lookback` slots ago, from the sparse samples; 0 if unknown.
function priceAgo(c: CurveInfo, nowSlot: number, lookback: number): number {
  const target = nowSlot - lookback;
  let best = 0;
  for (const [slot, price] of c.samples) {
    if (slot <= target) best = price;
    else break;
  }
  if (best > 0) return best;
  // No sample that old: use the earliest we have if it is at least a bit old.
  if (c.samples.length > 0 && c.samples[0][0] <= nowSlot - 25) return c.samples[0][1];
  return 0;
}

// Estimated SOL back if we sold the whole holding into the curve right now.
function estimatedProceeds(c: CurveInfo, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.virtualToken <= 0) return 0;
  const gross = (c.virtualQuote * t) / (c.virtualToken + t);
  return gross * FEE_KEEP - txFeeLamports;
}

function applyEvent(ev: any, touched: Set<string>): void {
  const slot = typeof ev.slot === 'number' ? ev.slot : currentSlot;
  if (ev.event === 'CreateEvent') {
    const c = getCurve(ev.mint, slot);
    if (c.createdSlot === null) c.createdSlot = slot;
    c.virtualQuote = Number(BigInt(ev.virtual_quote_reserves ?? '0'));
    c.virtualToken = Number(BigInt(ev.virtual_token_reserves ?? '0'));
    c.realQuote = 0;
    return;
  }
  if (ev.event === 'CompleteEvent') {
    const c = getCurve(ev.mint, slot);
    c.complete = true;
    return;
  }
  if (ev.event !== 'TradeEvent') return;
  const c = getCurve(ev.mint, slot);
  c.virtualQuote = Number(BigInt(ev.virtual_quote_reserves ?? '0'));
  c.virtualToken = Number(BigInt(ev.virtual_token_reserves ?? '0'));
  c.realQuote = Number(BigInt(ev.real_quote_reserves ?? '0'));
  c.lastTradeSlot = slot;
  c.trades++;
  const amount = Number(BigInt(ev.quote_amount ?? ev.sol_amount ?? '0'));
  c.flowSlot.push(slot);
  c.flowBuy.push(ev.is_buy ? amount : 0);
  c.flowSell.push(ev.is_buy ? 0 : amount);
  c.flowUser.push(typeof ev.user === 'string' ? ev.user : '');
  const p = priceOf(c);
  if (p > 0) {
    if (slot - c.lastSampleSlot >= 10) {
      c.samples.push([slot, p]);
      c.lastSampleSlot = slot;
    }
    if (p >= c.peakPrice || slot - c.peakSlot > 600) {
      c.peakPrice = p;
      c.peakSlot = slot;
    }
  }
  if (c.flowSlot.length > 400) prune(c, slot);
  touched.add(ev.mint);
}

function applyFill(fill: any): void {
  const mint: string = fill.mint;
  if (fill.side === 'buy') {
    pendingBuys.delete(mint);
    pendingBuyIds.delete(fill.client_id);
    pendingBuyAmounts.delete(fill.client_id);
    if (fill.status === 'filled' && BigInt(fill.quote_lamports ?? '0') >= 10_000_000n) {
      boughtMints.add(mint);
    }
  } else if (fill.side === 'sell') {
    pendingSellIds.delete(fill.client_id);
    const h = holdings.get(mint);
    if (h) h.sellPending = false;
    if (fill.status === 'filled' && boughtMints.has(mint)) {
      roundTripped.add(mint);
      cooldownUntil.set(mint, currentSlot + 400);
    }
  }
}

function applyAccount(account: any): void {
  cashLamports = Number(BigInt(account.cash_lamports ?? '0'));
  const seen = new Set<string>();
  for (const pos of account.positions ?? []) {
    const tokens = BigInt(pos.token_amount ?? '0');
    if (tokens <= 0n) continue;
    seen.add(pos.mint);
    const existing = holdings.get(pos.mint);
    if (existing) {
      existing.tokens = tokens;
      existing.costLamports = Number(BigInt(pos.cost_lamports ?? '0'));
    } else {
      holdings.set(pos.mint, {
        tokens,
        costLamports: Number(BigInt(pos.cost_lamports ?? '0')),
        entrySlot: currentSlot,
        peakPnl: 0,
        sellPending: false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
}

// Decide exits for everything held. Returns sell orders, marking them pending.
function exitOrders(nowSlot: number): OrderOut[] {
  const orders: OrderOut[] = [];
  const mints = [...holdings.keys()].sort();
  for (const mint of mints) {
    const h = holdings.get(mint)!;
    if (h.sellPending || h.costLamports <= 0) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue; // a completed curve is closed by the harness
    const proceeds = estimatedProceeds(c, h.tokens);
    if (proceeds <= 0) continue;
    const pnl = proceeds / h.costLamports - 1;
    if (pnl > h.peakPnl) h.peakPnl = pnl;
    const heldSlots = nowSlot - h.entrySlot;
    let shouldSell = false;
    if (pnl <= -0.13) shouldSell = true; // hard stop: thesis is wrong
    else if (pnl >= 0.30) shouldSell = true; // bank a big move, fees already counted
    else if (h.peakPnl >= 0.12 && pnl <= h.peakPnl * 0.55) shouldSell = true; // trailing
    else if (heldSlots >= 2400) shouldSell = true; // hard time stop (~16 min)
    else if (heldSlots >= 900 && pnl < 0.03) shouldSell = true; // dead money leaves
    else if (heldSlots >= 120) {
      // Momentum flipped: sellers now dominate the recent tape.
      const recent = flowStats(c, nowSlot, 120);
      const total = recent.buyVol + recent.sellVol;
      if (total > 0.4 * LAMPORTS && recent.sellVol > recent.buyVol * 1.8 && pnl < 0.05) {
        shouldSell = true;
      }
    }
    if (!shouldSell) continue;
    h.sellPending = true;
    const id = `s${++orderSeq}`;
    pendingSellIds.set(id, mint);
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: h.tokens.toString(),
      max_slippage_bps: 1500,
    });
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: number;
}

// How far through the six-hour window we probably are (slots are ~0.4s, so the
// window spans roughly 54k slots). Used only to relax entry filters gradually
// if the twenty-coin guardrail is still far away late in the replay.
function urgency(nowSlot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = nowSlot - firstSlot;
  const needed = 22 - roundTripped.size - holdings.size - pendingBuys.size;
  if (needed <= 0) return 0;
  if (elapsed > 36000) return 2;
  if (elapsed > 20000 && needed > 8) return 1;
  if (elapsed > 12000 && needed > 14) return 1;
  return 0;
}

function scoreCandidate(c: CurveInfo, nowSlot: number, urge: number): Candidate | null {
  if (c.complete || holdings.has(c.mint) || pendingBuys.has(c.mint)) return null;
  if ((cooldownUntil.get(c.mint) ?? 0) > nowSlot) return null;
  const priorEntries = entriesPerMint.get(c.mint) ?? 0;
  if (priorEntries >= 2) return null;
  // Until the guardrail is comfortably met, spend slots on fresh mints.
  if (roundTripped.size < 22 && boughtMints.has(c.mint)) return null;

  const reserveSol = c.realQuote / LAMPORTS;
  const minReserve = urge >= 2 ? 2.5 : urge === 1 ? 4 : 6;
  if (reserveSol < minReserve || reserveSol > 90) return null;
  if (c.trades < 8) return null;
  // Brand-new curves are where snipers dump on late buyers; give them a moment
  // unless real money has already piled in.
  if (c.createdSlot !== null && nowSlot - c.createdSlot < 40 && reserveSol < 15) return null;
  if (nowSlot - c.lastTradeSlot > 30) return null; // tape must be alive now

  prune(c, nowSlot);
  const flow = flowStats(c, nowSlot, 180);
  const totalFlow = flow.buyVol + flow.sellVol;
  if (totalFlow <= 0) return null;
  const buyShare = flow.buyVol / totalFlow;
  const minBuyShare = urge >= 2 ? 0.56 : urge === 1 ? 0.60 : 0.64;
  if (buyShare < minBuyShare) return null;
  if (flow.buyVol < (urge >= 2 ? 0.35 : 0.7) * LAMPORTS) return null;
  if (flow.buyers < (urge >= 2 ? 3 : 4)) return null;
  // One whale exiting into the bid is a warning, not an entry.
  if (flow.biggestSell > flow.buyVol * 0.6) return null;

  const p = priceOf(c);
  if (p <= 0) return null;
  const past = priceAgo(c, nowSlot, 120);
  if (past <= 0) return null;
  const momentum = p / past - 1;
  const minMomentum = urge >= 2 ? 0.01 : 0.035;
  if (momentum < minMomentum || momentum > 0.85) return null; // rising, not vertical
  // Not already rolling over from a recent peak.
  if (c.peakPrice > 0 && p < c.peakPrice * 0.90) return null;

  // Score blends flow dominance, breadth of buyers, momentum and reserve depth.
  const score =
    buyShare * 2.2 +
    Math.min(flow.buyers, 12) * 0.09 +
    Math.min(momentum, 0.5) * 1.6 +
    Math.min(reserveSol, 40) * 0.012 +
    Math.min(flow.buyVol / LAMPORTS, 6) * 0.10;

  // Size: base ticket scaled by conviction, hard-capped by the per-order
  // reserve cap (with headroom for the two-slot latency), by free cash, and
  // by an absolute ceiling so one coin can never hurt much.
  const capByReserve = (c.realQuote * maxOrderBps) / 10_000;
  let size = (0.055 + Math.min(score, 4) * 0.028) * LAMPORTS;
  size = Math.min(size, capByReserve * 0.92, 0.18 * LAMPORTS);
  if (size < 0.03 * LAMPORTS) return null; // too small to matter / count cleanly
  return { mint: c.mint, score, sizeLamports: Math.floor(size) };
}

function entryOrders(touched: Set<string>, nowSlot: number, slotsFree: number): OrderOut[] {
  if (slotsFree <= 0) return [];
  const urge = urgency(nowSlot);
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c) continue;
    const cand = scoreCandidate(c, nowSlot, urge);
    if (cand) candidates.push(cand);
  }
  // Deterministic order: best score first, mint string breaks ties.
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderOut[] = [];
  let freeCash = cashLamports;
  for (const amount of pendingBuyAmounts.values()) freeCash -= amount + txFeeLamports;
  for (const cand of candidates) {
    if (orders.length >= slotsFree) break;
    const size = Math.min(cand.sizeLamports, Math.floor(freeCash * 0.25));
    if (size < 0.03 * LAMPORTS) continue;
    freeCash -= size + txFeeLamports;
    pendingBuys.add(cand.mint);
    entriesPerMint.set(cand.mint, (entriesPerMint.get(cand.mint) ?? 0) + 1);
    const id = `b${++orderSeq}`;
    pendingBuyIds.set(id, cand.mint);
    pendingBuyAmounts.set(id, size);
    orders.push({
      side: 'buy',
      client_id: id,
      mint: cand.mint,
      quote_lamports: String(size),
      max_slippage_bps: 900,
    });
  }
  return orders;
}

// Occasionally forget dead curves so a six-hour replay stays light.
function sweepCurves(nowSlot: number): void {
  if (batchCount % 2000 !== 0) return;
  for (const [mint, c] of curves) {
    if (holdings.has(mint) || pendingBuys.has(mint)) continue;
    if (c.complete || nowSlot - c.lastTradeSlot > 6000) curves.delete(mint);
  }
}

function handleBatch(batch: any): OrderOut[] {
  batchCount++;
  currentSlot = batch.slot;
  if (firstSlot < 0) firstSlot = batch.slot;
  for (const fill of batch.fills ?? []) applyFill(fill);
  applyAccount(batch.account ?? { cash_lamports: '0', positions: [] });
  for (const mark of batch.marks ?? []) {
    const c = getCurve(mark.mint, mark.slot ?? batch.slot);
    c.virtualQuote = Number(BigInt(mark.virtual_quote_reserves ?? '0'));
    c.virtualToken = Number(BigInt(mark.virtual_token_reserves ?? '0'));
    c.realQuote = Number(BigInt(mark.real_quote_reserves ?? '0'));
  }
  const touched = new Set<string>();
  for (const ev of batch.events ?? []) applyEvent(ev, touched);
  sweepCurves(batch.slot);

  const sells = exitOrders(batch.slot);
  const committed = new Set<string>([...holdings.keys(), ...pendingBuys]);
  // A position we just decided to sell still occupies its slot until it fills,
  // so entries only use genuinely free slots.
  const slotsFree = Math.max(0, maxOpenPositions - committed.size);
  const buys = entryOrders(touched, batch.slot, slotsFree);
  return [...sells, ...buys].slice(0, maxOrdersPerBatch);
}

function handleHello(hello: any): void {
  if (hello.caps) {
    maxOpenPositions = hello.caps.max_open_positions ?? maxOpenPositions;
    maxOrdersPerBatch = hello.caps.max_orders_per_batch ?? maxOrdersPerBatch;
    maxOrderBps = hello.caps.max_order_bps_of_real_reserve ?? maxOrderBps;
  }
  if (hello.fees) {
    txFeeLamports =
      Number(BigInt(hello.fees.base_fee_lamports ?? '5000')) +
      Number(BigInt(hello.fees.priority_fee_lamports ?? '100000'));
  }
  if (hello.capital?.lamports) cashLamports = Number(BigInt(hello.capital.lamports));
}

// --- wire loop: hello, then one reply per batch echoing its seq, then done ---
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'hello') {
      handleHello(msg);
    } else if (msg.type === 'batch') {
      let orders: OrderOut[] = [];
      try {
        orders = handleBatch(msg);
      } catch (err) {
        console.error('batch handling failed, replying empty', err);
        orders = [];
      }
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
