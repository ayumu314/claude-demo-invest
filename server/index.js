// Express サーバー：API と画面（public/）を配信する
import express from 'express';
import { fileURLToPath } from 'node:url';
import { db, getSetting, getCash, getHoldings, INITIAL_CASH, saveNikkeiCloses, getNikkeiCloses } from './db.js';
import { fetchQuotes, fetchNikkeiHistory, fetchIntraday, summarizeIntraday } from './market.js';
import { valuate, intradayValue } from './portfolio.js';
import { job, startRun, checkCanRun, loadForecasts } from './runner.js';
import { evaluateForecasts, forecastStats } from './forecast.js';
import { WORLD } from './nikkei225.js';
import { buildUsLink } from './linkdata.js';
import { jst } from './time.js';
import { settlePending, getPendingOrders } from './orders.js';
import { killRunningClaude } from './claude.js';
import { newsJob, latestNews, startNewsRefresh, markSeen } from './news.js';

const app = express();
const PORT = process.env.PORT || 3000;
// --- 安全対策 ---
// ① Host ヘッダーの確認：ブラウザ経由で他のサイトから localhost を偽装されるのを防ぐ（DNS リバインディング対策）
//    スマホから Tailscale などで開くときは、その URL のホスト名を EXTRA_HOSTS に足す（カンマ区切り）
const EXTRA_HOSTS = (process.env.EXTRA_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, ...EXTRA_HOSTS]);
app.use((req, res, next) => {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return res.status(403).json({ error: 'forbidden host' });
  next();
});
// ② 書き込み系（POST）は、このアプリの画面からのリクエストだけ受け付ける（CSRF 対策）
//    - Origin が付いていたら自分自身であること
//    - 独自ヘッダー X-Requested-By が必須（他のサイトのフォームや単純なリクエストでは付けられない）
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const origin = req.headers.origin;
  if (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) return res.status(403).json({ error: 'forbidden origin' });
  if (req.headers['x-requested-by'] !== 'claude-demo-invest') return res.status(403).json({ error: 'missing header' });
  next();
});

app.use(express.json());
app.get('/chart.umd.js', (req, res) => {
  const chart = new URL('./chart.umd.js', import.meta.resolve('chart.js'));
  res.sendFile(fileURLToPath(chart));
});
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

const parseReport = (r) => r && {
  ...r,
  news: JSON.parse(r.news_json || '[]'),
  lessons: JSON.parse(r.lessons_json || '[]'),
  trades: db.prepare('SELECT * FROM trades WHERE date = ? ORDER BY id').all(r.date),
  forecast: (() => {
    const f = db.prepare('SELECT * FROM forecasts WHERE made_on = ?').get(r.date);
    if (!f) return undefined;
    return evaluateForecasts([{ ...f, points: JSON.parse(f.points_json), points_json: undefined }], getNikkeiCloses())[0];
  })(),
  news_json: undefined, lessons_json: undefined, raw_json: undefined,
};

// ポートフォリオの現在の状態（保有銘柄は最新価格で評価）
app.get('/api/state', async (req, res, next) => {
  try {
    // 約定時刻を過ぎた「約定待ち」の注文があれば、ここで約定させる（実行中は runner に任せる）
    if (!job.running) await settlePending().catch((e) => console.error('約定処理に失敗:', e.message));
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
      pendingOrders: getPendingOrders(),
      job,
      priceError,
    });
  } catch (e) { next(e); }
});

function refreshNikkeiHistory() {
  return cached('n225hist', 10 * 60_000, async () => {
    const fetchedAt = new Date();
    const history = await fetchNikkeiHistory(120);
    saveNikkeiCloses(history, fetchedAt);
    return history;
  });
}

app.get('/api/nikkei-history', async (req, res, next) => {
  try { res.json(await refreshNikkeiHistory()); } catch (e) { next(e); }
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
      tradedToday: !!db.prepare("SELECT 1 FROM trades WHERE status = 'filled' AND COALESCE(substr(filled_at, 1, 10), date) = ?").get(nikkei.date),
    });
  } catch (e) { next(e); }
});

// 日経平均の予測と答え合わせ
app.get('/api/forecast', async (req, res, next) => {
  try {
    const refreshed = await refreshNikkeiHistory().catch((e) => {
      console.error('日経平均の終値を更新できませんでした:', e.message);
      return null;
    });
    const closes = getNikkeiCloses();
    const evaluated = evaluateForecasts(loadForecasts(), closes);
    const byHorizon = Array.from({ length: 5 }, (_, i) => ({ offset: i + 1, ...forecastStats(evaluated, i + 1) }));
    res.json({ history: closes.slice(-120), forecasts: evaluated, stats: { ...byHorizon[0], byHorizon }, stale: refreshed === null });
  } catch (e) { next(e); }
});

// 米国株・AI株と日本株のつながり（昨夜のアメリカ → 今日の日本）
app.get('/api/us-link', async (req, res, next) => {
  try { res.json(await buildUsLink(await refreshNikkeiHistory())); } catch (e) { next(e); }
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

// 今週の出来事（日経平均や米国株を動かしそうな前後1週間の予定とニュース）
app.get('/api/news', (req, res) => {
  res.json({ news: latestNews(), job: newsJob, runBusy: job.running });
});

app.post('/api/news/refresh', (req, res) => {
  // 毎日の判断の実行中は、その中でニュースも更新するので受け付けない
  if (job.running) return res.status(409).json({ ok: false, reason: '今日の判断の実行中です。その中でニュースも更新されます' });
  if (newsJob.running) return res.status(409).json({ ok: false, reason: 'いまニュースを更新中です' });
  startNewsRefresh();
  res.status(202).json({ ok: true });
});

app.get('/api/news/job', (req, res) => res.json(newsJob));

// 見終わったニュースに「済み」を付ける／外す
app.post('/api/news/seen', (req, res) => {
  const { url, date, title, seen } = req.body ?? {};
  const str = (v) => (typeof v === 'string' ? v.slice(0, 2000) : ''); // 文字列以外や長すぎる値は使わない
  if (!markSeen({ url: str(url), date: str(date), title: str(title) }, seen !== false)) {
    return res.status(400).json({ ok: false, reason: 'どのニュースか分かりませんでした' });
  }
  res.json({ ok: true });
});

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

// 自分の Mac からだけアクセスできるようにする（同じ Wi-Fi の他人が実行ボタンの API を叩けないように）
// Ctrl+C などでサーバーを止めるときは、裏で動いている Claude も止める（置き去りにしない）
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { killRunningClaude(); process.exit(0); });
}

const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`🚀 Claude デモ投資アプリ: http://localhost:${PORT}`);
});
