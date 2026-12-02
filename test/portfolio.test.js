import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeOrders, valuate } from '../server/portfolio.js';

const prices = { '7203.T': 3000, '8306.T': 2000, '1321.T': 600 };

test('買い注文: 現金が減って保有が増える', () => {
  const r = executeOrders({ cash: 100000, holdings: [] }, [{ ticker: '7203.T', side: 'buy', shares: 10 }], prices);
  assert.equal(r.cash, 70000);
  assert.deepEqual(r.holdings.map((h) => [h.ticker, h.shares, h.avg_cost]), [['7203.T', 10, 3000]]);
  assert.equal(r.results[0].status, 'filled');
});

test('現金不足の買いは却下される', () => {
  const r = executeOrders({ cash: 5000, holdings: [] }, [{ ticker: '7203.T', side: 'buy', shares: 2 }], prices);
  assert.equal(r.cash, 5000);
  assert.equal(r.holdings.length, 0);
  assert.equal(r.results[0].status, 'rejected');
  assert.match(r.results[0].reject_reason, /現金不足/);
});

test('持っている以上は売れない（空売り禁止）', () => {
  const account = { cash: 0, holdings: [{ ticker: '7203.T', name: 'トヨタ', shares: 3, avg_cost: 2500 }] };
  const r = executeOrders(account, [{ ticker: '7203.T', side: 'sell', shares: 5 }], prices);
  assert.equal(r.results[0].status, 'rejected');
  assert.equal(r.holdings[0].shares, 3);
});

test('売却で確定損益が計算され、0株になったら保有から消える', () => {
  const account = { cash: 0, holdings: [{ ticker: '7203.T', name: 'トヨタ', shares: 3, avg_cost: 2500 }] };
  const r = executeOrders(account, [{ ticker: '7203.T', side: 'sell', shares: 3 }], prices);
  assert.equal(r.cash, 9000);
  assert.equal(r.results[0].realized_pnl, 1500);
  assert.equal(r.holdings.length, 0);
});

test('売りを先に処理するので、売却代金で買える', () => {
  const account = { cash: 0, holdings: [{ ticker: '7203.T', name: 'トヨタ', shares: 2, avg_cost: 3000 }] };
  const orders = [
    { ticker: '8306.T', side: 'buy', shares: 3 },
    { ticker: '7203.T', side: 'sell', shares: 2 },
  ];
  const r = executeOrders(account, orders, prices);
  assert.ok(r.results.every((x) => x.status === 'filled'));
  assert.equal(r.cash, 0);
});

test('買い増しで平均取得単価が更新される', () => {
  const account = { cash: 100000, holdings: [{ ticker: '7203.T', name: 'トヨタ', shares: 10, avg_cost: 2000 }] };
  const r = executeOrders(account, [{ ticker: '7203.T', side: 'buy', shares: 10 }], prices);
  assert.equal(r.holdings[0].shares, 20);
  assert.equal(r.holdings[0].avg_cost, 2500);
});

test('対象外の銘柄・不正な株数は却下', () => {
  const r = executeOrders({ cash: 100000, holdings: [] }, [
    { ticker: 'AAPL', side: 'buy', shares: 1 },
    { ticker: '7203.T', side: 'buy', shares: 1.5 },
    { ticker: '7203.T', side: 'buy', shares: 0 },
  ], prices);
  assert.ok(r.results.every((x) => x.status === 'rejected'));
  assert.equal(r.cash, 100000);
});

test('評価額の計算', () => {
  const v = valuate(10000, [{ ticker: '7203.T', name: 'トヨタ', shares: 10, avg_cost: 2500 }], prices);
  assert.equal(v.holdingsValue, 30000);
  assert.equal(v.total, 40000);
  assert.equal(v.rows[0].pnl, 5000);
});

test('1日の資産の動き: 値がない時間は前の値で埋める', async () => {
  const { intradayValue } = await import('../server/portfolio.js');
  const r = intradayValue(1000, [{ ticker: 'A', shares: 10 }, { ticker: 'B', shares: 1 }], {
    A: { prevClose: 100, bars: [{ time: '09:00', close: 110 }, { time: '09:05', close: 120 }] },
    B: { prevClose: 500, bars: [{ time: '09:05', close: 600 }] },
  });
  assert.equal(r.prevTotal, 1000 + 1000 + 500);
  assert.deepEqual(r.bars, [
    { time: '09:00', total: 1000 + 1100 + 500 }, // B はまだ値がないので前日終値
    { time: '09:05', total: 1000 + 1200 + 600 },
  ]);
});
