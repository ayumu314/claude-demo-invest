// 「今日の判断をしてもらう」ボタンを押したときの処理の流れ
import { db, getSetting, setSetting, getCash, getHoldings, transaction, backupDb, INITIAL_CASH } from './db.js';
import { fetchMarketSnapshot } from './market.js';
import { executeOrders, valuate } from './portfolio.js';
import { askClaude, buildPrompt } from './claude.js';
import { jst, MARKET_OPEN_MIN } from './time.js';
import { evaluateForecasts } from './forecast.js';

/** DB の予測を読み込む（古い順） */
export function loadForecasts() {
  return db.prepare('SELECT * FROM forecasts ORDER BY made_on').all()
    .map((f) => ({ ...f, points: JSON.parse(f.points_json), points_json: undefined }));
}

// 実行中ジョブの状態（画面がポーリングして進捗を表示する）
export const job = { running: false, stage: '', logs: [], error: null, startedAt: null, finishedAt: null, date: null };

function log(msg) {
  job.stage = msg;
  job.logs.push({ t: new Date().toISOString(), msg });
  console.log(`[run] ${msg}`);
}

/** 今日もう実行できるか？ できないなら理由を返す */
export function checkCanRun(now = new Date()) {
  const t = jst(now);
  if (job.running) return { ok: false, reason: 'いま実行中です' };
  if (db.prepare('SELECT 1 FROM reports WHERE date = ?').get(t.date)) {
    return { ok: false, reason: '今日のレポートはもう作成済みです。また明日！' };
  }
  const weekend = t.weekday === 0 || t.weekday === 6;
  if (!weekend && t.minutes < MARKET_OPEN_MIN) {
    return { ok: false, reason: '東京市場は9:00に開きます。9:00以降に押してね（できれば15:30の大引け後がおすすめ）' };
  }
  return { ok: true, date: t.date };
}

export function startRun() {
  const check = checkCanRun();
  if (!check.ok) return check;
  Object.assign(job, { running: true, stage: '', logs: [], error: null, startedAt: new Date().toISOString(), finishedAt: null, date: check.date });
  run(check.date)
    .catch((e) => { job.error = e.message; log(`❌ エラー: ${e.message}`); })
    .finally(() => { job.running = false; job.finishedAt = new Date().toISOString(); });
  return { ok: true };
}

