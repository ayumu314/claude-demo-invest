import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withChange, pairNextDay, linkStats, indexTogether } from '../server/uslink.js';

const bars = (list) => list.map(([date, close]) => ({ date, close }));

test('騰落率は前の取引日との比較で、壊れた値は除く', () => {
  const r = withChange(bars([['2026-12-02', 110], ['2026-12-01', 100], ['2026-12-03', null], ['2026-12-04', 99]]));
  assert.deepEqual(r.map((b) => b.date), ['2026-12-01', '2026-12-02', '2026-12-04']);
  assert.equal(r[0].pct, null);
  assert.equal(Math.round(r[1].pct), 10);
  assert.equal(Math.round(r[2].pct), -10);
});

test('日本の月曜は、アメリカの金曜と対応する（週末をまたぐ）', () => {
  const us = bars([['2026-11-26', 100], ['2026-11-27', 102]]); // 木・金
  const jp = bars([['2026-11-27', 1000], ['2026-11-30', 990]]); // 金・月
  assert.deepEqual(pairNextDay(jp, us), [{ date: '2026-11-30', usDate: '2026-11-27', usPct: 2, jpPct: -1 }]);
});

test('同じ日付のアメリカは「その日の夜」なので、日本のその日には対応させない', () => {
  const us = bars([['2026-12-01', 100], ['2026-12-02', 101], ['2026-12-03', 90]]);
  const jp = bars([['2026-12-02', 1000], ['2026-12-03', 1010]]);
  const [p] = pairNextDay(jp, us);
  assert.equal(p.usDate, '2026-12-02');
});

test('アメリカだけの祝日は、その前のアメリカの取引日と対応する', () => {
  // 11/26（木）は米国の感謝祭で休み
  const us = bars([['2026-11-24', 100], ['2026-11-25', 101], ['2026-11-27', 99]]);
  const jp = bars([['2026-11-26', 1000], ['2026-11-27', 1010]]);
  const p = pairNextDay(jp, us);
  assert.deepEqual(p.map((x) => [x.date, x.usDate]), [['2026-11-27', '2026-11-25']]);
});

test('日本だけの祝日は、その日をとばして次の日本の取引日で比べる', () => {
  // 11/23（月）は日本の祝日
  const us = bars([['2026-11-19', 100], ['2026-11-20', 101], ['2026-11-23', 103]]);
  const jp = bars([['2026-11-20', 1000], ['2026-11-24', 1020]]);
  const [p] = pairNextDay(jp, us);
  assert.equal(p.usDate, '2026-11-23'); // 直前のアメリカ（月曜の夜）
  assert.equal(p.jpPct, 2);
});

test('アメリカのデータが途切れていたら、古い値で対応させない', () => {
  const us = bars([['2026-11-01', 100], ['2026-11-02', 101]]);
  const jp = bars([['2026-11-30', 1000], ['2026-12-01', 1010]]);
  assert.deepEqual(pairNextDay(jp, us), []);
});

test('同じ向きに動いた割合（0%の日は数えない）と、大きく動いた日だけの割合', () => {
  const s = linkStats([
    { usPct: 1.5, jpPct: 0.8 },  // 同じ・大
    { usPct: -2, jpPct: 0.3 },   // 逆・大
    { usPct: 0.2, jpPct: 0.1 },  // 同じ
    { usPct: -0.4, jpPct: -0.2 },// 同じ
    { usPct: 0, jpPct: 1 },      // 数えない
  ]);
  assert.equal(s.count, 4);
  assert.equal(s.sameRate, 75);
  assert.equal(s.big.count, 2);
  assert.equal(s.big.sameRate, 50);
  assert.deepEqual(linkStats([]), { count: 0, sameRate: null, big: { threshold: 1, count: 0, sameRate: null } });
});

test('値動き比較は、最初の日を100にそろえる', () => {
  const us = bars([['2026-11-30', 200], ['2026-12-01', 210]]);
  const jp = bars([['2026-12-01', 1000], ['2026-12-02', 1100]]);
  assert.deepEqual(indexTogether(jp, us), [
    { date: '2026-12-01', jp: 100, us: 100 },
    { date: '2026-12-02', jp: 110, us: 105 },
  ]);
});
