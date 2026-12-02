// 注文の約定処理
// - 取引時間中に判断が終わった → 判断が終わった時点の最新価格ですぐ約定
// - 昼休み・大引け後に判断が終わった → 「約定待ち」にして、次の取引時間の寄付（始値）で約定
import { db, getCash, getHoldings, setSetting, transaction } from './db.js';
import { executeOrders } from './portfolio.js';
import { fetchOpenPrice, fetchQuotes } from './market.js';
import { fillTimeFor } from './calendar.js';
import { jst } from './time.js';
import { UNIVERSE } from './nikkei225.js';

const NAMES = Object.fromEntries(UNIVERSE.map((u) => [u.ticker, u.name]));
const jstStamp = (d = new Date()) => { const t = jst(d); return `${t.date} ${t.time.slice(0, 5)}`; };

/**
 * Claude の注文を処理する（DB には書かない。書き込む内容を返す）
 * @returns {Promise<{ cash, holdings, rows: Array, filledNow: boolean, due: null|{date,time} }>}
 */
export async function placeOrders(orders, { cash, holdings, refPrices, now = new Date() }) {
  const due = fillTimeFor(now);

  if (!due) {
    // 取引時間中: 判断が終わった「今」の価格を取り直して約定
    const tickers = [...new Set(orders.map((o) => o.ticker))].filter((t) => NAMES[t]);
    const quotes = tickers.length ? await fetchQuotes(tickers) : {};
    const prices = Object.fromEntries(tickers.map((t) => [t, quotes[t]?.regularMarketPrice]).filter(([, p]) => p != null));
    const r = executeOrders({ cash, holdings }, orders, prices, NAMES);
    const stamp = jstStamp(now);
    return {
      cash: r.cash, holdings: r.holdings, filledNow: true, due: null, prices,
      rows: r.results.map((x) => ({ ...x, filled_at: x.status === 'filled' ? stamp : null })),
    };
  }

  // 時間外: 今の価格で「買えそうか・売れるか」だけ確認して、通るものは約定待ちにする
  const dry = executeOrders({ cash, holdings }, orders, refPrices, NAMES);
  return {
    cash, holdings, filledNow: false, due, prices: {},
    rows: dry.results.map((x) => (x.status === 'filled'
      ? { ...x, status: 'pending', price: null, amount: null, realized_pnl: null, fill_date: due.date, fill_time: due.time }
      : x)),
  };
}

let settling = null;

/**
 * 約定予定時刻を過ぎた「約定待ち」の注文を、その時刻の始値で約定させる。
 * 何度呼んでも大丈夫（すでに約定したものは対象外）。
 * @returns {Promise<number>} 処理した注文の数
 */
export function settlePending(now = new Date()) {
  settling ??= doSettle(now).finally(() => { settling = null; });
  return settling;
}

async function doSettle(now) {
  const t = jst(now);
  const nowStamp = `${t.date} ${t.time.slice(0, 5)}`;
  const pending = db.prepare("SELECT * FROM trades WHERE status = 'pending' ORDER BY fill_date, fill_time, id").all()
    .filter((o) => `${o.fill_date} ${o.fill_time}` <= nowStamp);
  if (!pending.length) return 0;

  // 約定予定時刻ごとにまとめて処理（売りを先に処理するのは executeOrders の中でやる）
  const groups = Map.groupBy(pending, (o) => `${o.fill_date} ${o.fill_time}`);
  let count = 0;
  for (const [stamp, orders] of groups) {
    const [date, time] = stamp.split(' ');
    const prices = {};
    for (const ticker of new Set(orders.map((o) => o.ticker))) {
      const p = await fetchOpenPrice(ticker, date, time);
      if (p != null) prices[ticker] = p;
    }
    // 価格がまだ出ていない銘柄は待つ。ただし約定日が終わっても出ないなら却下にする
    const dayOver = date < t.date;
    const ready = orders.filter((o) => prices[o.ticker] != null || dayOver);
    if (!ready.length) continue;

    const r = executeOrders({ cash: getCash(), holdings: getHoldings() }, ready, prices, NAMES);
    transaction(() => {
      setSetting('cash', r.cash);
      db.exec('DELETE FROM holdings');
      const insH = db.prepare('INSERT INTO holdings (ticker, name, shares, avg_cost) VALUES (?, ?, ?, ?)');
      for (const h of r.holdings) insH.run(h.ticker, h.name, h.shares, h.avg_cost);
      const upd = db.prepare(`UPDATE trades SET status = ?, price = ?, amount = ?, realized_pnl = ?, reject_reason = ?, filled_at = ?
        WHERE id = ? AND status = 'pending'`);
      for (const x of r.results) {
        const why = x.status === 'rejected' && prices[x.ticker] == null ? '約定日の価格データが取得できなかった' : x.reject_reason;
        upd.run(x.status, x.price, x.amount, x.realized_pnl, why, x.status === 'filled' ? stamp : null, x.id);
      }
    });
    count += r.results.length;
  }
  return count;
}

export function getPendingOrders() {
  return db.prepare("SELECT * FROM trades WHERE status = 'pending' ORDER BY fill_date, fill_time, id").all();
}
