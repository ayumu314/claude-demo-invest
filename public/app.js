/* global Chart */
// ダッシュボードの画面ロジック（バニラJS）
const $ = (sel) => document.querySelector(sel);
const yen = (n) => (n == null ? '-' : `${Math.round(n).toLocaleString()}円`);
const pct = (n) => (n == null ? '-' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`);
const signCls = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const arrow = (n) => (n > 0 ? '▲' : n < 0 ? '▼' : '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 改行を段落に、**太字** を <b> に
const prose = (s) => esc(s).split(/\n{1,}/).filter(Boolean).map((p) => `<p>${p.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')}</p>`).join('');
const safeUrl = (u) => (/^https?:\/\//.test(u || '') ? esc(u) : null);

async function api(path, opts = {}) {
  // POST にはこのアプリからのリクエストだという目印を付ける（サーバー側の CSRF 対策で必須）
  if (opts.method === 'POST') opts.headers = { ...opts.headers, 'X-Requested-By': 'claude-demo-invest' };
  const res = await fetch(path, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 409) throw new Error(body.error || res.statusText);
  return body;
}

// ---------- 色（CSS 変数から取得してダークモードにも対応） ----------
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

// ---------- タブ ----------
document.querySelectorAll('.tabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${btn.dataset.tab}`));
    loaders[btn.dataset.tab]?.();
  });
});

// ---------- ホーム ----------
let perfChart, nikkeiChart;

function replaceChart(canvas, previous, config) {
  try {
    previous?.destroy();
    if (typeof Chart !== 'function') throw new Error('Chart.js を読み込めませんでした');
    Chart.defaults.color = css('--text-2');
    Chart.defaults.borderColor = css('--border');
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    canvas.parentElement.hidden = false;
    return new Chart(canvas, config);
  } catch (e) {
    canvas.parentElement.hidden = true;
    $('#chartWarn').hidden = false;
    console.error(e);
    return null;
  }
}

