// 「今日の判断をしてもらう」ボタンを押したときの処理の流れ
import { db, getSetting, setSetting, getCash, getHoldings, transaction, backupDb, INITIAL_CASH, saveNikkeiCloses, getNikkeiCloses } from './db.js';
import { fetchMarketSnapshot, fetchNikkeiHistory } from './market.js';
import { buildUsLink, linkForClaude } from './linkdata.js';
import { valuate } from './portfolio.js';
import { askClaude, buildPrompt } from './claude.js';
import { jst } from './time.js';
import { isTradingDay, prevTradingDay, sessionPhase, fillTimeFor } from './calendar.js';
import { placeOrders, settlePending, getPendingOrders } from './orders.js';
import { evaluateForecasts, withTargetDates } from './forecast.js';
import { newsForRun, newsForClaude } from './news.js';

/** DB の予測を読み込む（古い順） */
export function loadForecasts() {
  return db.prepare('SELECT * FROM forecasts ORDER BY made_on').all()
    .map((f) => ({ ...f, points: JSON.parse(f.points_json), points_json: undefined }));
}

// 実行中ジョブの状態（画面がポーリングして進捗を表示する）
export const job = { running: false, stage: '', logs: [], error: null, startedAt: null, finishedAt: null, date: null };

// サーバーが実行中に止まった場合、次の起動時にそれを知らせる（保存は最後にまとめてやるので、データは壊れていない）
if (getSetting('job_lock')) {
  Object.assign(job, {
    error: '前回の実行は、サーバーが途中で止まったため中断されました（データは保存されていません）。もう一度押せます',
    logs: [], startedAt: getSetting('job_lock').startedAt, finishedAt: new Date().toISOString(),
  });
  setSetting('job_lock', null);
}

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
  if (sessionPhase(now) === 'pre') {
    return { ok: false, reason: '東京市場は9:00に開きます。9:00以降に押してね（できれば15:30の大引け後がおすすめ）' };
  }
  return { ok: true, date: t.date };
}

export function startRun() {
  const check = checkCanRun();
  if (!check.ok) return check;
  Object.assign(job, { running: true, stage: '', logs: [], error: null, startedAt: new Date().toISOString(), finishedAt: null, date: check.date });
  setSetting('job_lock', { startedAt: job.startedAt });
  run(check.date)
    .catch((e) => { job.error = e.message; log(`❌ エラー: ${e.message}`); })
    .finally(() => { job.running = false; job.finishedAt = new Date().toISOString(); setSetting('job_lock', null); });
  return { ok: true };
}

