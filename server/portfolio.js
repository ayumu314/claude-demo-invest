// 売買ルールと資産計算（DB に依存しない純粋な関数なのでテストしやすい）

/**
 * 注文を検証して約定させる。
 * ルール:
 *  - 1株単位（整数）で売買OK（単元未満株ルール）
 *  - 手数料0円、税金は考えない
 *  - 空売り・信用取引なし（持っている株しか売れない、現金以上は買えない）
 *  - 売りを先に処理して、その売却代金で買えるようにする
 *
 * @param {{cash:number, holdings:Array<{ticker,name,shares,avg_cost}>}} account
 * @param {Array<{ticker,side,shares,reason}>} orders
 * @param {Record<string, number>} prices  取引可能な銘柄の現在値
 * @param {Record<string, string>} names    銘柄名
 * @returns {{cash:number, holdings:Array, results:Array}}
 */
export function executeOrders(account, orders, prices, names = {}) {
  let cash = account.cash;
  const holdings = new Map(account.holdings.map((h) => [h.ticker, { ...h }]));
  const results = [];

  const sorted = [...orders].sort((a, b) => (a.side === 'sell' ? 0 : 1) - (b.side === 'sell' ? 0 : 1));

  for (const o of sorted) {
    const base = {
      id: o.id, // 予約注文を約定させるときに、どの行かを覚えておく
      ticker: o.ticker,
      name: names[o.ticker] ?? o.ticker,
      side: o.side,
      shares: o.shares,
      reason: o.reason ?? '',
      price: prices[o.ticker] ?? null,
      amount: null,
      realized_pnl: null,
    };
    const reject = (why) => results.push({ ...base, status: 'rejected', reject_reason: why });

    if (o.side !== 'buy' && o.side !== 'sell') { reject('side は buy か sell のみ'); continue; }
    if (!Number.isInteger(o.shares) || o.shares < 1) { reject('株数は1以上の整数で指定'); continue; }
    const price = prices[o.ticker];
    if (price == null) { reject('取引対象外の銘柄、または価格が取得できなかった'); continue; }

    const amount = Math.round(price * o.shares);

    if (o.side === 'buy') {
      if (amount > cash) { reject(`現金不足（必要 ${amount.toLocaleString()}円 / 残高 ${Math.floor(cash).toLocaleString()}円）`); continue; }
      cash -= amount;
      const h = holdings.get(o.ticker);
      if (h) {
        h.avg_cost = (h.avg_cost * h.shares + price * o.shares) / (h.shares + o.shares);
        h.shares += o.shares;
      } else {
        holdings.set(o.ticker, { ticker: o.ticker, name: base.name, shares: o.shares, avg_cost: price });
      }
      results.push({ ...base, amount, status: 'filled', reject_reason: null });
    } else {
      const h = holdings.get(o.ticker);
      if (!h || h.shares < o.shares) { reject(`保有株数が足りない（保有 ${h?.shares ?? 0}株）`); continue; }
      cash += amount;
      const realized = Math.round((price - h.avg_cost) * o.shares);
      h.shares -= o.shares;
      if (h.shares === 0) holdings.delete(o.ticker);
      results.push({ ...base, amount, realized_pnl: realized, status: 'filled', reject_reason: null });
    }
  }

  return { cash, holdings: [...holdings.values()], results };
}

/** 保有銘柄を現在値で評価する */
export function valuate(cash, holdings, prices) {
  const rows = holdings.map((h) => {
    const price = prices[h.ticker] ?? h.avg_cost; // 価格が取れなければ取得単価で仮評価
    const value = Math.round(price * h.shares);
    const cost = Math.round(h.avg_cost * h.shares);
    return { ...h, price, value, cost, pnl: value - cost, pnlPct: cost ? ((value - cost) / cost) * 100 : 0 };
  });
  const holdingsValue = rows.reduce((s, r) => s + r.value, 0);
  return { cash: Math.round(cash), holdingsValue, total: Math.round(cash) + holdingsValue, rows };
}

/**
 * 1日の中での総資産の動き（5分ごと）を計算する。
 * ※今の保有株数でその日1日持っていたと仮定する（売買は大引け後に押す前提）
 * @param {number} cash
 * @param {Array<{ticker, shares}>} holdings
 * @param {Record<string, {prevClose:number, bars:[{time, close}]}>} series  銘柄ごとの5分足
 * @returns {{ prevTotal:number, bars:[{time, total}] }}
 */
export function intradayValue(cash, holdings, series) {
  const prevTotal = Math.round(cash + holdings.reduce((s, h) => s + h.shares * (series[h.ticker]?.prevClose ?? 0), 0));
  const times = [...new Set(holdings.flatMap((h) => (series[h.ticker]?.bars ?? []).map((b) => b.time)))].sort();
  // まだ値がついていない銘柄は前日の終値、値がついたらその後は最新の値を使う（前の値で埋める）
  const last = Object.fromEntries(holdings.map((h) => [h.ticker, series[h.ticker]?.prevClose ?? 0]));
  const maps = Object.fromEntries(holdings.map((h) => [h.ticker, new Map((series[h.ticker]?.bars ?? []).map((b) => [b.time, b.close]))]));
  const bars = times.map((time) => {
    for (const h of holdings) {
      const v = maps[h.ticker].get(time);
      if (v != null) last[h.ticker] = v;
    }
    return { time, total: Math.round(cash + holdings.reduce((s, h) => s + h.shares * last[h.ticker], 0)) };
  });
  return { prevTotal, bars };
}
