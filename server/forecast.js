// 日経平均予測の答え合わせ（DB に依存しない純粋な関数なのでテストしやすい）
import { nextTradingDay } from './calendar.js';
import { jst, MARKET_CLOSE_MIN } from './time.js';

/** 保存済みの対象日は維持し、旧形式の予測だけ営業日カレンダーで補う。 */
export function withTargetDates(madeOn, points) {
  let date = madeOn;
  return points.map((point) => {
    date = point.date ?? nextTradingDay(date);
    return { ...point, date };
  });
}

export function finalizedCloses(history, now = new Date()) {
  const t = jst(now);
  return history.filter(({ date, close }) => Number.isFinite(close) && close > 0 &&
    (date < t.date || (date === t.date && t.minutes >= MARKET_CLOSE_MIN + 15)));
}

/** 保存した対象日と一致する終値でのみ答え合わせする。 */
export function evaluateForecasts(forecasts, history, now = new Date()) {
  const closes = new Map(finalizedCloses(history, now).map(({ date, close }) => [date, close]));
  return forecasts.map((f) => {
    const points = withTargetDates(f.made_on, f.points).map((pt, i) => {
      const actual = closes.get(pt.date) ?? null;
      return {
        offset: i + 1,
        date: pt.date,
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

/** 指定した営業日数先の予測成績。 */
export function forecastStats(evaluated, offset = 1) {
  const done = evaluated
    .map((f) => ({ f, p: f.points[offset - 1] }))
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
