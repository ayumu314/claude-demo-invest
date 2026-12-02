// 東京証券取引所の営業日カレンダー（祝日・年末年始を計算で求める）
// ※臨時休場や、法改正による一時的な祝日の移動には対応していない
import { jst } from './time.js';

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** その月の第n月曜日 */
function nthMonday(y, m, n) {
  const first = weekdayOf(ymd(y, m, 1));
  return ymd(y, m, 1 + ((8 - first) % 7) + (n - 1) * 7);
}

/** 春分の日・秋分の日（1980〜2099年で使える近似式） */
const equinox = (y, base) => Math.floor(base + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));

const cache = new Map();

/** その年の国民の祝日（振替休日・国民の休日を含む） */
export function nationalHolidays(y) {
  if (cache.has(y)) return cache.get(y);
  const base = new Set([
    ymd(y, 1, 1), nthMonday(y, 1, 2), ymd(y, 2, 11), ymd(y, 2, 23),
    ymd(y, 3, equinox(y, 20.8431)), ymd(y, 4, 29), ymd(y, 5, 3), ymd(y, 5, 4), ymd(y, 5, 5),
    nthMonday(y, 7, 3), ymd(y, 8, 11), nthMonday(y, 9, 3), ymd(y, 9, equinox(y, 23.2488)),
    nthMonday(y, 10, 2), ymd(y, 11, 3), ymd(y, 11, 23),
  ]);
  const all = new Set(base);
  // 振替休日: 祝日が日曜なら、その後の最初の「祝日でない日」が休み
  for (const d of base) {
    if (weekdayOf(d) !== 0) continue;
    let s = addDays(d, 1);
    while (all.has(s)) s = addDays(s, 1);
    all.add(s);
  }
  // 国民の休日: 祝日にはさまれた平日（9月のシルバーウィークなど）
  for (const d of base) {
    const mid = addDays(d, 1);
    if (base.has(addDays(d, 2)) && !all.has(mid) && weekdayOf(mid) !== 0) all.add(mid);
  }
  cache.set(y, all);
  return all;
}

/** 東証が開いている日か（土日・祝日・年末年始 12/31〜1/3 は休み） */
export function isTradingDay(date) {
  const wd = weekdayOf(date);
  if (wd === 0 || wd === 6) return false;
  const [y, m, d] = date.split('-').map(Number);
  if ((m === 12 && d === 31) || (m === 1 && d <= 3)) return false;
  return !nationalHolidays(y).has(date);
}

export function nextTradingDay(date) {
  let d = addDays(date, 1);
  while (!isTradingDay(d)) d = addDays(d, 1);
  return d;
}

export function prevTradingDay(date) {
  let d = addDays(date, -1);
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}

// 取引時間（分）: 前場 9:00〜11:30、後場 12:30〜15:30
const AM_OPEN = 9 * 60, AM_CLOSE = 11 * 60 + 30, PM_OPEN = 12 * 60 + 30, PM_CLOSE = 15 * 60 + 30;

/**
 * いまの市場の状態
 * @returns {'open'|'lunch'|'pre'|'closed'|'holiday'}
 */
export function sessionPhase(now = new Date()) {
  const t = jst(now);
  if (!isTradingDay(t.date)) return 'holiday';
  if (t.minutes < AM_OPEN) return 'pre';
  if (t.minutes < AM_CLOSE) return 'open';
  if (t.minutes < PM_OPEN) return 'lunch';
  if (t.minutes < PM_CLOSE) return 'open';
  return 'closed';
}

/**
 * 今この瞬間に注文を出したら、いつの価格で約定するか。
 * - 取引時間中 → null（すぐ約定）
 * - 昼休み     → 今日の後場の寄付（12:30）
 * - 寄付前     → 今日の前場の寄付（9:00）
 * - 大引け後・休場日 → 次の取引日の寄付（9:00）
 * @returns {null | { date: 'YYYY-MM-DD', time: 'HH:mm' }}
 */
export function fillTimeFor(now = new Date()) {
  const t = jst(now);
  switch (sessionPhase(now)) {
    case 'open': return null;
    case 'lunch': return { date: t.date, time: '12:30' };
    case 'pre': return { date: t.date, time: '09:00' };
    default: return { date: nextTradingDay(t.date), time: '09:00' };
  }
}
