// 日経平均予測の答え合わせ（DB に依存しない純粋な関数なのでテストしやすい）
import { jst, MARKET_CLOSE_MIN } from './time.js';

/** 'YYYY-MM-DD' の次の平日を n 個返す（祝日は考慮しない＝あくまで目安） */
export function nextWeekdays(fromDate, n) {
  const out = [];
  const d = new Date(`${fromDate}T00:00:00Z`);
  while (out.length < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * 予測と実際の終値を突き合わせる。
 * @param {Array<{made_on, base_price, direction, reason, points:[{close,low,high}]}>} forecasts
 * @param {Array<{date, close}>} history  日経平均の日足（古い順）
 * @param {Date} now
 */
export function evaluateForecasts(forecasts, history, now = new Date()) {
  const t = jst(now);
  // 今日の足は大引け（＋少し余裕）を過ぎるまで確定していない
  const isFinal = (date) => date < t.date || (date === t.date && t.minutes >= MARKET_CLOSE_MIN + 15);
  const finalBars = history.filter((b) => isFinal(b.date));

  return forecasts.map((f) => {
    // 予測した日より後の取引日を順番に当てはめる
    const after = finalBars.filter((b) => b.date > f.made_on);
    const lastKnown = after.at(-1)?.date ?? (finalBars.filter((b) => b.date <= f.made_on).at(-1)?.date ?? f.made_on);
    const projected = nextWeekdays(lastKnown > f.made_on ? lastKnown : f.made_on, f.points.length);
    let p = 0;
    const points = f.points.map((pt, i) => {
      const bar = after[i];
      const date = bar ? bar.date : projected[p++];
      const actual = bar ? bar.close : null;
      return {
        offset: i + 1,
        date,
        estimatedDate: !bar,
        predicted: pt.close,
        low: pt.low,
        high: pt.high,
        actual,
        error: actual != null ? actual - pt.close : null,
        inRange: actual != null ? actual >= pt.low && actual <= pt.high : null,
      };
    });
    return { ...f, points };
  });
}

/** 翌営業日（1日先）予測の成績 */
export function forecastStats(evaluated) {
  const done = evaluated
    .map((f) => ({ f, p: f.points[0] }))
    .filter(({ p }) => p && p.actual != null);
  if (!done.length) return { count: 0 };

  const dirOf = (from, to) => (to > from ? 1 : to < from ? -1 : 0);
  let hit = 0, inRange = 0, absErr = 0, absErrPct = 0;
  for (const { f, p } of done) {
    // 方向: 予測した時点の価格から見て、予測と実際が同じ向きに動いたか
    if (dirOf(f.base_price, p.predicted) === dirOf(f.base_price, p.actual)) hit++;
    if (p.inRange) inRange++;
    absErr += Math.abs(p.error);
    absErrPct += Math.abs(p.error) / p.actual * 100;
  }
  return {
    count: done.length,
    directionHitRate: (hit / done.length) * 100,
    inRangeRate: (inRange / done.length) * 100,
    meanAbsError: absErr / done.length,
    meanAbsErrorPct: absErrPct / done.length,
  };
}
