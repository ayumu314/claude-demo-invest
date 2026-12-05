// SQLite データベース（Node.js 内蔵の node:sqlite を使用。追加インストール不要）
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { jst } from './time.js';
import { finalizedCloses, withTargetDates } from './forecast.js';

export const INITIAL_CASH = 100_000; // 架空の初期資金（円）

const dataDir = process.env.DATA_DIR || fileURLToPath(new URL('../data/', import.meta.url));
mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(dataDir, 'app.db'));

db.exec(`
  PRAGMA journal_mode = WAL;

  -- 設定値（現金残高・開始日・開始時の日経平均など）
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- 毎日のレポート（1日1件）
  CREATE TABLE IF NOT EXISTS reports (
    date           TEXT PRIMARY KEY,   -- YYYY-MM-DD（日本時間）
    mode           TEXT NOT NULL,      -- 'trade'（売買日） | 'review'（休場日の振り返り）
    outlook        TEXT,               -- 強気 / 中立 / 弱気
    market_summary TEXT,
    news_json      TEXT,
    thinking       TEXT,
    strategy       TEXT,
    lessons_json   TEXT,
    chart_tip      TEXT,
    next_watch     TEXT,
    raw_json       TEXT,               -- Claude の生の回答（デバッグ用）
    created_at     TEXT NOT NULL
  );

  -- 売買履歴（却下された注文も記録して、なぜダメだったかを学べるようにする）
  CREATE TABLE IF NOT EXISTS trades (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    date          TEXT NOT NULL,
    ticker        TEXT NOT NULL,
    name          TEXT,
    side          TEXT NOT NULL,       -- 'buy' | 'sell'
    shares        INTEGER NOT NULL,
    price         REAL,
    amount        INTEGER,             -- 約定金額（円）
    realized_pnl  INTEGER,             -- 売却時の確定損益（円）
    reason        TEXT,
    status        TEXT NOT NULL,       -- 'filled'（約定） | 'rejected'（却下）
    reject_reason TEXT
  );

  -- 現在の保有銘柄
  CREATE TABLE IF NOT EXISTS holdings (
    ticker   TEXT PRIMARY KEY,
    name     TEXT,
    shares   INTEGER NOT NULL,
    avg_cost REAL NOT NULL             -- 平均取得単価
  );

  -- 毎日の資産スナップショット（グラフ用）
  CREATE TABLE IF NOT EXISTS snapshots (
    date           TEXT PRIMARY KEY,
    cash           INTEGER NOT NULL,
    holdings_value INTEGER NOT NULL,
    total          INTEGER NOT NULL,
    nikkei         REAL,
    benchmark      INTEGER             -- 初日に10万円で日経平均を買っていたら今いくら？
  );

  -- 日経平均の予測（次の5取引日分の終値）
  CREATE TABLE IF NOT EXISTS forecasts (
    made_on     TEXT PRIMARY KEY,      -- 予測した日
    base_price  REAL NOT NULL,         -- 予測した時点の日経平均
    direction   TEXT,                  -- 上昇 / 下落 / 横ばい
    reason      TEXT,
    points_json TEXT NOT NULL          -- [{date, close, low, high}] × 5
  );

  -- 採点用の日経平均の確定終値（日次の取得範囲から外れたあとも保存する）
  CREATE TABLE IF NOT EXISTS nikkei_closes (
    date  TEXT PRIMARY KEY,
    close REAL NOT NULL
  );

  -- 今週の出来事（ニュースを更新するたびに1行。最新の1行を画面に出す）
  CREATE TABLE IF NOT EXISTS news_briefs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL,         -- ISO
    headline    TEXT,
    events_json TEXT NOT NULL          -- [{date, time, kind, category, title, what, impact, affects, direction, importance, url}]
  );

  -- 見終わったニュース（「済み」印）。key は 'u:出典URL' と 't:日付|見出し' の2通りで保存する
  CREATE TABLE IF NOT EXISTS news_seen (
    key     TEXT PRIMARY KEY,
    seen_at TEXT NOT NULL              -- ISO
  );

  -- 用語集（毎日の解説が貯まっていく）
  CREATE TABLE IF NOT EXISTS glossary (
    term        TEXT PRIMARY KEY,
    explanation TEXT NOT NULL,
    first_seen  TEXT NOT NULL
  );
`);

// あとから追加した列（すでにある DB にも、足りなければ追加する）
function addColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn('trades', 'fill_date', 'TEXT');   // 約定予定日（予約注文）
addColumn('trades', 'fill_time', 'TEXT');   // 約定予定時刻 '09:00' / '12:30'
addColumn('trades', 'filled_at', 'TEXT');   // 実際に約定した日時（ISO）
addColumn('reports', 'market_date', 'TEXT'); // 判断に使った株価データの日付（休場日は直近の取引日）
addColumn('reports', 'us_link', 'TEXT');     // 米国株・AI株とのつながりの解説
// status に 'pending'（約定待ち）が加わった

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

/** fn をトランザクション内で実行。途中でエラーが出たら全部取り消す */
export function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * データベースのバックアップを data/backups/ に作る（最新 keep 個だけ残す）。
 * VACUUM INTO を使うと、WAL ファイルの中身も含めた「その瞬間の完全なコピー」が1ファイルにできる。
 */
export function backupDb(keep = 30) {
  const dir = path.join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true });
  const t = jst();
  const stamp = `${t.date.replaceAll('-', '')}-${t.time.slice(0, 5).replace(':', '')}`; // 日本時間 20261202-1721
  const file = path.join(dir, `app-${stamp}.db`);
  rmSync(file, { force: true });
  db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);

  const old = readdirSync(dir).filter((f) => /^app-.*\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(path.join(dir, f));
  return file;
}

export function getCash() {
  return getSetting('cash', INITIAL_CASH);
}

export function getHoldings() {
  return db.prepare('SELECT ticker, name, shares, avg_cost FROM holdings ORDER BY ticker').all();
}

export function saveNikkeiCloses(history, fetchedAt) {
  const bars = finalizedCloses(history, fetchedAt);
  if (!bars.length) return;
  const insert = db.prepare('INSERT INTO nikkei_closes (date, close) VALUES (?, ?) ON CONFLICT(date) DO NOTHING');
  transaction(() => {
    for (const { date, close } of bars) insert.run(date, close);
  });
}

export function getNikkeiCloses() {
  return db.prepare('SELECT date, close FROM nikkei_closes ORDER BY date').all();
}

// 以前の予測は対象日を持っていないため、作成日と営業日カレンダーから復元する。
const oldForecasts = db.prepare(`
  SELECT made_on, points_json FROM forecasts
  WHERE EXISTS (SELECT 1 FROM json_each(points_json) WHERE json_extract(value, '$.date') IS NULL)
`).all();
if (oldForecasts.length) {
  const update = db.prepare('UPDATE forecasts SET points_json = ? WHERE made_on = ?');
  transaction(() => {
    for (const { made_on, points_json } of oldForecasts) {
      update.run(JSON.stringify(withTargetDates(made_on, JSON.parse(points_json))), made_on);
    }
  });
}
