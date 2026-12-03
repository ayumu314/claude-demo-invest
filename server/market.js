// 市場データの取得（Yahoo Finance）
import YahooFinance from 'yahoo-finance2';
import net from 'node:net';
import { UNIVERSE, WORLD, AI_THEMES } from './nikkei225.js';
import { jst } from './time.js';

// IPv4/IPv6 の接続試行の待ち時間を延ばす（回線によっては既定の250msだとタイムアウトしやすい）
net.setDefaultAutoSelectFamilyAttemptTimeout(2000);

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

const round = (n, d = 2) => (n == null || Number.isNaN(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

/** 通信エラーのときは少し待って最大3回までやり直す */
async function withRetry(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

/** 複数銘柄の価格をまとめて取得（Yahoo の制限に配慮して50件ずつ） */
export async function fetchQuotes(symbols) {
  const out = {};
  for (let i = 0; i < symbols.length; i += 50) {
    const chunk = symbols.slice(i, i + 50);
    const res = await withRetry(() => yf.quote(chunk, { return: 'array' }));
    for (const q of res) out[q.symbol] = q;
  }
  return out;
}

/** 日足（直近 days 日）＋移動平均。date は取引した国の日付（米国株なら米国の取引日） */
export async function fetchDailyHistory(symbol, days = 120) {
  const res = await withRetry(() => yf.chart(symbol, {
    period1: new Date(Date.now() - (days * 1.5 + 50) * 864e5), // 移動平均の計算用に少し多めに取る
    interval: '1d',
  }));
  const bars = res.quotes
    .filter((b) => b.close != null)
    .map((b) => ({ date: jst(new Date(b.date)).date, close: round(b.close) }));
  const ma = (n, i) =>
    i + 1 >= n ? round(bars.slice(i + 1 - n, i + 1).reduce((s, b) => s + b.close, 0) / n) : null;
  return bars.map((b, i) => ({ ...b, ma5: ma(5, i), ma25: ma(25, i) })).slice(-days);
}

/** 日経平均の日足（直近 days 日）＋移動平均 */
export function fetchNikkeiHistory(days = 120) {
  return fetchDailyHistory('^N225', days);
}

// AI株（米国）のティッカー一覧
export const AI_US = AI_THEMES.flatMap((t) => t.us.map((u) => ({ ...u, theme: t.name })));

/**
 * 直近の取引日の5分足（土日や朝9時前は、前の取引日の分を返す）
 * @returns {{ date, prevClose, bars: [{time:'HH:mm', close}] }}
 */
export async function fetchIntraday(symbol) {
  const res = await withRetry(() => yf.chart(symbol, {
    period1: new Date(Date.now() - 6 * 864e5), // 連休をまたいでも直近の取引日が入るよう少し前から
    interval: '5m',
  }));
  const all = res.quotes
    .filter((b) => b.close != null)
    .map((b) => { const t = jst(new Date(b.date)); return { date: t.date, time: t.time.slice(0, 5), close: round(b.close, 2) }; });
  if (!all.length) return { date: null, prevClose: null, bars: [] };

  const date = all.at(-1).date;
  const bars = all.filter((b) => b.date === date).map(({ time, close }) => ({ time, close }));
  // 前日の終値（＝その日の5分足より前の最後の値）
  const before = all.filter((b) => b.date < date);
  const prevClose = before.length ? before.at(-1).close : round(res.meta.chartPreviousClose, 2);
  return { date, prevClose, bars };
}

/**
 * 指定した日・時刻の「寄付（その時間帯の最初の値段）」を5分足から取る。
 * 例: (7203.T, 2026-12-03, '09:00') → 12/3 の前場の始値
 * @returns {Promise<number|null>} まだデータがなければ null
 */
export async function fetchOpenPrice(symbol, date, time) {
  const start = new Date(`${date}T${time}:00+09:00`);
  if (start > new Date()) return null; // まだその時刻になっていない
  let res;
  try {
    res = await withRetry(() => yf.chart(symbol, { period1: new Date(`${date}T00:00:00+09:00`), period2: new Date(start.getTime() + 864e5), interval: '5m' }));
  } catch (e) {
    if (/doesn't exist/i.test(e.message)) return null; // その日のデータがまだない
    throw e;
  }
  const bar = res.quotes
    .filter((b) => b.open != null)
    .map((b) => ({ t: jst(new Date(b.date)), open: b.open }))
    .find((b) => b.t.date === date && b.t.time.slice(0, 5) >= time);
  return bar ? round(bar.open, 1) : null;
}

/** 5分足の要約（始値・高値・安値・終値と時刻、30分ごとの値） */
export function summarizeIntraday({ date, prevClose, bars }) {
  if (!bars.length) return null;
  const hi = bars.reduce((a, b) => (b.close > a.close ? b : a));
  const lo = bars.reduce((a, b) => (b.close < a.close ? b : a));
  return {
    date,
    prevClose,
    open: bars[0],
    high: hi,
    low: lo,
    last: bars.at(-1),
    every30min: bars.filter((b) => b.time.endsWith(':00') || b.time.endsWith(':30')),
  };
}

/** Claude に渡す「今日の市場データ」一式を作る */
export async function fetchMarketSnapshot() {
  const worldSymbols = WORLD.map((w) => w.symbol);
  const [quotes, history, intraday] = await Promise.all([
    fetchQuotes([...worldSymbols, ...AI_US.map((a) => a.symbol), ...UNIVERSE.map((u) => u.ticker)]),
    fetchNikkeiHistory(60),
    fetchIntraday('^N225').catch(() => null), // 5分足が取れなくても判断は続ける
  ]);

  const world = WORLD.map((w) => {
    const q = quotes[w.symbol] || quotes[w.alias];
    if (!q) return null;
    return {
      name: w.name,
      symbol: w.symbol,
      price: round(q.regularMarketPrice),
      changePct: round(q.regularMarketChangePercent),
      time: q.regularMarketTime ? new Date(q.regularMarketTime).toISOString() : null,
    };
  }).filter(Boolean);

  const stocks = UNIVERSE.map((u) => {
    const q = quotes[u.ticker];
    if (!q || q.regularMarketPrice == null) return null;
    return {
      ticker: u.ticker,
      name: u.name,
      sector: u.sector,
      price: round(q.regularMarketPrice, 1),
      changePct: round(q.regularMarketChangePercent),
      per: round(q.trailingPE, 1),            // 株価収益率
      pbr: round(q.priceToBook, 2),           // 株価純資産倍率
      dividendYield: q.trailingAnnualDividendYield != null ? round(q.trailingAnnualDividendYield * 100) : null, // %
      high52: round(q.fiftyTwoWeekHigh, 1),
      low52: round(q.fiftyTwoWeekLow, 1),
    };
  }).filter(Boolean);

  // AI株（米国）：日本時間の朝に見ると「前の晩のアメリカ」の結果になる
  const ai = AI_US.map((a) => {
    const q = quotes[a.symbol];
    if (!q || q.regularMarketPrice == null) return null;
    return {
      symbol: a.symbol,
      name: a.name,
      theme: a.theme,
      priceUsd: round(q.regularMarketPrice),
      changePct: round(q.regularMarketChangePercent),
      usTradeDate: q.regularMarketTime ? new Date(q.regularMarketTime).toLocaleDateString('sv-SE', { timeZone: 'America/New_York' }) : null,
    };
  }).filter(Boolean);

  const n225 = quotes['^N225'];
  const sorted = [...stocks].filter((s) => s.sector !== 'ETF').sort((a, b) => b.changePct - a.changePct);

  return {
    fetchedAt: new Date().toISOString(),
    nikkei: {
      price: round(n225?.regularMarketPrice),
      change: round(n225?.regularMarketChange),
      changePct: round(n225?.regularMarketChangePercent),
      dayHigh: round(n225?.regularMarketDayHigh),
      dayLow: round(n225?.regularMarketDayLow),
      marketState: n225?.marketState,
      lastTradeDate: n225?.regularMarketTime ? jst(new Date(n225.regularMarketTime)).date : null,
      updatedAt: n225?.regularMarketTime ? new Date(n225.regularMarketTime).toISOString() : null, // 鮮度チェック用
      history,
      intraday: intraday ? summarizeIntraday(intraday) : null,
    },
    world,
    ai,
    gainers: sorted.slice(0, 10),
    losers: sorted.slice(-10).reverse(),
    stocks,
    prices: Object.fromEntries(stocks.map((s) => [s.ticker, s.price])),
  };
}

// 単体で動かして確認する用: node server/market.js
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('market.js')) {
  const snap = await fetchMarketSnapshot();
  console.log('日経平均:', snap.nikkei.price, `(${snap.nikkei.changePct}%)`, '最終取引日:', snap.nikkei.lastTradeDate);
  console.log('世界の指標:', snap.world.map((w) => `${w.name} ${w.price}`).join(' / '));
  console.log('AI株:', snap.ai.map((a) => `${a.name} ${a.changePct}%（${a.usTradeDate}）`).join(' / '));
  console.log(`取得できた銘柄数: ${snap.stocks.length}`);
  console.log('値上がり上位:', snap.gainers.slice(0, 3).map((s) => `${s.name} ${s.changePct}%`).join(', '));
  console.log('値下がり上位:', snap.losers.slice(0, 3).map((s) => `${s.name} ${s.changePct}%`).join(', '));
}
