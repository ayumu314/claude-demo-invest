import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// news.js は db.js を読み込むので、本物の DB を触らないよう一時フォルダを使う
const dir = mkdtempSync(path.join(tmpdir(), 'demo-invest-news-'));
process.env.DATA_DIR = dir;
const { cleanEvents, newsForClaude, newsForRun, latestNews, markSeen } = await import('../server/news.js');
const { db } = await import('../server/db.js');
test.after(() => rmSync(dir, { recursive: true, force: true }));

const base = {
  kind: '予定', category: '経済指標', title: '米・雇用統計', what: '11月分', impact: '強いと円安',
  affects: ['日経平均', 'ドル円'], direction: '結果しだい', importance: 3, url: 'https://example.com/a',
};
const today = '2026-12-04';

test('出典 URL がない・日付がおかしい・範囲外の出来事は捨てる', () => {
  const out = cleanEvents([
    { ...base, date: '2026-12-05' },
    { ...base, date: '2026-12-05', title: 'URLなし', url: '' },
    { ...base, date: '2026-12-05', title: 'httpでない', url: 'javascript:alert(1)' },
    { ...base, date: '12/5', title: '形が違う' },
    { ...base, date: '2026-11-26', title: '8日前' },
    { ...base, date: '2026-12-12', title: '8日後' },
    { ...base, date: '2026-11-27', title: 'ちょうど7日前' },
    { ...base, date: '2026-12-11', title: 'ちょうど7日後' },
  ], today);
  assert.deepEqual(out.map((e) => e.title), ['ちょうど7日前', '米・雇用統計', 'ちょうど7日後']);
});

test('同じ日・同じ見出しは1件にまとめる', () => {
  const out = cleanEvents([{ ...base, date: '2026-12-05' }, { ...base, date: '2026-12-05', title: ' 米・雇用統計 ' }], today);
  assert.equal(out.length, 1);
});

test('日付と時刻の順に並べ、時刻なしはその日の最後にする', () => {
  const out = cleanEvents([
    { ...base, date: '2026-12-05', title: 'C', time: '' },
    { ...base, date: '2026-12-05', title: 'B', time: '22:30' },
    { ...base, date: '2026-12-05', title: 'A', time: '8:50' },
    { ...base, date: '2026-12-01', title: '過去', kind: '起きた' },
  ], today);
  assert.deepEqual(out.map((e) => e.title), ['過去', 'A', 'B', 'C']);
  assert.equal(out[1].time, '08:50');
});

test('予定・起きたは日付に合わせて直し、おかしな値は安全な値にする', () => {
  const [past, future] = cleanEvents([
    { ...base, date: '2026-12-02', title: '過去なのに予定', kind: '予定', importance: 9, direction: '大暴落', category: '謎' },
    { ...base, date: '2026-12-08', title: '未来なのに起きた', kind: '起きた', importance: 0, affects: 'x' },
  ], today);
  assert.equal(past.kind, '起きた');
  assert.equal(past.importance, 3);
  assert.equal(past.direction, '結果しだい');
  assert.equal(past.category, 'その他');
  assert.equal(future.kind, '予定');
  assert.equal(future.importance, 1);
  assert.deepEqual(future.affects, []);
});

test('Claude に渡す形には出典 URL などの細かい項目を入れない', () => {
  const out = newsForClaude({ created_at: 'x', headline: 'h', events: cleanEvents([{ ...base, date: '2026-12-05' }], today) });
  assert.equal(out.headline, 'h');
  assert.equal(out.events[0].url, undefined);
  assert.equal(out.events[0].title, '米・雇用統計');
  assert.equal(newsForClaude(null), null);
});

test('毎日の判断：3時間以内に更新したニュースがあれば、Claude に調べ直させずにそれを使う', async () => {
  const events = cleanEvents([{ ...base, date: today }], today);
  db.prepare('INSERT INTO news_briefs (created_at, headline, events_json) VALUES (?, ?, ?)')
    .run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), '1時間前のまとめ', JSON.stringify(events));
  const logs = [];
  const news = await newsForRun((m) => logs.push(m));
  assert.equal(news.headline, '1時間前のまとめ');
  assert.equal(news.events[0].title, '米・雇用統計');
  assert.deepEqual(logs, ['📰 今週の出来事は最近更新したものを使います']);
  assert.equal(latestNews().id, news.id);
});

test('済み・NEW：URL か日付＋見出しが同じなら同じニュースとみなし、前回なかったものだけ NEW にする', () => {
  const save = (events) => db.prepare('INSERT INTO news_briefs (created_at, headline, events_json) VALUES (?, ?, ?)')
    .run(new Date().toISOString(), 'h', JSON.stringify(cleanEvents(events, today)));
  save([
    { ...base, date: '2026-12-05', title: 'A', url: 'https://example.com/a' },
    { ...base, date: '2026-12-06', title: 'B', url: 'https://example.com/b' },
  ]);
  markSeen({ url: 'https://example.com/a', date: '2026-12-05', title: 'A' });
  save([
    { ...base, date: '2026-12-05', title: 'A（見出しを書き直し）', url: 'https://example.com/a' }, // URL が同じ
    { ...base, date: '2026-12-06', title: 'B', url: 'https://example.com/b2' },                 // 日付＋見出しが同じ
    { ...base, date: '2026-12-07', title: 'C', url: 'https://example.com/c' },                  // 新しい
  ]);
  const by = Object.fromEntries(latestNews().events.map((e) => [e.title[0], e]));
  assert.deepEqual([by.A.seen, by.A.isNew], [true, false]);
  assert.deepEqual([by.B.seen, by.B.isNew], [false, false]);
  assert.deepEqual([by.C.seen, by.C.isNew], [false, true]);

  markSeen(by.C);
  assert.deepEqual([latestNews().events[2].seen, latestNews().events[2].isNew], [true, false]);
  markSeen(by.C, false);
  assert.equal(latestNews().events[2].seen, false);
  assert.equal(markSeen({}), false);
});
