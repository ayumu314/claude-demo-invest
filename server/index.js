// Express サーバー：API と画面（public/）を配信する
import express from 'express';
import { fileURLToPath } from 'node:url';
import { db, getSetting, getCash, getHoldings, INITIAL_CASH } from './db.js';
import { fetchQuotes, fetchNikkeiHistory, fetchIntraday, summarizeIntraday } from './market.js';
import { valuate, intradayValue } from './portfolio.js';
import { job, startRun, checkCanRun, loadForecasts } from './runner.js';
import { evaluateForecasts, forecastStats } from './forecast.js';
import { WORLD } from './nikkei225.js';
import { jst } from './time.js';

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());
app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));

// 外部 API を叩きすぎないよう、価格は60秒キャッシュする
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

let lastQuotes = {}; // 最後に取得できた価格（通信エラー時の予備）

const parseReport =(r) => r && {
  ...r,
  news: JSON.parse(r.news_json || '[]'),
  lessons: JSON.parse(r.lessons_json || '[]'),
  trades: db.prepare('SELECT * FROM trades WHERE date = ? ORDER BY id').all(r.date),
  forecast: (() => {
    const f = db.prepare('SELECT * FROM forecasts WHERE made_on = ?').get(r.date);
    return f && { ...f, points: JSON.parse(f.points_json), points_json: undefined };
  })(),
  news_json: undefined, lessons_json: undefined, raw_json: undefined,
};

// ポートフォリオの現在の状態（保有銘柄は最新価格で評価）
app.get('/api/state', async (req, res, next) => {
  try {
    const holdings = getHoldings();
    const symbols = ['^N225', ...WORLD.map((w) => w.symbol), ...holdings.map((h) => h.ticker)];
    // 価格が取れなくても画面は表示する（前回取れた価格を使い、それもなければ取得単価で評価）
    let quotes = {};
    let priceError = null;
    try {
      quotes = await cached(`q:${symbols.join(',')}`, 60_000, () => fetchQuotes(symbols));
      lastQuotes = { ...lastQuotes, ...quotes };
    } catch (e) {
      priceError = `最新の価格を取得できませんでした（${e.message}）。少し前の価格で表示しています`;
      quotes = lastQuotes;
    }
    const prices = Object.fromEntries(holdings.map((h) => [h.ticker, quotes[h.ticker]?.regularMarketPrice]));
    const v = valuate(getCash(), holdings, prices);
    const nikkeiNow = quotes['^N225']?.regularMarketPrice;
    const startNikkei = getSetting('start_nikkei');

    res.json({
      initialCash: INITIAL_CASH,
      startDate: getSetting('start_date'),
      startNikkei,
      ...v,
      returnPct: ((v.total - INITIAL_CASH) / INITIAL_CASH) * 100,
      benchmark: startNikkei && nikkeiNow ? Math.round(INITIAL_CASH * (nikkeiNow / startNikkei)) : INITIAL_CASH,
      realizedPnl: db.prepare("SELECT COALESCE(SUM(realized_pnl),0) AS s FROM trades WHERE status='filled'").get().s,
      world: WORLD.map((w) => {
        const q = quotes[w.symbol] || quotes[w.alias];
        return q && { name: w.name, price: q.regularMarketPrice, changePct: q.regularMarketChangePercent };
      }).filter(Boolean),
      snapshots: db.prepare('SELECT * FROM snapshots ORDER BY date').all(),
      canRun: checkCanRun(),
      job,
      priceError,
    });
  } catch (e) { next(e); }
});

app.get('/api/nikkei-history', async (req, res, next) => {
  try { res.json(await cached('n225hist', 10 * 60_000, () => fetchNikkeiHistory(120))); } catch (e) { next(e); }
});

// 今日（直近の取引日）の5分ごとの値動き：日経平均と Claude の総資産
app.get('/api/intraday', async (req, res, next) => {
  try {
    const holdings = getHoldings();
    const symbols = ['^N225', ...holdings.map((h) => h.ticker)];
    const series = await cached(`intra:${symbols.join(',')}`, 60_000, async () => {
      const [entries, quotes] = await Promise.all([
        Promise.all(symbols.map(async (s) => [s, await fetchIntraday(s)])),
        fetchQuotes(symbols),
      ]);
      const out = Object.fromEntries(entries);
      // 5分足の最後の値は正式な終値とズレることがあるので、正式な「前日終値」で置き換える
      for (const s of symbols) {
        const q = quotes[s];
        if (q?.regularMarketPreviousClose && q.regularMarketTime && jst(new Date(q.regularMarketTime)).date === out[s].date) {
          out[s].prevClose = q.regularMarketPreviousClose;
        }
      }
      return out;
    });
    const nikkei = series['^N225'];
    res.json({
      date: nikkei.date,
      nikkei: { prevClose: nikkei.prevClose, bars: nikkei.bars, summary: summarizeIntraday(nikkei) },
      portfolio: holdings.length ? intradayValue(getCash(), holdings, series) : null,
      // 今日売買していたら「今の保有株を1日中持っていたら」の仮の動きになる
      tradedToday: !!db.prepare("SELECT 1 FROM trades WHERE date = ? AND status = 'filled'").get(nikkei.date),
    });
  } catch (e) { next(e); }
});

// 日経平均の予測と答え合わせ
app.get('/api/forecast', async (req, res, next) => {
  try {
    const history = await cached('n225hist', 10 * 60_000, () => fetchNikkeiHistory(120));
    const evaluated = evaluateForecasts(loadForecasts(), history);
    res.json({ history, forecasts: evaluated, stats: forecastStats(evaluated) });
  } catch (e) { next(e); }
});

app.get('/api/reports', (req, res) => {
  res.json(db.prepare('SELECT date, mode, outlook, strategy, market_summary FROM reports ORDER BY date DESC').all());
});

app.get('/api/reports/latest', (req, res) => {
  res.json(parseReport(db.prepare('SELECT * FROM reports ORDER BY date DESC LIMIT 1').get()) ?? null);
});

app.get('/api/reports/:date', (req, res) => {
  const r = parseReport(db.prepare('SELECT * FROM reports WHERE date = ?').get(req.params.date));
  r ? res.json(r) : res.status(404).json({ error: 'not found' });
});

app.get('/api/trades', (req, res) => {
  res.json(db.prepare('SELECT * FROM trades ORDER BY date DESC, id DESC').all());
});

app.get('/api/glossary', (req, res) => {
  res.json(db.prepare('SELECT * FROM glossary ORDER BY first_seen DESC, term').all());
});

app.post('/api/run', (req, res) => {
  const r = startRun();
  res.status(r.ok ? 202 : 409).json(r);
});

app.get('/api/job', (req, res) => res.json(job));

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

// 自分の Mac からだけアクセスできるようにする（同じ Wi-Fi の他人が実行ボタンの API を叩けないように）
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`🚀 Claude デモ投資アプリ: http://localhost:${PORT}`);
});
