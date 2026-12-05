// 「今週の出来事」：日経平均や米国株を動かしそうな前後1週間の予定とニュースを Claude に調べてもらう
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db, transaction } from './db.js';
import { askClaude, buildPrompt, NEWS_SCHEMA, NEWS_CATEGORIES } from './claude.js';
import { addDays } from './calendar.js';
import { jst } from './time.js';

const TEMPLATE = readFileSync(fileURLToPath(new URL('./news-prompt.md', import.meta.url)), 'utf8');
export const NEWS_RANGE_DAYS = 7;
const FRESH_MS = 3 * 60 * 60 * 1000; // 毎日の判断の前に、3時間以内に更新済みなら調べ直さない

// 実行中のニュース更新の状態（画面がポーリングして進み具合を表示する）
export const newsJob = { running: false, stage: '', logs: [], error: null, startedAt: null, finishedAt: null };
let current = null; // 実行中の Promise（二重に動かさない）

/**
 * Claude の回答を確かめて、画面に出せるものだけを残す。
 * 出典 URL がない・日付がおかしい・範囲外・重複しているものは捨てる。
 */
export function cleanEvents(events, today) {
  const from = addDays(today, -NEWS_RANGE_DAYS);
  const to = addDays(today, NEWS_RANGE_DAYS);
  const seen = new Set();
  const out = [];
  for (const e of events ?? []) {
    if (!/^https?:\/\/\S+$/.test(e?.url ?? '')) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date ?? '') || e.date < from || e.date > to) continue;
    if (!e.title?.trim()) continue;
    const key = `${e.date}|${e.title.trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      date: e.date,
      time: /^\d{1,2}:\d{2}$/.test(e.time ?? '') ? e.time.padStart(5, '0') : '',
      // 日付が今日より後なのに「起きた」、前なのに「予定」になっていたら、日付に合わせる
      kind: e.date > today ? '予定' : e.date < today ? '起きた' : (e.kind === '起きた' ? '起きた' : '予定'),
      category: NEWS_CATEGORIES.includes(e.category) ? e.category : 'その他',
      title: e.title.trim(),
      what: e.what ?? '',
      impact: e.impact ?? '',
      affects: Array.isArray(e.affects) ? e.affects.filter((a) => typeof a === 'string' && a.trim()).slice(0, 5) : [],
      direction: ['上がりやすい', '下がりやすい', '結果しだい'].includes(e.direction) ? e.direction : '結果しだい',
      importance: Math.min(3, Math.max(1, Math.round(Number(e.importance) || 1))),
      url: e.url,
    });
  }
  return sortEvents(out);
}

/** 日付と時刻の順（古い → 新しい） */
export function sortEvents(events) {
  return [...events].sort((a, b) => `${a.date} ${a.time || '99:99'}`.localeCompare(`${b.date} ${b.time || '99:99'}`));
}

/**
 * 同じニュースかを見分けるキー。更新のたびに Claude が書き直すので、
 * 出典 URL か「日付＋見出し」のどちらかが同じなら同じニュースとみなす。
 */
export function newsKeys(e) {
  const keys = [];
  if (e?.url) keys.push(`u:${e.url}`);
  if (e?.date && e?.title?.trim()) keys.push(`t:${e.date}|${e.title.trim()}`);
  return keys;
}

/** 「済み」を付ける（seen=false なら外す） */
export function markSeen(e, seen = true) {
  const keys = newsKeys(e);
  if (!keys.length) return false;
  const now = new Date().toISOString();
  const put = db.prepare('INSERT OR REPLACE INTO news_seen (key, seen_at) VALUES (?, ?)');
  const del = db.prepare('DELETE FROM news_seen WHERE key = ?');
  transaction(() => { for (const k of keys) seen ? put.run(k, now) : del.run(k); });
  return true;
}

export function latestNews() {
  const [r, prev] = db.prepare('SELECT * FROM news_briefs ORDER BY id DESC LIMIT 2').all();
  if (!r) return null;
  const seenKeys = new Set(db.prepare('SELECT key FROM news_seen').all().map((x) => x.key));
  // 1つ前の更新にあったニュース（初めての更新なら全部「新しい」とはしない）
  const prevKeys = prev ? new Set(JSON.parse(prev.events_json).flatMap(newsKeys)) : null;
  const events = JSON.parse(r.events_json).map((e) => {
    const keys = newsKeys(e);
    const seen = keys.some((k) => seenKeys.has(k));
    const isNew = !seen && !!prevKeys && !keys.some((k) => prevKeys.has(k));
    return { ...e, seen, isNew };
  });
  return { id: r.id, created_at: r.created_at, headline: r.headline, events };
}

/** Claude に今週の出来事を調べてもらって保存する */
export async function refreshNews(log = () => {}) {
  const t = jst();
  const prev = latestNews();
  const prompt = buildPrompt({
    TODAY: t.date,
    NOW: t.time.slice(0, 5),
    FROM: addDays(t.date, -NEWS_RANGE_DAYS),
    TO: addDays(t.date, NEWS_RANGE_DAYS),
    PREVIOUS: prev ? JSON.stringify(prev.events.map(({ date, kind, title }) => ({ date, kind, title })), null, 1) : '（まだありません）',
  }, TEMPLATE);
  log('📰 今週の出来事を調べています（数分かかります）');
  const out = await askClaude(prompt, log, { schema: NEWS_SCHEMA });
  const events = cleanEvents(out.events, t.date);
  const dropped = (out.events?.length ?? 0) - events.length;
  if (dropped > 0) log(`⚠️ 出典や日付が確認できない出来事を${dropped}件除きました`);
  if (!events.length) throw new Error('出典つきの出来事を1件も確認できませんでした');
  db.prepare('INSERT INTO news_briefs (created_at, headline, events_json) VALUES (?, ?, ?)')
    .run(new Date().toISOString(), out.headline ?? '', JSON.stringify(events));
  log(`📰 今週の出来事を${events.length}件まとめました`);
  return latestNews();
}

/** ボタンや毎日の判断から呼ぶ。実行中なら、その終わりを待つ */
export function startNewsRefresh() {
  if (current) return current;
  Object.assign(newsJob, { running: true, stage: '', logs: [], error: null, startedAt: new Date().toISOString(), finishedAt: null });
  const log = (msg) => {
    newsJob.stage = msg;
    newsJob.logs.push({ t: new Date().toISOString(), msg });
    console.log(`[news] ${msg}`);
  };
  current = refreshNews(log)
    .catch((e) => { newsJob.error = e.message; log(`❌ エラー: ${e.message}`); throw e; })
    .finally(() => { newsJob.running = false; newsJob.finishedAt = new Date().toISOString(); current = null; });
  current.catch(() => {}); // 呼び出し元が待たない場合の未処理エラーを防ぐ
  return current;
}

/** 毎日の判断用：最近更新していればそれを使い、古ければ調べ直す */
export async function newsForRun(log) {
  const prev = latestNews();
  if (!current && prev && Date.now() - new Date(prev.created_at).getTime() < FRESH_MS) {
    log('📰 今週の出来事は最近更新したものを使います');
    return prev;
  }
  if (current) log('📰 ニュース更新の終わりを待っています');
  // 進み具合を、毎日の判断のログにも流す（新しく始めるときは最初のログから）
  let next = current ? newsJob.logs.length : 0;
  const p = startNewsRefresh();
  const forward = () => { while (next < newsJob.logs.length) log(newsJob.logs[next++].msg); };
  const timer = setInterval(forward, 500);
  try { return await p; } finally {
    clearInterval(timer);
    forward();
  }
}

/** Claude（毎日の判断）に渡す形 */
export function newsForClaude(news) {
  if (!news) return null;
  return {
    updated: news.created_at,
    headline: news.headline,
    events: news.events.map(({ date, time, kind, category, title, impact, direction, importance }) => ({ date, time, kind, category, title, impact, direction, importance })),
  };
}