function lineOpts(yFormat) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false }, // 縦線上の全系列をツールチップ表示
    plugins: {
      legend: { position: 'top', align: 'start', labels: { boxWidth: 12, boxHeight: 2 } },
      tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y == null ? '-' : yFormat(c.parsed.y)}` } },
    },
    scales: {
      x: { grid: { display: false }, ticks: { maxTicksLimit: 8 } },
      y: { ticks: { callback: (v) => yFormat(v) } },
    },
    elements: { point: { radius: 0, hoverRadius: 5 }, line: { borderWidth: 2, tension: 0.2 } },
  };
}

function renderCards(s) {
  const pnl = s.total - s.initialCash;
  const vsBench = s.total - s.benchmark;
  const benchPct = ((s.benchmark - s.initialCash) / s.initialCash) * 100;
  $('#cards').innerHTML = `
    <div class="card"><div class="label">総資産</div><div class="value">${yen(s.total)}</div>
      <div class="delta ${signCls(pnl)}">${arrow(pnl)} ${yen(pnl)}（${pct(s.returnPct)}）</div></div>
    <div class="card"><div class="label">日経平均を買っていたら</div><div class="value">${yen(s.benchmark)}</div>
      <div class="delta ${signCls(benchPct)}">${arrow(benchPct)} ${pct(benchPct)}</div></div>
    <div class="card"><div class="label">日経平均との差</div><div class="value ${signCls(vsBench)}">${vsBench >= 0 ? '+' : ''}${yen(vsBench)}</div>
      <div class="delta">${vsBench > 0 ? 'Claude が勝ってる！' : vsBench < 0 ? '日経平均に負けてる…' : '互角'}</div></div>
    <div class="card"><div class="label">現金 ／ 株</div><div class="value" style="font-size:1.2rem">${yen(s.cash)}<br>${yen(s.holdingsValue)}</div>
      <div class="delta">開始日 ${s.startDate ?? '未開始'}</div></div>`;
}

function renderPerf(s) {
  const snaps = s.snapshots;
  $('#perfEmpty').hidden = snaps.length > 0;
  $('#perfChart').parentElement.hidden = snaps.length === 0;
  if (!snaps.length) return;
  // スタート地点（10万円）を先頭に入れる
  const labels = ['開始', ...snaps.map((x) => x.date.slice(5))];
  const data = {
    labels,
    datasets: [
      { label: 'Claude', data: [s.initialCash, ...snaps.map((x) => x.total)], borderColor: css('--accent'), backgroundColor: css('--accent') },
      { label: '日経平均', data: [s.initialCash, ...snaps.map((x) => x.benchmark)], borderColor: css('--accent-2'), backgroundColor: css('--accent-2') },
    ],
  };
  const opts = lineOpts(yen);
  opts.elements.point.radius = snaps.length < 30 ? 3 : 0;
  perfChart = replaceChart($('#perfChart'), perfChart, { type: 'line', data, options: opts });
}

async function renderNikkei() {
  const hist = await api('/api/nikkei-history');
  const fmt = (v) => Math.round(v).toLocaleString();
  nikkeiChart = replaceChart($('#nikkeiChart'), nikkeiChart, {
    type: 'line',
    data: {
      labels: hist.map((h) => h.date.slice(5)),
      datasets: [
        { label: '終値', data: hist.map((h) => h.close), borderColor: css('--accent'), backgroundColor: css('--accent') },
        { label: '5日移動平均', data: hist.map((h) => h.ma5), borderColor: css('--accent-2'), backgroundColor: css('--accent-2'), borderWidth: 1.5 },
        { label: '25日移動平均', data: hist.map((h) => h.ma25), borderColor: css('--accent-3'), backgroundColor: css('--accent-3'), borderWidth: 1.5 },
      ],
    },
    options: lineOpts(fmt),
  });
}

// ---------- 今日の値動き（5分ごと） ----------
let intraNikkeiChart, intraPfChart;

/** 1本の線 ＋ 前日終値の点線 のチャートを描く */
function intradayChart(canvas, previous, prev, bars, label, color, fmt) {
  const opts = lineOpts(fmt);
  opts.plugins.legend.display = false;
  opts.scales.x.ticks.maxTicksLimit = 7;
  opts.plugins.tooltip.callbacks.label = (c) => `${c.dataset.label}: ${fmt(c.parsed.y)}`;
  return replaceChart(canvas, previous, {
    type: 'line',
    data: {
      labels: bars.map((b) => b.time),
      datasets: [
        { label, data: bars.map((b) => b.v), borderColor: color, backgroundColor: color },
        { label: '前日の終値', data: bars.map(() => prev), borderColor: css('--text-2'), borderWidth: 1, borderDash: [4, 4], pointRadius: 0, pointHoverRadius: 0 },
      ],
    },
    options: opts,
  });
}

function diffText(v, prev, fmt) {
  const d = v - prev;
  return `<span class="${signCls(d)}">${arrow(d)} ${d >= 0 ? '+' : ''}${fmt(d)}（${pct((d / prev) * 100)}）</span>`;
}

async function renderIntraday() {
  const d = await api('/api/intraday');
  const fmt = (v) => Math.round(v).toLocaleString();
  $('#intraTitle').textContent = `今日の値動き（5分ごと）${d.date ? `・${d.date}` : ''}`;

  const n = d.nikkei;
  if (n.bars.length) {
    const s = n.summary;
    $('#intraNikkeiStats').innerHTML = `
      <span>始値 ${fmt(s.open.close)}（${s.open.time}）</span>
      <span>高値 ${fmt(s.high.close)}（${s.high.time}）</span>
      <span>安値 ${fmt(s.low.close)}（${s.low.time}）</span>
      <span>現在/終値 ${fmt(s.last.close)} ${diffText(s.last.close, n.prevClose, fmt)}</span>`;
    intraNikkeiChart = intradayChart($('#intraNikkei'), intraNikkeiChart, n.prevClose, n.bars.map((b) => ({ time: b.time, v: b.close })), '日経平均', css('--accent-2'), fmt);
  } else {
    $('#intraNikkeiStats').innerHTML = '<span>データがまだありません</span>';
    $('#intraNikkei').parentElement.hidden = true;
  }

  const p = d.portfolio;
  if (p?.bars.length) {
    const last = p.bars.at(-1).total;
    $('#intraPfStats').innerHTML = `<span>前日 ${yen(p.prevTotal)}</span><span>現在 ${yen(last)} ${diffText(last, p.prevTotal, fmt)}</span>`;
    intraPfChart = intradayChart($('#intraPf'), intraPfChart, p.prevTotal, p.bars.map((b) => ({ time: b.time, v: b.total })), 'Claude の総資産', css('--accent'), yen);
    $('#intraPfNote').textContent = d.tradedToday
      ? 'この日に売買しているので、「今の持ち株をこの日ずっと持っていたら」の動きです'
      : '';
  } else {
    $('#intraPfStats').innerHTML = '<span>まだ株を持っていません</span>';
    $('#intraPf').parentElement.hidden = true;
    $('#intraPfNote').textContent = '';
  }
}

// ---------- 日経平均の予測 vs 実際 ----------
let fcChart;
const fmtN = (v) => (v == null ? '-' : Math.round(v).toLocaleString());

function forecastDaysTable(points) {
  return `<div class="table-wrap"><table class="fc-table">
    <thead><tr><th>日付</th><th class="num">予測</th><th class="num">予測の幅(80%)</th><th class="num">実際</th><th class="num">誤差</th></tr></thead>
    <tbody>${points.map((p) => `<tr>
      <td>${esc(p.date)}</td>
      <td class="num">${fmtN(p.predicted)}</td>
      <td class="num">${fmtN(p.low)}〜${fmtN(p.high)}</td>
      <td class="num">${p.actual != null ? fmtN(p.actual) : '<small>採点待ち</small>'}</td>
      <td class="num ${signCls(p.error)}">${p.error != null ? `${p.error > 0 ? '+' : ''}${fmtN(p.error)}${p.inRange ? ' ✓' : ' ✗'}` : ''}</td>
    </tr>`).join('')}</tbody></table></div>
    <p class="note">誤差 = 実際 − 予測。✓ は予測の幅の中に収まった、✗ は外れた</p>`;
}

async function renderForecast() {
  const { history, forecasts, stats, stale } = await api('/api/forecast');
  const empty = forecasts.length === 0;
  $('#fcEmpty').hidden = !empty;
  $('#fcPriceWarn').hidden = !stale;
  $('#fcChart').parentElement.hidden = empty;

  $('#fcStats').innerHTML = empty ? '' : `
    <div class="table-wrap"><table class="fc-table">
      <thead><tr><th>予測期間</th><th class="num">採点数</th><th class="num">方向の的中率</th><th class="num">平均のズレ</th><th class="num">予測幅に収まった率</th></tr></thead>
      <tbody>${stats.byHorizon.map((s) => `<tr>
        <th scope="row">${s.offset}営業日先</th><td class="num">${s.count}</td>
        <td class="num">${s.count ? s.directionHitRate.toFixed(0) + '%' : '—'}</td>
        <td class="num">${s.count ? yen(s.meanAbsError) : '—'}</td>
        <td class="num">${s.count ? s.inRangeRate.toFixed(0) + '%' : '—'}</td>
      </tr>`).join('')}</tbody>
    </table></div>`;

  if (empty) { $('#fcLatest').innerHTML = ''; fcChart?.destroy(); fcChart = null; return; }

  const latest = forecasts.at(-1);
  $('#fcLatest').innerHTML = `
    <h3>🔮 最新の予測（${esc(latest.made_on)}・基準 ${fmtN(latest.base_price)}円）
      <span class="badge ${latest.direction === '上昇' ? 'bull' : latest.direction === '下落' ? 'bear' : ''}">${esc(latest.direction)}</span></h3>
    <div class="prose">${prose(latest.reason)}</div>
    ${forecastDaysTable(latest.points)}`;

  const past = forecasts.slice(0, -1);
  const shown = history.slice(-30); // 予測との差が見やすいよう直近30日に絞る
  const labels = [...new Set([...shown.map((h) => h.date), ...forecasts.flatMap((f) => f.points.map((p) => p.date))])]
    .filter((d) => d >= (shown[0]?.date ?? latest.made_on)).sort();
  const at = (pairs) => { const m = new Map(pairs); return labels.map((d) => m.get(d) ?? null); };

  const accent2 = css('--accent-2');
  const datasets = [
    { label: '実際の終値', data: at(history.map((h) => [h.date, h.close])), borderColor: css('--accent'), backgroundColor: css('--accent') },
    {
      label: '過去の予測（翌営業日）', data: at(past.map((f) => [f.points[0].date, f.points[0].predicted])),
      borderColor: css('--accent-3'), backgroundColor: css('--accent-3'), showLine: false, pointRadius: 4, pointHoverRadius: 6,
    },
    {
      label: `最新の予測（${latest.made_on}）`, data: at([[latest.made_on, latest.base_price], ...latest.points.map((p) => [p.date, p.predicted])]),
      borderColor: accent2, backgroundColor: accent2, borderDash: [6, 4], pointRadius: 3, spanGaps: true,
    },
    { label: '_low', data: at(latest.points.map((p) => [p.date, p.low])), borderColor: 'transparent', pointRadius: 0, spanGaps: true },
    {
      label: '予測の幅（80%）', data: at(latest.points.map((p) => [p.date, p.high])), borderColor: 'transparent', pointRadius: 0,
      backgroundColor: `${accent2}33`, fill: '-1', spanGaps: true,
    },
  ];
  const opts = lineOpts(fmtN);
  opts.plugins.legend.labels.filter = (item) => !item.text.startsWith('_');
  opts.plugins.tooltip.filter = (item) => !item.dataset.label.startsWith('_') && item.parsed.y != null;
  opts.plugins.tooltip.callbacks.label = (c) => c.dataset.label === '予測の幅（80%）'
    ? `予測の幅: ${fmtN(c.chart.data.datasets[3].data[c.dataIndex])}〜${fmtN(c.parsed.y)}`
    : `${c.dataset.label}: ${fmtN(c.parsed.y)}`;
  fcChart = replaceChart($('#fcChart'), fcChart, { type: 'line', data: { labels, datasets }, options: opts });
}

function renderWorld(s) {
  $('#world').innerHTML = s.world.map((w) => `
    <div>${esc(w.name)}<b>${w.price?.toLocaleString(undefined, { maximumFractionDigits: 2 })}</b>
    <span class="${signCls(w.changePct)}">${arrow(w.changePct)} ${pct(w.changePct)}</span></div>`).join('');
}

function renderPending(list) {
  $('#pending').innerHTML = list.length
    ? `<h3>⏳ 約定待ちの注文</h3><p class="note">取引時間外に出した注文は、次の取引時間の寄付（最初の値段）で約定します</p>${tradesTable(list)}`
    : '';
}

function renderHoldings(s) {
  if (!s.rows.length) { $('#holdings').innerHTML = '<p class="empty">いまは株を持っていません（全額現金）</p>'; return; }
  $('#holdings').innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th>銘柄</th><th class="num">株数</th><th class="num">取得単価</th><th class="num">現在値</th><th class="num">評価額</th><th class="num">含み損益</th></tr></thead>
    <tbody>${s.rows.map((r) => `<tr>
      <td>${esc(r.name)}<br><small>${esc(r.ticker)}</small></td>
      <td class="num">${r.shares}</td>
      <td class="num">${Math.round(r.avg_cost).toLocaleString()}</td>
      <td class="num">${r.price?.toLocaleString()}</td>
      <td class="num">${yen(r.value)}</td>
      <td class="num ${signCls(r.pnl)}">${arrow(r.pnl)} ${yen(r.pnl)}<br><small>${pct(r.pnlPct)}</small></td>
    </tr>`).join('')}</tbody></table></div>`;
}

