// 「昨夜のアメリカ → 今日の日本」のつながりを計算する（DB や通信に依存しない純粋な関数なのでテストしやすい）
//
// アメリカの取引は日本時間の夜〜朝6時ごろ（夏は5時）に終わり、東京は9時に始まる。
// なので日本の取引日 D に影響するのは「D より前の、最後のアメリカの取引日」。
// 土日や、日本・アメリカどちらかだけの祝日があっても、このルールで自然に対応づけられる。

const pctChange = (from, to) => (from > 0 && Number.isFinite(to) ? ((to - from) / from) * 100 : null);

/** 日足 [{date, close}] → 前の日からの騰落率つき [{date, close, pct}]（最初の日は pct なし） */
export function withChange(bars) {
  const valid = bars.filter((b) => b.date && Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return valid.map((b, i) => ({ ...b, pct: i ? pctChange(valid[i - 1].close, b.close) : null }));
}

/**
 * 日本の各取引日に、その前の最後のアメリカの取引日を対応させる。
 * @param {{date:string, close:number}[]} jpBars  日本の日足
 * @param {{date:string, close:number}[]} usBars  アメリカの日足（日付はアメリカの取引日）
 * @returns {{date, usDate, usPct, jpPct}[]}  両方の騰落率がそろった日だけ
 */
export function pairNextDay(jpBars, usBars) {
  const us = withChange(usBars).filter((b) => b.pct != null);
  const out = [];
  let j = -1; // us[j] が「D より前の最後のアメリカの取引日」
  for (const jp of withChange(jpBars)) {
    if (jp.pct == null) continue;
    while (j + 1 < us.length && us[j + 1].date < jp.date) j++;
    if (j < 0) continue;
    // アメリカのデータが途切れていて、何日も前の値を対応させてしまうのを防ぐ（連休でも最大5日）
    if ((Date.parse(jp.date) - Date.parse(us[j].date)) / 864e5 > 5) continue;
    out.push({ date: jp.date, usDate: us[j].date, usPct: round(us[j].pct), jpPct: round(jp.pct) });
  }
  return out;
}

const round = (n) => Math.round(n * 100) / 100;
const sign = (n) => (n > 0 ? 1 : n < 0 ? -1 : 0);

/**
 * 「同じ向きに動いた割合」。big は米国が ±bigMove% 以上動いた日だけで数えたもの。
 * 動かなかった日（0%）はどちら向きとも言えないので数えない。
 */
export function linkStats(pairs, bigMove = 1) {
  const rate = (list) => {
    const counted = list.filter((p) => sign(p.usPct) !== 0 && sign(p.jpPct) !== 0);
    if (!counted.length) return { count: 0, sameRate: null };
    const same = counted.filter((p) => sign(p.usPct) === sign(p.jpPct)).length;
    return { count: counted.length, sameRate: round((same / counted.length) * 100) };
  };
  return { ...rate(pairs), big: { threshold: bigMove, ...rate(pairs.filter((p) => Math.abs(p.usPct) >= bigMove)) } };
}

/**
 * 値動き比較グラフ用：日本の各取引日に「その朝までのアメリカの最新の終値」を並べ、最初の日を100にそろえる。
 * @returns {{date, jp, us}[]}
 */
export function indexTogether(jpBars, usBars) {
  const us = withChange(usBars);
  const rows = [];
  let j = -1;
  for (const jp of withChange(jpBars)) {
    while (j + 1 < us.length && us[j + 1].date < jp.date) j++;
    if (j >= 0) rows.push({ date: jp.date, jp: jp.close, us: us[j].close });
  }
  if (!rows.length) return [];
  const [b] = rows;
  return rows.map((r) => ({ date: r.date, jp: round((r.jp / b.jp) * 100), us: round((r.us / b.us) * 100) }));
}
