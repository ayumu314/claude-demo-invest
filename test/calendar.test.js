import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTradingDay, nextTradingDay, prevTradingDay, sessionPhase, fillTimeFor } from '../server/calendar.js';

// JST の日時を Date にする
const at = (s) => new Date(`${s}:00+09:00`);

test('2026年の祝日（振替休日・国民の休日を含む）は休場', () => {
  for (const d of [
    '2026-01-01', '2026-01-02', '2026-01-12', // 元日・年始・成人の日
    '2026-02-11', '2026-02-23', '2026-03-20', // 建国記念の日・天皇誕生日・春分の日
    '2026-05-04', '2026-05-05', '2026-05-06', // 5/3が日曜なので5/6が振替休日
    '2026-07-20', '2026-09-21', '2026-09-22', '2026-09-23', // 海の日・敬老の日・国民の休日・秋分の日
    '2026-11-03', '2026-11-23', '2026-12-31',
  ]) assert.equal(isTradingDay(d), false, d);
});

test('普通の平日は取引日、土日は休み', () => {
  assert.equal(isTradingDay('2026-12-01'), true);
  assert.equal(isTradingDay('2026-12-05'), false); // 土曜
  assert.equal(isTradingDay('2026-12-06'), false); // 日曜
});

test('次の取引日・前の取引日', () => {
  assert.equal(nextTradingDay('2026-12-04'), '2026-12-07');   // 金→月
  assert.equal(nextTradingDay('2026-12-30'), '2027-01-04');   // 大納会→大発会
  assert.equal(prevTradingDay('2026-09-24'), '2026-09-18');   // シルバーウィーク明け
});

test('市場の状態', () => {
  assert.equal(sessionPhase(at('2026-12-02T08:59')), 'pre');
  assert.equal(sessionPhase(at('2026-12-02T10:00')), 'open');
  assert.equal(sessionPhase(at('2026-12-02T12:00')), 'lunch');
  assert.equal(sessionPhase(at('2026-12-02T15:29')), 'open');
  assert.equal(sessionPhase(at('2026-12-02T15:30')), 'closed');
  assert.equal(sessionPhase(at('2026-12-05T10:00')), 'holiday');
});

test('約定のタイミング', () => {
  assert.equal(fillTimeFor(at('2026-12-02T10:00')), null);                             // すぐ約定
  assert.deepEqual(fillTimeFor(at('2026-12-02T12:00')), { date: '2026-12-02', time: '12:30' }); // 後場寄り
  assert.deepEqual(fillTimeFor(at('2026-12-04T16:00')), { date: '2026-12-07', time: '09:00' }); // 金曜夕方→月曜寄り
  assert.deepEqual(fillTimeFor(at('2026-12-05T10:00')), { date: '2026-12-07', time: '09:00' }); // 土曜→月曜寄り
});
