import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 本物の data/app.db を触らないよう、一時フォルダの DB を使う
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'demo-invest-test-'));
const { placeOrders } = await import('../server/orders.js');

const at = (s) => new Date(`${s}:00+09:00`);
const refPrices = { '7203.T': 3000, '1321.T': 600 };

test('大引け後の注文は、次の取引日の寄付まで約定待ちになる', async () => {
  const r = await placeOrders(
    [{ ticker: '7203.T', side: 'buy', shares: 3, reason: 'テスト' }],
    { cash: 100000, holdings: [], refPrices, now: at('2026-12-04T16:00') }, // 金曜の夕方
  );
  assert.equal(r.filledNow, false);
  assert.equal(r.cash, 100000); // まだお金は減らない
  assert.equal(r.holdings.length, 0);
  assert.equal(r.rows[0].status, 'pending');
  assert.equal(r.rows[0].fill_date, '2026-12-07'); // 月曜
  assert.equal(r.rows[0].fill_time, '09:00');
  assert.equal(r.rows[0].price, null);
});

test('昼休みの注文は、後場の寄付（12:30）まで約定待ち', async () => {
  const r = await placeOrders(
    [{ ticker: '1321.T', side: 'buy', shares: 10, reason: '' }],
    { cash: 100000, holdings: [], refPrices, now: at('2026-12-02T12:00') },
  );
  assert.deepEqual([r.rows[0].fill_date, r.rows[0].fill_time], ['2026-12-02', '12:30']);
});

test('時間外でも、明らかに無理な注文はその場で却下', async () => {
  const r = await placeOrders(
    [
      { ticker: '7203.T', side: 'buy', shares: 100, reason: '' }, // 30万円必要
      { ticker: '7203.T', side: 'sell', shares: 1, reason: '' },  // 持っていない
    ],
    { cash: 100000, holdings: [], refPrices, now: at('2026-12-04T16:00') },
  );
  assert.deepEqual(r.rows.map((x) => x.status), ['rejected', 'rejected']);
});
