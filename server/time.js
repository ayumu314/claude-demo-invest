// 日本時間（JST）の日付・時刻を扱うヘルパー
// サーバーがどのタイムゾーンで動いていても、市場の判定は東京時間で行う。

const fmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hour12: false,
});

/** Date → { date: 'YYYY-MM-DD', time: 'HH:mm:ss', minutes: 0時からの分, weekday: 0(日)〜6(土) } */
export function jst(d = new Date()) {
  const s = fmt.format(d); // "2026-12-01 11:30:00"
  const [date, time] = s.split(' ');
  const [h, m] = time.split(':').map(Number);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return { date, time, minutes: h * 60 + m, weekday };
}

export const MARKET_OPEN_MIN = 9 * 60;        // 9:00
export const MARKET_CLOSE_MIN = 15 * 60 + 30; // 15:30（2024年11月から15:00→15:30に延長）
