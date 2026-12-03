import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const state = {
  total: 100000, initialCash: 100000, benchmark: 100000, cash: 100000,
  rows: [], world: [], snapshots: [{ date: '2026-12-01', total: 100000 }],
  canRun: { ok: true }, job: {},
};
const responses = {
  '/api/state': state,
  '/api/reports/latest': { date: '2026-12-01', strategy: 'レポートを表示' },
  '/api/forecast': {
    history: [], stats: { byHorizon: [] },
    forecasts: [{ made_on: '2026-12-01', reason: '予測の根拠を表示', points: [{ date: '2026-12-02', predicted: 60000 }] }],
  },
  '/api/intraday': { nikkei: { bars: [] } },
  '/api/nikkei-history': [],
  '/api/news': {
    news: { created_at: '2026-12-04T00:00:00Z', headline: '今週は雇用統計に注目', events: [
      { date: '2026-12-05', time: '22:30', kind: '予定', category: '経済指標', title: '米・雇用統計', impact: '円安に', affects: ['ドル円'], direction: '結果しだい', importance: 3, url: 'https://example.com' },
    ] },
    job: { running: false },
  },
};

for (const [name, charts] of [
  ['Chart.js が読み込めない', {}],
  ['グラフの生成に失敗する', { Chart: class { static defaults = { font: {} }; constructor() { throw new Error('chart failed'); } } }],
]) {
  test(`${name}ときもホームの操作・レポート・予測表を表示する`, async () => {
    const elements = new Map();
    const element = (selector) => {
      if (!elements.has(selector)) elements.set(selector, { parentElement: {}, addEventListener() {} });
      return elements.get(selector);
    };
    const context = {
      ...charts,
      document: { querySelector: element, querySelectorAll: () => [], body: {}, documentElement: {} },
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      matchMedia: () => ({ addEventListener() {} }),
      fetch: async (url) => ({ ok: true, json: async () => responses[url] }),
      console: { error() {} },
    };
    await vm.runInNewContext(script, context);
    await new Promise(setImmediate);
    assert.match(element('#heroTotal').innerHTML, /100,000/);
    assert.match(element('#latestReport').innerHTML, /レポートを表示/);
    assert.match(element('#fcLatest').innerHTML, /予測の根拠を表示/);
    assert.equal(element('#runBtn').disabled, false);
    assert.equal(element('#chartWarn').hidden, false);
    assert.match(element('#nwHomeRows').innerHTML, /米・雇用統計/);
  });
}
