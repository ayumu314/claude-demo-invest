import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { evaluateForecasts } from '../server/forecast.js';

test('既存の予測に対象日を補い、取得範囲が変わっても採点結果を維持する', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'demo-invest-forecast-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.DATA_DIR = dir;
  const file = path.join(dir, 'app.db');

  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE forecasts (
    made_on TEXT PRIMARY KEY, base_price REAL, direction TEXT, reason TEXT, points_json TEXT
  )`);
  legacy.prepare('INSERT INTO forecasts VALUES (?, ?, ?, ?, ?)').run(
    '2026-11-20', 60000, '上昇', '予測の根拠',
    JSON.stringify([{ close: 60000, low: 59000, high: 61000 }]),
  );
  legacy.close();

  const { db, saveNikkeiCloses, getNikkeiCloses } = await import('../server/db.js');
  t.after(() => db.close());
  const { points_json, ...forecast } = db.prepare('SELECT * FROM forecasts').get();
  const forecasts = [{ ...forecast, points: JSON.parse(points_json) }];
  assert.equal(forecast.reason, '予測の根拠');
  assert.equal(forecasts[0].points[0].date, '2026-11-24');

  const target = { date: '2026-11-24', close: 60400 };
  saveNikkeiCloses([target], new Date('2026-11-24T06:44:00Z'));
  assert.deepEqual(getNikkeiCloses(), []);
  saveNikkeiCloses([target], new Date('2026-11-24T06:45:00Z'));
  const later = new Date('2027-09-01T09:00:00Z');
  saveNikkeiCloses([{ date: '2027-08-31', close: 62000 }], later);

  const reopened = new DatabaseSync(file, { readOnly: true });
  const savedCloses = reopened.prepare('SELECT date, close FROM nikkei_closes').all();
  reopened.close();
  const [result] = evaluateForecasts(forecasts, savedCloses, later);
  assert.equal(result.points[0].actual, 60400);
  assert.equal(result.points[0].error, 400);
});