async function run(today) {
  const t = jst();

  // 0. 約定時刻を過ぎた「約定待ち」の注文があれば、先に約定させる
  const settled = await settlePending();
  if (settled) log(`📥 約定待ちだった注文 ${settled}件を処理しました`);

  // 1. 市場データ取得
  log('📈 市場データを取得しています（日経平均・世界の指標・225銘柄）');
  const fetchedAt = new Date();
  const market = await fetchMarketSnapshot();
  saveNikkeiCloses(market.nikkei.history, fetchedAt);
  if (!market.nikkei.price) throw new Error('日経平均の価格が取得できませんでした');
  // 米国株・AI株とのつながり（過去60取引日の統計）。取れなくても判断は続ける
  const usLink = await fetchNikkeiHistory(130).then((h) => buildUsLink(h)).then(linkForClaude).catch((e) => {
    log(`⚠️ 米国株とのつながりのデータを取得できませんでした（${e.message}）。なしで続けます`);
    return null;
  });
  // 今週の出来事（予定とニュース）。取れなくても判断は続ける
  const news = await newsForRun(log).catch((e) => {
    log(`⚠️ 今週の出来事を取得できませんでした（${e.message}）。なしで続けます`);
    return null;
  });

  // 2. データの鮮度チェック（取引日なのに今日のデータがない＝古いデータで判断してしまうので止める）
  const tradingDay = isTradingDay(today);
  const mode = tradingDay ? 'trade' : 'review';
  if (tradingDay) {
    if (market.nikkei.lastTradeDate !== today) {
      throw new Error(`今日（${today}）は取引日ですが、日経平均の今日のデータがまだ取得できていません（最新のデータは ${market.nikkei.lastTradeDate}）。Yahoo Finance の遅れか、臨時休場の可能性があります。数分待ってからもう一度押してください`);
    }
    const ageMin = (Date.now() - new Date(market.nikkei.updatedAt).getTime()) / 60000;
    if (sessionPhase() === 'open' && ageMin > 30) {
      throw new Error(`取引時間中なのに、日経平均のデータが${Math.round(ageMin)}分前のまま更新されていません。数分待ってからもう一度押してください`);
    }
    log('🟢 今日は取引日です（売買モード）');
  } else {
    const expected = prevTradingDay(today);
    log(`🟡 今日は休場日です。直近の取引日（${market.nikkei.lastTradeDate}）のデータで振り返ります（売買なし）`);
    if (market.nikkei.lastTradeDate !== expected) log(`⚠️ 直近の取引日は ${expected} のはずですが、データは ${market.nikkei.lastTradeDate} のものです`);
  }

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
    trades: db.prepare("SELECT side, ticker, name, shares, price, status FROM trades WHERE date = ? AND status != 'rejected'").all(r.date),
  }));
  const glossary = db.prepare('SELECT term FROM glossary ORDER BY first_seen').all().map((g) => g.term);
  const pastForecasts = evaluateForecasts(loadForecasts(), getNikkeiCloses())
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
    MODE_LABEL: tradingDay ? '売買モード（取引日）' : '振り返りモード（休場日）',
    MODE_RULES: tradingDay
      ? '- 今日は東京市場の取引日です。必要なら売買してください。'
      : `- 今日は東京市場が休みです。下の市場データは直近の取引日（${market.nikkei.lastTradeDate}）のものです。**orders は必ず空配列 [] にしてください。** 代わりに、直近の振り返り、保有銘柄の点検、次の取引日に向けた作戦を \`analysis\` に書いてください。`,
    FILL_RULE: (() => {
      const due = fillTimeFor();
      return due
        ? `- 今は取引時間外なので、注文は「約定待ち」になり、**${due.date} ${due.time} の寄付（その時間の最初の値段）**で約定します。下のデータの現在値とは違う値段になる可能性があります（窓を開けて始まることもあります）。`
        : '- 今は取引時間中なので、あなたの判断が終わった時点の最新価格で約定します（下のデータの値段から少し動いている可能性があります）。';
    })(),
    PORTFOLIO: JSON.stringify({
      cash: before.cash,
      total: before.total,
      totalReturnPct: +(((before.total - INITIAL_CASH) / INITIAL_CASH) * 100).toFixed(2),
      holdings: before.rows.map((r) => ({ ticker: r.ticker, name: r.name, shares: r.shares, avg_cost: +r.avg_cost.toFixed(1), price: r.price, pnl: r.pnl, pnlPct: +r.pnlPct.toFixed(2) })),
      pendingOrders: getPendingOrders().map((o) => ({ side: o.side, ticker: o.ticker, name: o.name, shares: o.shares, fill: `${o.fill_date} ${o.fill_time}` })),
    }, null, 1),
    RECENT: recent.length ? JSON.stringify(recent, null, 1) : '（まだありません。今日が初日です！初日なので、運用方針を決めて読者に説明してください）',
    GLOSSARY: glossary.length ? glossary.join('、') : '（まだありません）',
    FORECAST_HISTORY: pastForecasts.length ? JSON.stringify(pastForecasts, null, 1) : '（まだ答え合わせできた予測はありません）',
    FETCHED_AT: market.fetchedAt,
    NIKKEI: JSON.stringify({ ...market.nikkei, history: market.nikkei.history.slice(-30) }),
    WORLD: JSON.stringify(market.world),
    AI_STOCKS: JSON.stringify(market.ai),
    US_LINK: usLink ? JSON.stringify(usLink, null, 1) : '（今日は取得できませんでした）',
    EVENTS: news ? JSON.stringify(newsForClaude(news), null, 1) : '（今日は取得できませんでした）',
    STOCKS: market.stocks.map((s) => JSON.stringify(s)).join('\n'),
  });

  // 3. Claude に考えてもらう
  log('🤖 Claude が考えています（ニュースを検索中…数分かかります）');
  const decision = await askClaude(prompt, log);

  // 4. 注文を処理して保存（全部まとめて保存。途中で失敗したら何も保存しない）
  const orders = tradingDay ? decision.orders ?? [] : [];
  log(orders.length ? '💹 注文を処理しています（判断が終わった時点の価格を確認中）' : '💹 今日は注文なし');
  const result = await placeOrders(orders, { cash, holdings, refPrices: market.prices });
  const after = valuate(result.cash, result.holdings, { ...market.prices, ...result.prices });
  const benchmark = Math.round(INITIAL_CASH * (market.nikkei.price / startNikkei));

  transaction(() => {
    if (isFirstRun) { setSetting('start_date', startDate); setSetting('start_nikkei', startNikkei); }
    setSetting('cash', result.cash);
    db.exec('DELETE FROM holdings');
    const insH = db.prepare('INSERT INTO holdings (ticker, name, shares, avg_cost) VALUES (?, ?, ?, ?)');
    for (const h of result.holdings) insH.run(h.ticker, h.name, h.shares, h.avg_cost);

    const insT = db.prepare(`INSERT INTO trades (date, ticker, name, side, shares, price, amount, realized_pnl, reason, status, reject_reason, fill_date, fill_time, filled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of result.rows) {
      insT.run(today, r.ticker, r.name, r.side, r.shares, r.price, r.amount, r.realized_pnl, r.reason, r.status, r.reject_reason,
        r.fill_date ?? null, r.fill_time ?? null, r.filled_at ?? null);
    }

    db.prepare(`INSERT INTO reports (date, mode, outlook, market_summary, news_json, thinking, strategy, lessons_json, chart_tip, next_watch, raw_json, created_at, market_date, us_link)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      today, mode, decision.outlook, decision.market_summary, JSON.stringify(decision.news ?? []),
      decision.analysis, decision.strategy, JSON.stringify(decision.lessons ?? []),
      decision.chart_tip, decision.next_watch, JSON.stringify(decision), new Date().toISOString(), market.nikkei.lastTradeDate,
      decision.us_link ?? null,
    );

    if (decision.forecast?.days?.length) {
      const days = decision.forecast.days.map(({ close, low, high }) => ({ close, low, high }));
      const points = withTargetDates(today, days);
      db.prepare('INSERT INTO forecasts (made_on, base_price, direction, reason, points_json) VALUES (?, ?, ?, ?, ?)')
        .run(today, market.nikkei.price, decision.forecast.direction, decision.forecast.reason, JSON.stringify(points));
    }

    const insG = db.prepare('INSERT OR IGNORE INTO glossary (term, explanation, first_seen) VALUES (?, ?, ?)');
    for (const l of decision.lessons ?? []) insG.run(l.term, l.explanation, today);

    db.prepare(`INSERT INTO snapshots (date, cash, holdings_value, total, nikkei, benchmark) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET cash=excluded.cash, holdings_value=excluded.holdings_value, total=excluded.total, nikkei=excluded.nikkei, benchmark=excluded.benchmark`)
      .run(today, after.cash, after.holdingsValue, after.total, market.nikkei.price, benchmark);
  });

  const count = (st) => result.rows.filter((r) => r.status === st).length;
  const [filled, pending, rejected] = [count('filled'), count('pending'), count('rejected')];
  // 毎日の記録が消えないように、成功したらバックアップを取る（失敗しても本体には影響させない）
  try { backupDb(); } catch (e) { console.error('バックアップに失敗:', e.message); }
  log(`✅ 完了！ 約定 ${filled}件${pending ? ` / 約定待ち ${pending}件（${result.due.date} ${result.due.time} の寄付で約定）` : ''}${rejected ? ` / 却下 ${rejected}件` : ''}　総資産 ${after.total.toLocaleString()}円`);
}