async function run(today) {
  const t = jst();

  // 1. 市場データ取得
  log('📈 市場データを取得しています（日経平均・世界の指標・225銘柄）');
  const market = await fetchMarketSnapshot();
  if (!market.nikkei.price) throw new Error('日経平均の価格が取得できませんでした');

  // 土日、または今日の取引データがない（祝日など）なら振り返りモード
  const isTradingDay = t.weekday !== 0 && t.weekday !== 6 && market.nikkei.lastTradeDate === today;
  const mode = isTradingDay ? 'trade' : 'review';
  log(isTradingDay ? '🟢 今日は取引日です（売買モード）' : '🟡 今日は休場日です（振り返りモード・売買なし）');

  // 初回かどうか（開始日・開始時の日経平均は、最後の保存がうまくいったときに記録する）
  const isFirstRun = !getSetting('start_date');
  const startDate = getSetting('start_date', today);
  const startNikkei = getSetting('start_nikkei', market.nikkei.price);

  // 2. Claude に渡す材料を準備
  const cash = getCash();
  const holdings = getHoldings();
  const before = valuate(cash, holdings, market.prices);
  const recent = db.prepare(
    'SELECT date, mode, outlook, strategy, market_summary FROM reports ORDER BY date DESC LIMIT 5'
  ).all().map((r) => ({
    ...r,
    trades: db.prepare("SELECT side, ticker, name, shares, price FROM trades WHERE date = ? AND status = 'filled'").all(r.date),
  }));
  const glossary = db.prepare('SELECT term FROM glossary ORDER BY first_seen').all().map((g) => g.term);
  const pastForecasts = evaluateForecasts(loadForecasts(), market.nikkei.history)
    .filter((f) => f.points[0]?.actual != null)
    .slice(-10).reverse()
    .map((f) => ({
      made_on: f.made_on, base: f.base_price, target: f.points[0].date,
      predicted: f.points[0].predicted, range: [f.points[0].low, f.points[0].high],
      actual: f.points[0].actual, error: Math.round(f.points[0].error), inRange: f.points[0].inRange,
    }));

  const prompt = buildPrompt({
    INITIAL_CASH: INITIAL_CASH.toLocaleString(),
    START_DATE: startDate,
    TODAY: today,
    NOW: t.time,
    MODE_LABEL: isTradingDay ? '売買モード（取引日）' : '振り返りモード（休場日）',
    MODE_RULES: isTradingDay
      ? '- 今日は東京市場の取引日です。必要なら売買してください。'
      : '- 今日は東京市場が休みです。**orders は必ず空配列 [] にしてください。** 代わりに、今週（または直近）の振り返り、保有銘柄の点検、次の取引日に向けた作戦を `analysis` に書いてください。',
    PORTFOLIO: JSON.stringify({
      cash: before.cash,
      total: before.total,
      totalReturnPct: +(((before.total - INITIAL_CASH) / INITIAL_CASH) * 100).toFixed(2),
      holdings: before.rows.map((r) => ({ ticker: r.ticker, name: r.name, shares: r.shares, avg_cost: +r.avg_cost.toFixed(1), price: r.price, pnl: r.pnl, pnlPct: +r.pnlPct.toFixed(2) })),
    }, null, 1),
    RECENT: recent.length ? JSON.stringify(recent, null, 1) : '（まだありません。今日が初日です！初日なので、運用方針を決めて読者に説明してください）',
    GLOSSARY: glossary.length ? glossary.join('、') : '（まだありません）',
    FORECAST_HISTORY: pastForecasts.length ? JSON.stringify(pastForecasts, null, 1) : '（まだ答え合わせできた予測はありません）',
    FETCHED_AT: market.fetchedAt,
    NIKKEI: JSON.stringify({ ...market.nikkei, history: market.nikkei.history.slice(-30) }),
    WORLD: JSON.stringify(market.world),
    STOCKS: market.stocks.map((s) => JSON.stringify(s)).join('\n'),
  });

  // 3. Claude に考えてもらう
  log('🤖 Claude が考えています（ニュースを検索中…数分かかります）');
  const decision = await askClaude(prompt, log);

  // 4. 注文を処理して保存（全部まとめて保存。途中で失敗したら何も保存しない）
  log('💹 注文を処理しています');
  const orders = isTradingDay ? decision.orders ?? [] : [];
  const names = Object.fromEntries(market.stocks.map((s) => [s.ticker, s.name]));
  const result = executeOrders({ cash, holdings }, orders, market.prices, names);
  const after = valuate(result.cash, result.holdings, market.prices);
  const benchmark = Math.round(INITIAL_CASH * (market.nikkei.price / startNikkei));

  transaction(() => {
    if (isFirstRun) { setSetting('start_date', startDate); setSetting('start_nikkei', startNikkei); }
    setSetting('cash', result.cash);
    db.exec('DELETE FROM holdings');
    const insH = db.prepare('INSERT INTO holdings (ticker, name, shares, avg_cost) VALUES (?, ?, ?, ?)');
    for (const h of result.holdings) insH.run(h.ticker, h.name, h.shares, h.avg_cost);

    const insT = db.prepare(`INSERT INTO trades (date, ticker, name, side, shares, price, amount, realized_pnl, reason, status, reject_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of result.results) {
      insT.run(today, r.ticker, r.name, r.side, r.shares, r.price, r.amount, r.realized_pnl, r.reason, r.status, r.reject_reason);
    }

    db.prepare(`INSERT INTO reports (date, mode, outlook, market_summary, news_json, thinking, strategy, lessons_json, chart_tip, next_watch, raw_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      today, mode, decision.outlook, decision.market_summary, JSON.stringify(decision.news ?? []),
      decision.analysis, decision.strategy, JSON.stringify(decision.lessons ?? []),
      decision.chart_tip, decision.next_watch, JSON.stringify(decision), new Date().toISOString(),
    );

    if (decision.forecast?.days?.length) {
      db.prepare('INSERT OR REPLACE INTO forecasts (made_on, base_price, direction, reason, points_json) VALUES (?, ?, ?, ?, ?)')
        .run(today, market.nikkei.price, decision.forecast.direction, decision.forecast.reason, JSON.stringify(decision.forecast.days));
    }

    const insG = db.prepare('INSERT OR IGNORE INTO glossary (term, explanation, first_seen) VALUES (?, ?, ?)');
    for (const l of decision.lessons ?? []) insG.run(l.term, l.explanation, today);

    db.prepare(`INSERT INTO snapshots (date, cash, holdings_value, total, nikkei, benchmark) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET cash=excluded.cash, holdings_value=excluded.holdings_value, total=excluded.total, nikkei=excluded.nikkei, benchmark=excluded.benchmark`)
      .run(today, after.cash, after.holdingsValue, after.total, market.nikkei.price, benchmark);
  });

  const filled = result.results.filter((r) => r.status === 'filled').length;
  const rejected = result.results.length - filled;
  // 毎日の記録が消えないように、成功したらバックアップを取る（失敗しても本体には影響させない）
  try { backupDb(); } catch (e) { console.error('バックアップに失敗:', e.message); }
  log(`✅ 完了！ 約定 ${filled}件${rejected ? ` / 却下 ${rejected}件` : ''}　総資産 ${after.total.toLocaleString()}円`);
}
