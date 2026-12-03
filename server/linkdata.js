// 米国株・AI株と日本株の「つながり」データを集める（画面と Claude の両方で使う）
// 計算そのものは uslink.js（テストあり）。ここは Yahoo Finance からの取得とまとめ役。
import { fetchQuotes, fetchDailyHistory } from './market.js';
import { finalizedCloses } from './forecast.js';
import { US_INDEXES, AI_THEMES } from './nikkei225.js';
import { pairNextDay, linkStats, indexTogether } from './uslink.js';

export const LINK_DAYS = 60; // 「同じ向きに動いた割合」を数える日数

// 外部 API を叩きすぎないよう、日足は30分・価格は60秒キャッシュする
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}
let lastQuotes = {}; // 最後に取得できた価格（通信エラー時の予備）

/**
 * @param {{date, close}[]} nikkei  日経平均の日足（61日分以上あると60日分数えられる）
 */
export async function buildUsLink(nikkei, now = new Date()) {
  // 1銘柄取れなくても他は表示する
  const hist = (symbol) => cached(`d:${symbol}`, 30 * 60_000, () => fetchDailyHistory(symbol, 130)).catch((e) => {
    console.error(`${symbol} の日足を取得できませんでした:`, e.message);
    return null;
  });
  const usSymbols = [...new Set([...US_INDEXES.map((u) => u.symbol), ...AI_THEMES.map((t) => t.leader)])];
  const jpTickers = AI_THEMES.flatMap((t) => t.jp.map((j) => j.ticker));
  const quoteSymbols = [...AI_THEMES.flatMap((t) => t.us.map((u) => u.symbol)), ...jpTickers];
  const [usHist, jpHist, quotes] = await Promise.all([
    Promise.all(usSymbols.map(async (s) => [s, await hist(s)])).then(Object.fromEntries),
    Promise.all(jpTickers.map(async (t) => [t, await hist(t)])).then(Object.fromEntries),
    cached(`q:${quoteSymbols.join(',')}`, 60_000, () => fetchQuotes(quoteSymbols)).catch(() => lastQuotes),
  ]);
  lastQuotes = { ...lastQuotes, ...quotes };

  // 割合は「確定した終値」だけで数える（取引時間中の途中の値は入れない）
  const link = (jpBars, usBars) => {
    if (!jpBars || !usBars) return null;
    const all = pairNextDay(jpBars, usBars);
    const finalDates = new Set(finalizedCloses(jpBars, now).map((b) => b.date));
    const recent = all.filter((p) => finalDates.has(p.date)).slice(-LINK_DAYS);
    return { latest: all.at(-1) ?? null, latestFinal: finalDates.has(all.at(-1)?.date), pairs: recent, stats: linkStats(recent) };
  };
  const quote = (s) => quotes[s] && { price: quotes[s].regularMarketPrice, changePct: quotes[s].regularMarketChangePercent };
  const nameOf = (s) => US_INDEXES.find((u) => u.symbol === s)?.name ?? AI_THEMES.flatMap((t) => t.us).find((u) => u.symbol === s)?.name ?? s;

  return {
    days: LINK_DAYS,
    indexes: US_INDEXES.map((u) => ({ ...u, ...link(nikkei, usHist[u.symbol]) })),
    compare: usHist['^GSPC'] ? indexTogether(nikkei.slice(-120), usHist['^GSPC']) : [],
    themes: AI_THEMES.map((t) => ({
      ...t,
      us: t.us.map((u) => ({ ...u, ...quote(u.symbol) })),
      leader: { symbol: t.leader, name: nameOf(t.leader) },
      jp: t.jp.map((j) => {
        const l = link(jpHist[j.ticker], usHist[t.leader]);
        return { ...j, ...quote(j.ticker), latest: l?.latest ?? null, stats: l?.stats ?? null };
      }),
    })),
  };
}

/** Claude に渡す用に、統計の要点だけにまとめる（グラフ用の毎日のデータは省く） */
export function linkForClaude(d) {
  const rates = (s) => ({ sameRate: s?.sameRate ?? null, days: s?.count ?? 0, bigMoveSameRate: s?.big.sameRate ?? null, bigMoveDays: s?.big.count ?? 0 });
  return {
    days: d.days,
    indexes: d.indexes.filter((i) => i.stats).map((i) => ({
      name: i.name,
      latest: i.latest && { usDate: i.latest.usDate, usPct: i.latest.usPct, jpDate: i.latest.date, nikkeiPct: i.latest.jpPct, final: i.latestFinal },
      ...rates(i.stats),
    })),
    aiLinks: d.themes.flatMap((t) => t.jp.filter((j) => j.stats).map((j) => ({
      theme: t.name, leader: t.leader.name, jp: j.name,
      latest: j.latest && { usDate: j.latest.usDate, leaderPct: j.latest.usPct, jpDate: j.latest.date, jpPct: j.latest.jpPct },
      ...rates(j.stats),
    }))),
  };
}