// ---------- レポート表示（ホームと過去レポートで共通） ----------
function reportHTML(r) {
  if (!r) return '<div class="panel"><p class="empty">まだレポートがありません。右上のボタンを押して、Claude の初日の運用を始めよう！</p></div>';
  const outlookCls = r.outlook === '強気' ? 'bull' : r.outlook === '弱気' ? 'bear' : '';
  const trades = r.trades ?? [];
  return `
  <div class="panel">
    <div class="report-head">
      <h2 style="margin:0">${esc(r.date)} のレポート</h2>
      <span class="badge">${r.mode === 'trade' ? '売買日' : `休場日・振り返り${r.market_date ? `（${esc(r.market_date)} のデータ）` : ''}`}</span>
      ${r.outlook ? `<span class="badge ${outlookCls}">相場観: ${esc(r.outlook)}</span>` : ''}
    </div>
    ${r.strategy ? `<p class="note">運用方針: ${esc(r.strategy)}</p>` : ''}

    <h3>📊 今日の市場</h3>
    <div class="prose">${prose(r.market_summary)}</div>

    ${r.news?.length ? `<h3>📰 今日のニュース</h3>${r.news.map((n) => `
      <div class="news-item"><b>${safeUrl(n.url) ? `<a href="${safeUrl(n.url)}" target="_blank" rel="noopener">${esc(n.title)}</a>` : esc(n.title)}</b>
      <div class="impact">${esc(n.impact)}</div></div>`).join('')}` : ''}

    <h3>🧠 Claude の判断と解説</h3>
    <div class="thinking">${prose(r.thinking)}</div>

    <h3>💹 今日の売買</h3>
    ${trades.length ? tradesTable(trades, false) : '<p class="note">今日は売買なし</p>'}

    ${r.forecast ? `<h3>🔮 日経平均の予測（次の5取引日）：${esc(r.forecast.direction)}</h3>
      <div class="prose">${prose(r.forecast.reason)}</div>
      ${forecastDaysTable(r.forecast.points)}` : ''}

    ${r.lessons?.length ? `<h3>📚 今日の用語</h3>${r.lessons.map((l) => `<div class="lesson"><b>${esc(l.term)}</b>${esc(l.explanation)}</div>`).join('')}` : ''}

    ${r.chart_tip ? `<h3>👀 nikkei225jp.com で今日見るポイント</h3><div class="tip prose">${prose(r.chart_tip)}</div>` : ''}

    ${r.next_watch ? `<h3>🔭 次に注目すること</h3><div class="prose">${prose(r.next_watch)}</div>` : ''}
  </div>`;
}

