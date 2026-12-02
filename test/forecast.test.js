import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateForecasts, forecastStats, nextWeekdays } from '../server/forecast.js';

const pts = (arr) => arr.map((c) => ({ close: c, low: c - 500, high: c + 500 }));
// 2026-12-04(金) 18:00 JST 時点
const now = new Date('2026-12-04T09:00:00Z');

test('nextWeekdays は土日を飛ばす', () => {
  assert.deepEqual(nextWeekdays('2026-12-04', 3), ['2026-12-07', '2026-12-08', '2026-12-09']);
});

test('予測の後の取引日の終値と突き合わせる', () => {
  const history = [
    { date: '2026-12-01', close: 60000 },
    { date: '2026-12-02', close: 60300 },
    { date: '2026-12-03', close: 59000 },
    { date: '2026-12-04', close: 59500 },
  ];
  const [f] = evaluateForecasts([{ made_on: '2026-12-01', base_price: 60000, points: pts([60200, 60400, 60600, 60800, 61000]) }], history, now);
  assert.equal(f.points[0].date, '2026-12-02');
  assert.equal(f.points[0].actual, 60300);
  assert.equal(f.points[0].error, 100);
  assert.equal(f.points[0].inRange, true);
  assert.equal(f.points[1].inRange, false); // 59000 は 59900〜60900 の外
  // 4本目以降はまだ未来なので、平日で日付を見積もる
  assert.equal(f.points[3].actual, null);
  assert.equal(f.points[3].date, '2026-12-07');
  assert.equal(f.points[3].estimatedDate, true);
});

test('今日の足は大引け前なら確定扱いしない', () => {
  const history = [{ date: '2026-12-01', close: 60000 }, { date: '2026-12-02', close: 60300 }];
  const duringMarket = new Date('2026-12-02T02:00:00Z'); // 11:00 JST
  const [f] = evaluateForecasts([{ made_on: '2026-12-01', base_price: 60000, points: pts([60200]) }], history, duringMarket);
  assert.equal(f.points[0].actual, null);
});

test('成績: 方向的中率・レンジ内率・平均誤差', () => {
  const history = [
    { date: '2026-12-01', close: 60000 },
    { date: '2026-12-02', close: 60300 },
    { date: '2026-12-03', close: 59000 },
  ];
  const ev = evaluateForecasts([
    { made_on: '2026-12-01', base_price: 60000, points: pts([60200]) }, // 上昇予測→実際上昇 ○, 誤差100
    { made_on: '2026-12-02', base_price: 60300, points: pts([60500]) }, // 上昇予測→実際下落 ×, 誤差-1500
  ], history, now);
  const s = forecastStats(ev);
  assert.equal(s.count, 2);
  assert.equal(s.directionHitRate, 50);
  assert.equal(s.inRangeRate, 50);
  assert.equal(s.meanAbsError, 800);
});