function tradesTable(trades, showDate = true) {
  return `<div class="table-wrap"><table>
    <thead><tr>${showDate ? '<th>日付</th>' : ''}<th>売買</th><th>銘柄</th><th class="num">株数</th><th class="num">価格</th><th class="num">金額</th><th>理由</th></tr></thead>
    <tbody>${trades.map((t) => `<tr class="${t.status === 'rejected' ? 'rejected' : t.status === 'pending' ? 'pending' : ''}">
      ${showDate ? `<td>${esc(t.date)}</td>` : ''}
      <td class="${t.side === 'buy' ? 'trade-buy' : 'trade-sell'}">${t.side === 'buy' ? '買い' : '売り'}${t.status === 'rejected' ? '<br><small>却下</small>' : t.status === 'pending' ? '<br><small>約定待ち</small>' : ''}</td>
      <td>${esc(t.name)}<br><small>${esc(t.ticker)}</small></td>
      <td class="num">${t.shares}</td>
      <td class="num">${t.status === 'pending' ? `<small>${esc(t.fill_date?.slice(5))} ${esc(t.fill_time)}<br>の始値で</small>` : t.price?.toLocaleString() ?? '-'}${t.filled_at && t.filled_at.slice(0, 10) !== t.date ? `<br><small>${esc(t.filled_at.slice(5))} 約定</small>` : ''}</td>
      <td class="num">${yen(t.amount)}${t.realized_pnl != null ? `<br><small class="${signCls(t.realized_pnl)}">損益 ${yen(t.realized_pnl)}</small>` : ''}</td>
      <td>${esc(t.reason)}${t.reject_reason ? `<br><small class="down">却下理由: ${esc(t.reject_reason)}</small>` : ''}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

// ---------- 実行ボタン ----------
let polling = null;

function renderRunState(s) {
  const running = s.job?.running;
  $('#runBtn').disabled = running || !s.canRun?.ok;
  $('#runHint').textContent = running ? 'Claude が作業中…' : s.canRun?.ok ? '1日1回押せます（15:30の大引け後がおすすめ）' : s.canRun?.reason ?? '';
  $('#progress').hidden = !running && !s.job?.error;
  if (running || s.job?.error) {
    $("#progressStage").textContent = s.job.error ? `エラー: ${s.job.error}（データは保存されていないので、もう一度ボタンを押せます）` : s.job.stage;
    $('#progressLog').innerHTML = s.job.logs.map((l) => `<li>${esc(l.msg)}</li>`).join('');
    $('#progress .spinner').style.display = running ? '' : 'none';
  }
}

$('#runBtn').addEventListener('click', async () => {
  // 押し間違い防止（1日1回しか押せないので）
  if (!confirm('今日の判断を Claude にしてもらいますか？\n（1日1回だけ・数分かかります）')) return;
  $('#runBtn').disabled = true;
  try {
    const r = await api('/api/run', { method: 'POST' });
    if (!r.ok) { alert(r.reason ?? r.error); $('#runBtn').disabled = false; return; }
  } catch (e) {
    // 送信中に通信が切れても、サーバー側では始まっているかもしれないので、状態を確認しに行く
    console.error(e);
  }
  startPolling();
});

function startPolling() {
  if (polling) return;
  polling = setInterval(async () => {
    let j;
    try {
      j = await api('/api/job');
    } catch {
      // サーバーと通信できない間は、つながるまで確認し続ける
      $('#progress').hidden = false;
      $('#progressStage').textContent = '⚠️ サーバーと通信できません。再接続を試みています…（サーバーが止まっている場合は npm start で起動してください）';
      return;
    }
    renderRunState({ job: j, canRun: { ok: false } });
    if (!j.running) {
      clearInterval(polling);
      polling = null;
      loadHome();
    }
  }, 2000);
}

// ---------- 各タブの読み込み ----------
async function loadHome() {
  $('#chartWarn').hidden = true;
  try {
    const [s, latest] = await Promise.all([api('/api/state'), api('/api/reports/latest')]);
    $('#priceWarn').hidden = !s.priceError;
    $('#priceWarn').textContent = s.priceError ? `⚠️ ${s.priceError}` : '';
    renderCards(s);
    renderWorld(s);
    renderHoldings(s);
    renderPending(s.pendingOrders ?? []);
    $('#latestReport').innerHTML = reportHTML(latest);
    renderRunState(s);
    if (s.job?.running) startPolling();
    renderPerf(s);
    renderNikkei().catch(console.error);
    renderForecast().catch(console.error);
    renderIntraday().catch(console.error);
  } catch (e) {
    $('#cards').innerHTML = `<div class="panel">データ取得エラー: ${esc(e.message)}</div>`;
  }
}

async function loadReports() {
  const list = await api('/api/reports');
  if (!list.length) { $('#reportList').innerHTML = ''; $('#reportDetail').innerHTML = reportHTML(null); return; }
  $('#reportList').innerHTML = list.map((r) => `<li data-date="${esc(r.date)}">${esc(r.date)}<small>${r.mode === 'trade' ? '売買日' : '休場日'}${r.outlook ? ` ・ ${esc(r.outlook)}` : ''}</small></li>`).join('');
  const show = async (date) => {
    document.querySelectorAll('#reportList li').forEach((li) => li.classList.toggle('active', li.dataset.date === date));
    $('#reportDetail').innerHTML = reportHTML(await api(`/api/reports/${date}`));
  };
  document.querySelectorAll('#reportList li').forEach((li) => li.addEventListener('click', () => show(li.dataset.date)));
  show(list[0].date);
}

async function loadTrades() {
  const trades = await api('/api/trades');
  $('#trades').innerHTML = trades.length ? tradesTable(trades) : '<p class="empty">まだ売買はありません</p>';
}

let glossaryCache = [];
function renderGlossary() {
  const q = $('#glossarySearch').value.trim().toLowerCase();
  const items = glossaryCache.filter((g) => !q || g.term.toLowerCase().includes(q) || g.explanation.toLowerCase().includes(q));
  $('#glossary').innerHTML = items.length
    ? items.map((g) => `<div class="term"><b>${esc(g.term)}</b> <small>(${esc(g.first_seen)})</small><div>${esc(g.explanation)}</div></div>`).join('')
    : '<p class="empty">まだ用語がありません</p>';
}
async function loadGlossary() {
  glossaryCache = await api('/api/glossary');
  renderGlossary();
}
$('#glossarySearch').addEventListener('input', renderGlossary);

async function loadGuide() {
  const latest = await api('/api/reports/latest');
  $('#tipHistory').innerHTML = latest?.chart_tip
    ? `<h3>👀 今日のポイント（${esc(latest.date)}）</h3><div class="tip prose">${prose(latest.chart_tip)}</div>` : '';
}

const loaders = { home: loadHome, reports: loadReports, trades: loadTrades, glossary: loadGlossary, guide: loadGuide };

// ダークモード切替時にグラフの色を更新
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', loadHome);

loadHome();
