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
function showTab(name) {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
  loaders[name]?.();
}
document.querySelectorAll('.tabs button').forEach((btn) => {
  btn.addEventListener('click', () => showTab(btn.dataset.tab));
});

// ---------- ホーム ----------
let perfChart, nikkeiChart;

function replaceChart(canvas, previous, config) {
  try {
    previous?.destroy();
    if (typeof Chart !== 'function') throw new Error('Chart.js を読み込めませんでした');
    Chart.defaults.color = css('--ink-2');
    Chart.defaults.borderColor = css('--rule');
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

const jpDate = (d) => (d ? `${+d.slice(5, 7)}月${+d.slice(8, 10)}日` : '');
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : '±'}${Math.abs(Math.round(n)).toLocaleString()}円`;

// ---------- 一番上：総資産とミニグラフ ----------
let sparkChart;
let heroCounted = false; // 総資産のカウントアップは最初の1回だけ
const reduceMotion = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

/** 100,000円から今の総資産まで数字を増やしていく（最初の表示のときだけ） */
function countUp(el, from, to) {
  const html = (n) => `${Math.round(n).toLocaleString()}<small>円</small>`;
  if (heroCounted || reduceMotion() || typeof requestAnimationFrame !== 'function' || from === to) {
    el.innerHTML = html(to);
    return;
  }
  heroCounted = true;
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 1400);
    el.innerHTML = html(from + (to - from) * (1 - Math.pow(1 - k, 4)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// 株価ボードに出す短い名前
const TAPE_NAMES = {
  日経平均株価: '日経平均', '日経平均先物（CME・円建て）': '日経先物CME', ドル円: 'ドル円', NYダウ: 'NYダウ', 'S&P500': 'S&P500',
  ナスダック総合: 'ナスダック', 'フィラデルフィア半導体株指数(SOX)': 'SOX', 'VIX（恐怖指数）': 'VIX', 米10年国債利回り: '米10年金利', WTI原油先物: 'WTI原油',
};
function renderTape(world) {
  const items = (world ?? []).filter((w) => w.price != null);
  if (!items.length) { $('#tape').innerHTML = ''; return; }
  const one = items.map((w) => `<span class="tk"><b>${esc(TAPE_NAMES[w.name] ?? w.name)}</b><span class="num">${w.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>${w.changePct == null ? '' : `<span class="num ${signCls(w.changePct)}">${arrow(w.changePct)}${Math.abs(w.changePct).toFixed(2)}%</span>`}</span>`).join('');
  // 同じ列を2回並べて、切れ目なく流す（2回目は読み上げない）
  $('#tape').innerHTML = `<div class="tape-track"><div class="tape-set">${one}</div><div class="tape-set" aria-hidden="true">${one}</div></div>`;
}

function renderHero(s) {
  const init = s.initialCash;
  const started = !!s.startDate;
  countUp($('#heroTotal'), init, s.total);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  const prev = s.snapshots.filter((x) => x.date < today).at(-1)?.total ?? (started ? init : null);
  const pill = (label, d, base) => `<span class="pill ${signCls(d)}"><span>${label}</span><b>${signed(d)}（${pct((d / base) * 100)}）</b></span>`;
  $('#heroChange').innerHTML = !started
    ? '<span class="pill"><span>まだ運用前です。「今日の判断をしてもらう」で始まります</span></span>'
    : pill('スタートから', s.total - init, init) + (prev != null ? pill('前日比', s.total - prev, prev) : '');

  // 右側：日経平均を買って放置していたら
  const bench = started ? s.benchmark : null;
  $('#heroBench').innerHTML = bench == null ? '—' : `${Math.round(bench).toLocaleString()}<small>円</small>`;
  $('#heroBenchChange').innerHTML = bench == null ? '' : pill('スタートから', bench - init, init);

  // 真ん中：どちらが何円リードしているか（綱引きのバー。差1%でバーが20%ずれる）
  if (bench == null) {
    $('#heroGap').innerHTML = '<p class="gap-text">スタート前</p>';
  } else {
    const diff = s.total - bench;
    const share = 50 + Math.max(-42, Math.min(42, (diff / bench) * 100 * 20));
    const lead = diff > 0 ? 'Claude がリード' : diff < 0 ? '日経平均がリード' : '引き分け';
    $('#heroGap').innerHTML = `
      <p class="gap-text ${diff > 0 ? 'lead-claude' : diff < 0 ? 'lead-nikkei' : ''}"><b class="num">${Math.abs(Math.round(diff)).toLocaleString()}円</b>${lead}</p>
      <div class="gap-bar" role="img" aria-label="${lead}（差 ${Math.abs(Math.round(diff)).toLocaleString()}円）"><i style="width:${share.toFixed(1)}%"></i></div>`;
  }

  const day = s.snapshots.length;
  $('#heroMeta').textContent = started ? `${jpDate(s.startDate)}スタート　運用${day}日目` : '';
  renderTape(s.world);

  // 下：2本の線（青＝Claude、オレンジ＝日経平均）
  const claudePts = [init, ...s.snapshots.map((x) => x.total)];
  const benchPts = [init, ...s.snapshots.map((x) => x.benchmark ?? null)];
  if (s.snapshots.at(-1)?.date !== today && started) { claudePts.push(s.total); benchPts.push(s.benchmark); }
  const last = (arr) => arr.map((_, i) => (i === arr.length - 1 ? 4 : 0));
  const blue = '#5ab0ff', orange = '#ffa24c';
  sparkChart = replaceChart($('#sparkChart'), sparkChart, {
    type: 'line',
    data: {
      labels: claudePts.map((_, i) => i),
      datasets: [
        {
          label: 'Claude', data: claudePts, borderColor: blue, borderWidth: 2.5, tension: 0.3,
          pointRadius: last(claudePts), pointBackgroundColor: blue, pointBorderWidth: 0,
          fill: { target: { value: init } },
          backgroundColor: (c) => {
            const a = c.chart.chartArea;
            if (!a) return 'rgba(90,176,255,.15)';
            const g = c.chart.ctx.createLinearGradient(0, a.top, 0, a.bottom);
            g.addColorStop(0, 'rgba(90,176,255,.28)');
            g.addColorStop(1, 'rgba(90,176,255,0)');
            return g;
          },
        },
        { label: '日経平均', data: benchPts, borderColor: orange, borderWidth: 2, tension: 0.3, pointRadius: last(benchPts), pointBackgroundColor: orange, pointBorderWidth: 0 },
        { data: claudePts.map(() => init), borderColor: 'rgba(160,190,240,.3)', borderDash: [3, 4], borderWidth: 1, pointRadius: 0 },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      layout: { padding: { top: 6, right: 6, bottom: 2 } },
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
      scales: { x: { display: false }, y: { display: false, grace: '15%' } },
    },
  });
}

// ---------- 主役：Claude vs 日経平均 ----------
function renderMatch(s) {
  const init = s.initialCash;
  if (!s.startDate) {
    $('#matchStory').innerHTML = `Claude はまだ投資を始めていません。右上のボタンを押すと、<span class="num">${yen(init)}</span>での運用がスタートします。`;
    $('#race').hidden = true;
    $('#matchNote').textContent = '';
    return;
  }
  const vs = s.total - s.benchmark;
  const days = s.snapshots.length;
  const lead = vs > 0
    ? `日経平均をただ買っておくより <b class="mark num">${yen(vs)}</b> 多く、いまは <b class="up">Claude の勝ち</b>。`
    : vs < 0
      ? `でも日経平均をただ買っておくだけの方が <b class="mark num">${yen(-vs)}</b> 多く、いまは <b class="down">Claude の負け</b>。`
      : 'いまは日経平均とまったくの互角。';
  $('#matchStory').innerHTML = `${jpDate(s.startDate)}に始めて${days}日目。Claude の10万円は <b class="num">${yen(s.total)}</b> になりました。${lead}`;

  const rows = [
    { name: 'Claude', sub: '自分で考えて売買', value: s.total, color: 'var(--claude)' },
    { name: '日経平均', sub: '初日に買って放置', value: s.benchmark, color: 'var(--nikkei)' },
  ].map((r) => ({ ...r, pct: ((r.value - init) / init) * 100 }));
  // 左右に同じ幅をとって、10万円のスタートラインを真ん中に置く
  const scale = Math.max(1, ...rows.map((r) => Math.abs(r.pct))) * 1.15;
  const w = (p) => `${(Math.abs(p) / scale) * 50}%`;
  $('#race').hidden = false;
  $('#race').innerHTML = rows.map((r) => `
    <div class="race-row">
      <div class="race-name">${r.name}<small>${r.sub}</small></div>
      <div class="race-track" aria-hidden="true">
        <div class="race-bar ${r.pct < 0 ? 'neg' : ''}" style="background:${r.color};width:${w(r.pct)};${r.pct < 0 ? `right:50%` : 'left:50%'}"></div>
      </div>
      <div class="race-val">${yen(r.value)}<small class="${signCls(r.pct)}">${signed(r.value - init)}（${pct(r.pct)}）</small></div>
    </div>`).join('') + `
    <div class="race-axis" aria-hidden="true"><span></span><span><b>− 減った</b><b>スタート 10万円</b><b>増えた ＋</b></span><span></span></div>`;
  $('#matchNote').innerHTML = 'なぜ日経平均と比べるの？　日経平均を買って何もしないのが、一番かんたんな投資だからです。プロでもこれに勝ち続けるのは難しいので、Claude の実力を測る「ものさし」にしています。';
}

// ---------- 今日の判断 ----------
const OUTLOOKS = ['弱気', '中立', '強気'];
const OUTLOOK_TIP = { 弱気: 'これから下がりそうだと考えている', 中立: '上か下か、まだはっきりしないと考えている', 強気: 'これから上がりそうだと考えている' };

function renderDecision(r) {
  if (!r) {
    $('#decision').innerHTML = '<p class="empty">まだ判断がありません。右上の「今日の判断をしてもらう」を押すと、Claude の初日が始まります。</p>';
    return;
  }
  const trades = (r.trades ?? []).filter((t) => t.status !== 'rejected');
  const sideLabel = (t) => (t.side === 'buy' ? '買い' : '売り');
  const main = trades.length
    ? `${trades.length}件の注文を出しました`
    : r.mode === 'trade' ? '売買はせず、様子を見ることにしました' : '今日は休場日。これまでの振り返りをしました';
  const list = trades.length ? `<ul class="order-list">${trades.map((t) => `
    <li><span class="side ${t.status === 'pending' ? 'wait' : t.side}">${sideLabel(t)}${t.status === 'pending' ? '（予約）' : ''}</span>
      <b>${esc(t.name)}</b><span class="num">${t.shares}株</span>
      ${t.status === 'pending' ? `<small class="note" style="margin:0">${esc(jpDate(t.fill_date))} ${esc(t.fill_time)} の最初の値段で売買します</small>` : `<span class="num">${yen(t.amount)}</span>`}
    </li>`).join('')}</ul>` : '';
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  $('#decision').innerHTML = `
    <div class="verdict">
      <div>
        <div class="verdict-date">${r.date === today ? '今日' : jpDate(r.date)}（${esc(jpDate(r.date))}）の判断</div>
        <p class="verdict-main">${main}</p>
      </div>
      ${r.outlook ? `<div>
        <div class="meter-label"><span class="t" tabindex="0" data-tip="相場がこれから上がりそうか下がりそうか、という Claude の見立て。">相場の見立て</span></div>
        <div class="meter" title="${esc(OUTLOOK_TIP[r.outlook] ?? '')}">${OUTLOOKS.map((o) => `<span class="${o === r.outlook ? 'on' : ''}">${o}</span>`).join('')}</div>
      </div>` : ''}
    </div>
    ${list}
    ${r.strategy ? `<p class="why"><b>理由と方針：</b>${esc(r.strategy)}</p>` : ''}
    <a class="read-more" href="#latestReport">Claude のくわしい解説を読む</a>`;
}

// ---------- お財布 ----------
const WALLET_COLORS = ['--claude', '--ma25', '--nikkei', '--down', '--up'];

function renderWallet(s) {
  const total = s.total || 1;
  const parts = [
    ...s.rows.map((r, i) => ({ name: r.name, ticker: r.ticker, value: r.value, pnl: r.pnl, pnlPct: r.pnlPct, color: `var(${WALLET_COLORS[i % WALLET_COLORS.length]})` })),
    { name: '現金', value: s.cash, color: 'var(--cash)' },
  ];
  const share = (v) => (v / total) * 100;
  const cashPct = share(s.cash);
  $('#walletLead').innerHTML = s.rows.length
    ? `総資産 <b class="num">${yen(s.total)}</b> のうち、<b>${(100 - cashPct).toFixed(0)}%</b> を株に、<b>${cashPct.toFixed(0)}%</b> を現金で持っています。`
    : 'いまは全部<b>現金</b>で持っています（株は買っていません）。';
  $('#walletBar').innerHTML = parts.filter((p) => p.value > 0)
    .map((p) => `<div style="flex:${p.value};background:${p.color}" title="${esc(p.name)} ${share(p.value).toFixed(1)}%"></div>`).join('');
  $('#walletLegend').innerHTML = parts.map((p) => `
    <li><i style="background:${p.color}"></i>
      <span>${esc(p.name)}${p.ticker ? ` <small>${esc(p.ticker)}${/^13\d\d\.T$/.test(p.ticker) ? '・<span class="t" tabindex="0" data-tip="日経平均と同じ動きをするように作られた商品。これを買うと、225社をまとめて少しずつ買ったのと同じ効果があります。">ETF</span>' : ''}</small>` : ''}</span>
      <span class="r"><b>${yen(p.value)}</b> <small>${share(p.value).toFixed(0)}%</small>
        ${p.pnl != null ? `<br><small class="${signCls(p.pnl)}"><span class="t" tabindex="0" data-tip="買った値段と今の値段の差。売るまでは確定しないので「含み」と言います。">含み損益</span> ${signed(p.pnl)}</small>` : ''}</span>
    </li>`).join('');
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
      { label: 'Claude', data: [s.initialCash, ...snaps.map((x) => x.total)], borderColor: css('--claude'), backgroundColor: css('--claude') },
      { label: '日経平均', data: [s.initialCash, ...snaps.map((x) => x.benchmark)], borderColor: css('--nikkei'), backgroundColor: css('--nikkei') },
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
        { label: '終値', data: hist.map((h) => h.close), borderColor: css('--nikkei'), backgroundColor: css('--nikkei') },
        { label: '5日移動平均', data: hist.map((h) => h.ma5), borderColor: css('--ink-2'), backgroundColor: css('--ink-2'), borderWidth: 1.5 },
        { label: '25日移動平均', data: hist.map((h) => h.ma25), borderColor: css('--ma25'), backgroundColor: css('--ma25'), borderWidth: 1.5 },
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
        { label: '前日の終値', data: bars.map(() => prev), borderColor: css('--ink-2'), borderWidth: 1, borderDash: [4, 4], pointRadius: 0, pointHoverRadius: 0 },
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
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  $('#intraTitle').textContent = !d.date || d.date === today ? '今日の日経平均' : `${jpDate(d.date)}の日経平均`;

  const n = d.nikkei;
  if (n.bars.length) {
    const s = n.summary;
    const ch = s.last.close - n.prevClose;
    const swing = s.high.close - s.low.close;
    $('#intraLead').innerHTML = `前の日より <b class="${signCls(ch)} num">${signed(ch).replace('円', '')}円（${pct((ch / n.prevClose) * 100)}）</b>${d.date === today && new Date().toLocaleTimeString('sv-SE', { timeZone: 'Asia/Tokyo' }) < '15:30' ? '（いま取引中）' : 'で終わりました'}。いちばん高いときと安いときの差は <b class="num">${fmt(swing)}円</b> でした。`;
    $('#intraNikkeiStats').innerHTML = `
      <span>始値 ${fmt(s.open.close)}（${s.open.time}）</span>
      <span>高値 ${fmt(s.high.close)}（${s.high.time}）</span>
      <span>安値 ${fmt(s.low.close)}（${s.low.time}）</span>
      <span>現在/終値 ${fmt(s.last.close)} ${diffText(s.last.close, n.prevClose, fmt)}</span>`;
    intraNikkeiChart = intradayChart($('#intraNikkei'), intraNikkeiChart, n.prevClose, n.bars.map((b) => ({ time: b.time, v: b.close })), '日経平均', css('--nikkei'), fmt);
  } else {
    $('#intraLead').textContent = '';
    $('#intraNikkeiStats').innerHTML = '<span>データがまだありません</span>';
    $('#intraNikkei').parentElement.hidden = true;
  }

  const p = d.portfolio;
  if (p?.bars.length) {
    const last = p.bars.at(-1).total;
    $('#intraPfStats').innerHTML = `<span>前日 ${yen(p.prevTotal)}</span><span>現在 ${yen(last)} ${diffText(last, p.prevTotal, fmt)}</span>`;
    intraPfChart = intradayChart($('#intraPf'), intraPfChart, p.prevTotal, p.bars.map((b) => ({ time: b.time, v: b.total })), 'Claude の総資産', css('--claude'), yen);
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

  if (empty) { $('#fcLatest').innerHTML = ''; $('#fcLatestHead').innerHTML = ''; fcChart?.destroy(); fcChart = null; return; }

  const latest = forecasts.at(-1);
  const last = latest.points.at(-1);
  const d1 = stats.byHorizon.find((x) => x.offset === 1);
  $('#fcLatestHead').innerHTML = `
    <div class="fc-head">
      <b>${esc(jpDate(latest.made_on))}の予測：「${esc(latest.direction)}」</b>
      <span>${esc(jpDate(last.date))}には <b class="num">${fmtN(last.predicted)}円</b> くらい（${fmtN(last.low)}〜${fmtN(last.high)}円）</span>
    </div>
    <p class="note">${d1?.count ? `これまでの成績：次の日の上がる・下がるを <b>${d1.count}回中 ${Math.round((d1.directionHitRate * d1.count) / 100)}回</b> 当てました（${d1.directionHitRate.toFixed(0)}%）。` : 'まだ答え合わせできた予測はありません。実際の終値が出ると、ここに成績が出ます。'}</p>`;
  $('#fcLatest').innerHTML = `
    <h3>予測の理由</h3>
    <div class="prose">${prose(latest.reason)}</div>
    ${forecastDaysTable(latest.points)}`;

  const past = forecasts.slice(0, -1);
  const shown = history.slice(-30); // 予測との差が見やすいよう直近30日に絞る
  const labels = [...new Set([...shown.map((h) => h.date), ...forecasts.flatMap((f) => f.points.map((p) => p.date))])]
    .filter((d) => d >= (shown[0]?.date ?? latest.made_on)).sort();
  const at = (pairs) => { const m = new Map(pairs); return labels.map((d) => m.get(d) ?? null); };

  // 日経平均（実際）はオレンジ、Claude の予測は青で統一
  const accent2 = css('--claude');
  const datasets = [
    { label: '実際の終値', data: at(history.map((h) => [h.date, h.close])), borderColor: css('--nikkei'), backgroundColor: css('--nikkei') },
    {
      label: '過去の予測（翌営業日）', data: at(past.map((f) => [f.points[0].date, f.points[0].predicted])),
      borderColor: accent2, backgroundColor: css('--sheet'), borderWidth: 2, showLine: false, pointRadius: 4, pointHoverRadius: 6,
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

// 各指標が「何なのか」「日経平均にどう効くのか」をひとことで
const WORLD_NOTES = {
  日経平均株価: '日本の代表的な225社の株価の平均。',
  '日経平均先物（CME・円建て）': '夜もアメリカで取引されている日経平均。明日の朝の始まり方のヒントになります。',
  ドル円: '1ドルが何円か。数字が上がる（円安）と輸出企業の株が上がりやすい。',
  NYダウ: 'アメリカの代表的な30社。前の晩に上がると、日本株も上がりやすい。',
  'S&P500': 'アメリカの大企業500社。アメリカ株全体の調子。',
  ナスダック総合: 'アメリカのハイテク企業が多い指数。',
  'フィラデルフィア半導体株指数(SOX)': 'アメリカの半導体株。東京エレクトロンなど日本の半導体株がつられて動きやすい。',
  'VIX（恐怖指数）': '投資家の不安の大きさ。20が目安で、30を超えると相場が荒れやすい。',
  米10年国債利回り: 'アメリカの長期金利。急に上がるとハイテク株が売られやすい。',
  WTI原油先物: '原油の値段。上がると物の値段が上がり、景気の心配につながることも。',
};

function renderWorld(s) {
  $('#world').innerHTML = s.world.map((w) => `
    <div>
      <div class="w-name">${esc(w.name)}</div>
      <div class="w-val"><b>${w.price?.toLocaleString(undefined, { maximumFractionDigits: 2 }) ?? '-'}</b>
        <span class="${signCls(w.changePct)}">${arrow(w.changePct)} ${pct(w.changePct)}</span></div>
      ${WORLD_NOTES[w.name] ? `<small>${esc(WORLD_NOTES[w.name])}</small>` : ''}
    </div>`).join('');
}

function renderPending(list) {
  $('#pending').innerHTML = list.length
    ? `<h3>予約中の注文</h3><p class="note">取引時間外に出した注文は、次の取引時間の最初の値段（<span class="t" tabindex="0" data-tip="その日（または前場・後場）の最初についた値段のこと。">寄付</span>）で売買されます。</p>${tradesTable(list)}`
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
  if (!r) return '<div class="report"><p class="empty">まだレポートがありません。右上のボタンを押して、Claude の初日の運用を始めよう！</p></div>';
  const outlookCls = r.outlook === '強気' ? 'bull' : r.outlook === '弱気' ? 'bear' : '';
  const trades = r.trades ?? [];
  // Claude が判断するまでの順番（見る → 調べる → 決める → 予測する）に並べる
  let n = 0;
  const step = (title) => `<h3><span class="step">${++n}</span>${title}</h3>`;
  return `
  <article class="report">
    <div class="report-head">
      <h2 style="margin:0">${esc(jpDate(r.date))}の Claude のレポート</h2>
      <span class="badge">${r.mode === 'trade' ? '売買した日' : `休場日の振り返り${r.market_date ? `（${esc(jpDate(r.market_date))}のデータ）` : ''}`}</span>
      ${r.outlook ? `<span class="badge ${outlookCls}">見立て: ${esc(r.outlook)}</span>` : ''}
    </div>
    <p class="note">Claude が「市場を見る → ニュースを調べる → 考えて決める → 予測する」の順で考えた記録です。</p>
    ${r.strategy ? `<p class="why"><b>運用方針：</b>${esc(r.strategy)}</p>` : ''}

    <section>${step('市場を見る：今日の日経平均はどうだった？')}
      <div class="prose">${prose(r.market_summary)}</div></section>

    ${r.news?.length ? `<section>${step('ニュースを調べる：何が起きた？')}${r.news.map((x) => `
      <div class="news-item"><b>${safeUrl(x.url) ? `<a href="${safeUrl(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a>` : esc(x.title)}</b>
      <div class="impact">${esc(x.impact)}</div></div>`).join('')}</section>` : ''}

    ${r.us_link ? `<section>${step('アメリカを見る：米国株・AI株とのつながり')}
      <div class="prose">${prose(r.us_link)}</div></section>` : ''}

    <section>${step('考えて決める：Claude の判断と理由')}
      <div class="thinking prose">${prose(r.thinking)}</div>
      <h3 style="margin-top:18px">この日の売買</h3>
      ${trades.length ? tradesTable(trades, false) : '<p class="note">売買なし（様子見）</p>'}</section>

    ${r.forecast ? `<section>${step(`予測する：この先5日の日経平均は「${esc(r.forecast.direction)}」`)}
      <div class="prose">${prose(r.forecast.reason)}</div>
      ${forecastDaysTable(r.forecast.points)}</section>` : ''}

    ${r.lessons?.length ? `<section><h3>今日おぼえる言葉</h3>${r.lessons.map((l) => `<div class="lesson"><b>${esc(l.term)}</b>${esc(l.explanation)}</div>`).join('')}</section>` : ''}

    ${r.chart_tip ? `<section><h3>nikkei225jp.com で見てみよう</h3><div class="tip prose">${prose(r.chart_tip)}</div></section>` : ''}

    ${r.next_watch ? `<section><h3>次の取引日に注目すること</h3><div class="prose">${prose(r.next_watch)}</div></section>` : ''}
  </article>`;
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
    renderHero(s);
    renderMatch(s);
    renderDecision(latest);
    renderWallet(s);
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
    loadHomeNews().catch(console.error);
  } catch (e) {
    $('#matchStory').textContent = `データを読み込めませんでした（${e.message}）。サーバーが動いているか確認して、ページを再読み込みしてください。`;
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

// ---------- 米国株・AI株とのつながり ----------
let ulData = null;
let ulIndex = '^GSPC';
let ulRateChart, ulCompareChart;
const usDay = (d) => `${jpDate(d)}の夜`;
const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
const moveWord = (n) => (n == null ? '-' : Math.abs(n) < 0.1 ? 'ほぼ横ばい' : n > 0 ? '上昇' : '下落');
const round2 = (n) => (n == null ? null : Math.round(n * 100) / 100 || 0); // -0.00% を出さない
/** 同じ向き:'same' / 逆:'diff' / どちらかがほぼ動かず:'flat' */
const linkKind = (us, jp) => (us == null || jp == null ? null : Math.abs(us) < 0.1 || jp === 0 ? 'flat' : Math.sign(us) === Math.sign(jp) ? 'same' : 'diff');
const KIND_BADGE = { same: '<span class="ul-badge same">● 同じ向き</span>', diff: '<span class="ul-badge diff">○ 逆の向き</span>', flat: '<span class="ul-badge flat">− 動かず</span>' };

/** 割合をことばにする（50%はコイン投げと同じ。60日くらいだと±8%くらいは偶然でもぶれる） */
function rateWord(r, short = false) {
  if (r == null) return short ? '-' : 'まだ数えられません';
  if (r >= 70) return short ? 'よく連動' : 'よく同じ向きに動いている';
  if (r >= 58) return short ? 'やや連動' : 'やや同じ向きに動きやすい';
  if (r > 35) return short ? 'ほぼ無関係' : 'ほとんど関係なし（コイン投げと同じくらい）';
  return short ? '逆向きが多い' : '逆に動きやすい';
}

// まずはここだけ：3つの答え
function renderUlAnswers(d) {
  const sp = d.indexes.find((i) => i.symbol === '^GSPC');
  const p = sp?.latest;
  const kind = p && linkKind(p.usPct, p.jpPct);
  const today = !p ? 'データを取得できませんでした'
    : kind === 'same' ? `昨夜のアメリカと同じ向き。<b>教科書どおり</b>の日です`
    : kind === 'diff' ? `昨夜のアメリカと<b>逆</b>。アメリカ以外の理由が強かった日です`
    : `昨夜のアメリカはほぼ動かず。日経平均は<b>日本の理由</b>で動いた日です`;
  const chips = d.themes.find((t) => t.id === 'chips');
  const rates = chips?.jp.map((j) => j.stats?.sameRate).filter((r) => r != null) ?? [];
  const avg = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
  const sr = sp?.stats?.sameRate;
  $('#ulAnswers').innerHTML = `
    <div><dt>今日は？</dt><dd>${kind ? KIND_BADGE[kind] : ''}<span>${today}</span></dd></div>
    <div><dt>ふだんは？</dt><dd><b class="ul-big num">${sr == null ? '-' : `${Math.round(sr)}%`}</b><span>S&amp;P500 と同じ向きに動いた日の割合。<b>${esc(rateWord(sr, true))}</b>です</span></dd></div>
    <div><dt>AI株は？</dt><dd><b class="ul-big num">${avg == null ? '-' : `${Math.round(avg)}%`}</b><span>${esc(chips?.leader.name ?? 'NVIDIA')} と日本の半導体株が同じ向きに動いた割合（平均）。<b>${esc(rateWord(avg, true))}</b>です</span></dd></div>`;
}

function ulStory(sp) {
  const p = sp?.latest;
  if (!p) return 'アメリカのデータを取得できませんでした。';
  return `${usDay(p.usDate)}のアメリカ（S&P500）は${moveWord(p.usPct)}（${pct(p.usPct)}）、${jpDate(p.date)}の日経平均は${moveWord(p.jpPct)}（${pct(p.jpPct)}）${sp.latestFinal ? '' : '（取引中の途中経過）'}。`;
}

function renderUlToday(d) {
  const sp = d.indexes.find((i) => i.symbol === '^GSPC');
  $('#ulStory').textContent = ulStory(sp);
  const tiles = d.indexes.filter((i) => i.latest).map((i) => ({ name: i.name, sub: usDay(i.latest.usDate), v: i.latest.usPct, note: i.note }));
  if (sp?.latest) tiles.push({ name: '日経平均', sub: jpDate(sp.latest.date) + (sp.latestFinal ? '' : '（途中）'), v: sp.latest.jpPct, note: '日本の代表的な225社', jp: true });
  $('#ulTiles').innerHTML = tiles.map((t) => `
    <div class="${t.jp ? 'ul-jp' : 'ul-us'}">
      <div class="w-name">${esc(t.name)} <small style="display:inline">${esc(t.sub)}</small></div>
      <div class="w-val"><b class="${signCls(t.v)}">${arrow(t.v)} ${pct(t.v)}</b></div>
      <small>${esc(t.note)}</small>
    </div>`).join('');
  $('#ulTodayNote').textContent = 'アメリカの取引は日本時間の朝6時（夏は5時）に終わるので、日本の取引日にはその前の晩のアメリカの結果が効きます。';
}

/** 半円メーター（SVG）。50%＝コイン投げの目盛り、70%以上＝よく連動の帯 */
function gaugeSVG(r) {
  const cx = 100, cy = 106, R = 80;
  const pt = (v, rad = R) => { const a = Math.PI * (1 - v / 100); return [(cx + rad * Math.cos(a)).toFixed(1), (cy - rad * Math.sin(a)).toFixed(1)]; };
  const arc = (from, to) => { const [x1, y1] = pt(from), [x2, y2] = pt(to); return `M${x1} ${y1} A${R} ${R} 0 0 1 ${x2} ${y2}`; };
  const v = Math.max(0, Math.min(100, r ?? 50));
  const [t1x, t1y] = pt(50, R - 14), [t2x, t2y] = pt(50, R + 14);
  return `
  <svg viewBox="0 0 200 128" role="img" aria-label="同じ向きに動いた割合 ${r == null ? '不明' : `${Math.round(r)}%`}">
    <path d="${arc(0, 100)}" class="g-track"/>
    <path d="${arc(70, 100)}" class="g-zone"/>
    <path d="${arc(0, v)}" class="g-value" pathLength="100" style="--len:${v}"/>
    <line x1="${t1x}" y1="${t1y}" x2="${t2x}" y2="${t2y}" class="g-tick"/>
    <text x="100" y="12" class="g-label" text-anchor="middle">50%＝コイン投げ</text>
    <text x="${pt(86, R + 22)[0]}" y="${pt(86, R + 22)[1]}" class="g-label zone" text-anchor="middle">よく連動</text>
    <g class="g-needle" style="--deg:${(v / 100) * 180}deg"><line x1="${cx - 40}" y1="${cy}" x2="${cx - R + 6}" y2="${cy}"/></g>
    <text x="100" y="100" class="g-num" text-anchor="middle">${r == null ? '-' : Math.round(r)}<tspan dx="2">%</tspan></text>
    <text x="20" y="124" class="g-end" text-anchor="middle">0%</text>
    <text x="180" y="124" class="g-end" text-anchor="middle">100%</text>
  </svg>
  <p class="ul-gauge-word">${esc(rateWord(r))}</p>`;
}

/** 60マスのドット表（月ごとに1行）。最新の途中経過の日は点滅 */
function renderUlDots(idx) {
  const items = idx.pairs.map((p) => ({ ...p, kind: linkKind(p.usPct, p.jpPct) }));
  if (idx.latest && !idx.latestFinal) items.push({ ...idx.latest, kind: linkKind(idx.latest.usPct, idx.latest.jpPct), live: true });
  // 1か月＝1行。マスの下に日付を書く（左から古い順）
  const months = new Map();
  items.forEach((p, i) => { const m = p.date.slice(0, 7); if (!months.has(m)) months.set(m, []); months.get(m).push({ ...p, i }); });
  const same = idx.pairs.filter((p) => linkKind(p.usPct, p.jpPct) === 'same').length;
  $('#ulDots').innerHTML = `
    <p class="ul-dots-head"><b class="num">${idx.pairs.length}</b>日中 <b class="num">${same}</b>日が <span class="ul-dot same" aria-hidden="true"></span> 同じ向き</p>
    ${[...months].map(([m, list]) => `
      <div class="ul-month-row">
        <span class="ul-month">${+m.slice(5)}月</span>
        <div class="ul-days">${list.map((p) => `
          <button type="button" class="ul-day" data-i="${p.i}" aria-label="${esc(`${md(p.usDate)}夜 ${idx.name} ${pct(p.usPct)} → ${md(p.date)} 日経 ${pct(p.jpPct)}`)}">
            <span class="ul-dot ${p.kind}${p.live ? ' live' : ''}"></span><small>${+p.date.slice(8)}</small>
          </button>`).join('')}</div>
      </div>`).join('')}
    <p class="ul-legend"><span><span class="ul-dot same"></span>同じ向き</span><span><span class="ul-dot diff"></span>逆の向き</span><span><span class="ul-dot flat"></span>アメリカがほぼ動かず</span>${items.at(-1)?.live ? `<span><span class="ul-dot ${items.at(-1).kind} live"></span>今日（取引中）</span>` : ''}</p>`;
  const show = (b) => {
    const p = items[+b.dataset.i];
    document.querySelectorAll('#ulDots .ul-day.on').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    $('#ulReadout').innerHTML = `${esc(md(p.usDate))}の夜 ${esc(idx.name)} <b class="${signCls(p.usPct)}">${pct(p.usPct)}</b> → ${esc(md(p.date))} 日経平均 <b class="${signCls(p.jpPct)}">${pct(p.jpPct)}</b>${p.live ? '（途中）' : ''}　${KIND_BADGE[p.kind] ?? ''}`;
  };
  document.querySelectorAll('#ulDots button.ul-day').forEach((b) => {
    b.addEventListener('mouseenter', () => show(b));
    b.addEventListener('focus', () => show(b));
    b.addEventListener('click', () => show(b));
  });
}

function renderUlBars(idx) {
  if (!$('#ulBarsMore').open) return; // 閉じているときは描かない（開いたときに描く）
  const pairs = idx.pairs;
  const opts = lineOpts((v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);
  opts.plugins.tooltip.callbacks.title = (it) => { const p = pairs[it[0].dataIndex]; return `${usDay(p.usDate)}（米）→ ${jpDate(p.date)}（日）`; };
  opts.scales.x.ticks.maxTicksLimit = 6;
  ulRateChart = replaceChart($('#ulRateChart'), ulRateChart, {
    type: 'bar',
    data: {
      labels: pairs.map((p) => p.date.slice(5)),
      datasets: [
        { label: `前の晩の${idx.name}`, data: pairs.map((p) => p.usPct), backgroundColor: css('--us') },
        { label: '翌日の日経平均', data: pairs.map((p) => p.jpPct), backgroundColor: css('--nikkei') },
      ],
    },
    options: { ...opts, datasets: { bar: { categoryPercentage: 0.8, barPercentage: 0.9 } } },
  });
}

function renderUlRate() {
  const idx = ulData.indexes.find((i) => i.symbol === ulIndex);
  $('#ulSeg').innerHTML = ulData.indexes.map((i) =>
    `<button type="button" data-sym="${esc(i.symbol)}" aria-pressed="${i.symbol === ulIndex}">${esc(i.name)}</button>`).join('');
  document.querySelectorAll('#ulSeg button').forEach((b) => b.addEventListener('click', () => { ulIndex = b.dataset.sym; renderUlRate(); }));
  $('#ulReadout').textContent = 'マスにさわると、その日の動きが出ます';
  if (!idx?.stats?.count) {
    $('#ulGauge').innerHTML = '<p class="empty">データを取得できませんでした</p>';
    $('#ulDots').innerHTML = '';
    return;
  }
  $('#ulGauge').innerHTML = gaugeSVG(idx.stats.sameRate);
  // 針と弧を0から動かす（次のフレームで目標の角度にする）
  const g = $('#ulGauge svg');
  g.classList.add('start');
  requestAnimationFrame(() => requestAnimationFrame(() => g.classList.remove('start')));
  renderUlDots(idx);
  renderUlBars(idx);
}

/** 線の最後の値に、丸と数字のラベルを付ける Chart.js プラグイン */
const endLabels = {
  id: 'endLabels',
  afterDatasetsDraw(chart) {
    const { ctx } = chart;
    chart.data.datasets.forEach((ds, i) => {
      const pt = chart.getDatasetMeta(i).data.at(-1);
      const v = ds.data.at(-1);
      if (!pt || v == null) return;
      ctx.save();
      ctx.fillStyle = ds.borderColor;
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2); ctx.fill();
      ctx.font = `700 12px ${getComputedStyle(document.body).fontFamily}`;
      ctx.textBaseline = 'middle';
      ctx.fillText(v.toFixed(0), pt.x + 8, pt.y);
      ctx.restore();
    });
  },
};

function renderUlCompare(rows) {
  if (!rows.length) {
    ulCompareChart?.destroy(); ulCompareChart = null;
    $('#ulCompareChart').parentElement.hidden = true;
    $('#ulCompareChips').innerHTML = '';
    return;
  }
  const last = rows.at(-1);
  const chip = (cls, name, v) => `<span class="${cls}">${name}<b class="num ${signCls(round2(v - 100))}">${arrow(round2(v - 100))} ${pct(round2(v - 100))}</b></span>`;
  $('#ulCompareChips').innerHTML = `<span class="ul-chips-label">この120日で</span>${chip('jp', '日経平均', last.jp)}${chip('us', 'S&amp;P500', last.us)}`;
  const opts = lineOpts((v) => v.toFixed(0));
  opts.layout = { padding: { right: 30 } };
  ulCompareChart = replaceChart($('#ulCompareChart'), ulCompareChart, {
    type: 'line',
    data: {
      labels: rows.map((r) => r.date.slice(5)),
      datasets: [
        { label: '日経平均', data: rows.map((r) => r.jp), borderColor: css('--nikkei'), backgroundColor: css('--nikkei') },
        { label: 'S&P500（前の晩）', data: rows.map((r) => r.us), borderColor: css('--us'), backgroundColor: css('--us') },
      ],
    },
    options: opts,
    plugins: [endLabels],
  });
}

function renderUlThemes(d) {
  const nasdaq = d.indexes.find((i) => i.symbol === '^IXIC');
  const chg = (raw) => { const v = round2(raw); return `<span class="num ul-chg ${signCls(v)}">${v == null ? '-' : `${arrow(v)} ${pct(v)}`}</span>`; };
  const usRow = (name, note, v) => `<li><div><b>${esc(name)}</b><small>${esc(note)}</small></div>${chg(v)}</li>`;
  const meter = (r, leader) => `
    <div class="ul-meter" role="img" aria-label="${esc(leader)}と同じ向きに動いた割合 ${r == null ? '不明' : `${Math.round(r)}%`}">
      <span class="ul-meter-track"><span class="ul-meter-mid"></span>${r == null ? '' : `<span class="ul-meter-dot" style="left:${Math.max(0, Math.min(100, r))}%"></span>`}</span>
      <b class="num">${r == null ? '-' : `${Math.round(r)}%`}</b>
    </div>`;
  $('#ulThemes').innerHTML = d.themes.map((t) => {
    const us = t.us.length
      ? t.us.map((u) => usRow(u.name, u.note, u.changePct)).join('')
      : usRow('ナスダック', 'ハイテク・AI企業が多い指数', nasdaq?.latest?.usPct);
    const jp = t.jp.map((j) => {
      const kind = j.latest && linkKind(j.latest.usPct, j.latest.jpPct);
      return `
      <li class="ul-jp-row">
        <div class="ul-jp-top"><div><b>${esc(j.name)}</b><small>${esc(j.note)}</small></div>${chg(j.changePct)}</div>
        <div class="ul-jp-bottom">
          <span class="ul-meter-cap">${esc(t.leader.name)}と同じ向き</span>${meter(j.stats?.sameRate, t.leader.name)}
          <span class="ul-today">今日 ${kind ? KIND_BADGE[kind] : '-'}</span>
        </div>
      </li>`;
    }).join('');
    return `
    <div class="ul-theme">
      <h3>${esc(t.name)}</h3>
      <p class="note">${esc(t.why)}</p>
      <div class="ul-cols">
        <div class="ul-side us"><h4>アメリカ（前の晩）</h4><ul class="ul-list">${us}</ul></div>
        <div class="ul-flow" aria-hidden="true"><span>つられる</span></div>
        <div class="ul-side jp"><h4>日本株（今日）</h4><ul class="ul-list">${jp}</ul></div>
      </div>
    </div>`;
  }).join('');
}

async function loadUsLink() {
  $('#ulWarn').hidden = true;
  const latest = api('/api/reports/latest').catch(() => null);
  try {
    ulData = await api('/api/us-link');
    renderUlAnswers(ulData);
    renderUlToday(ulData);
    renderUlRate();
    renderUlCompare(ulData.compare);
    renderUlThemes(ulData);
  } catch (e) {
    $('#ulWarn').hidden = false;
    $('#ulWarn').textContent = `⚠️ アメリカのデータを読み込めませんでした（${e.message}）。少し待ってから開き直してください。`;
    $('#ulAnswers').innerHTML = '';
    $('#ulStory').textContent = '';
  }
  const r = await latest;
  $('#ul-claude').hidden = !r?.us_link;
  if (r?.us_link) {
    $('#ulClaudeDate').textContent = `${jpDate(r.date)}のレポートより`;
    $('#ulClaude').innerHTML = prose(r.us_link);
  }
}
$('#ulBarsMore').addEventListener('toggle', () => {
  const idx = ulData?.indexes.find((i) => i.symbol === ulIndex);
  if (idx?.pairs?.length) renderUlBars(idx);
});

// ---------- 今週の出来事（ニュース） ----------
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
const nwDay = (d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}(${WEEK[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;
const NW_DIR = { 上がりやすい: ['up', '↑'], 下がりやすい: ['down', '↓'], 結果しだい: ['', '↕'] };
const nwStars = (n) => '★'.repeat(n) + '☆'.repeat(3 - n);
const nwUpdated = (iso) => {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 更新`;
};

/** ホームの一番上：重要なものから最大5件、日付順に1行ずつ */
function renderHomeNews(news) {
  if (!news?.events?.length) {
    $('#nwHomeHeadline').textContent = 'まだありません。「ニュース」タブの「ニュースを更新」を押すと、今週の予定と出来事を Claude が調べます。';
    $('#nwHomeRows').innerHTML = '';
    $('#nwHomeNote').textContent = '';
    return;
  }
  const top = [...news.events].sort((a, b) => b.importance - a.importance).slice(0, 5)
    .sort((a, b) => `${a.date} ${a.time || '99:99'}`.localeCompare(`${b.date} ${b.time || '99:99'}`));
  $('#nwHomeHeadline').textContent = news.headline || '';
  $('#nwHomeRows').innerHTML = top.map((e) => {
    const [cls, ar] = NW_DIR[e.direction] ?? NW_DIR.結果しだい;
    return `<li class="${e.kind === '起きた' ? 'past' : ''} ${e.seen ? 'seen' : ''}">
      <span class="nw-day num">${nwDay(e.date)}${e.time ? ` <small>${esc(e.time)}</small>` : ''}</span>
      <span class="nw-kind">${esc(e.kind)}</span>
      <span class="nw-title">${nwMark(e)}${esc(e.title)}</span>
      <span class="nw-dir ${cls}" title="日経平均への影響">${ar} ${esc(e.direction)}</span>
    </li>`;
  }).join('');
  const unseen = news.events.filter((e) => !e.seen).length;
  $('#nwHomeNote').textContent = `${nwUpdated(news.created_at)}　・全${news.events.length}件（まだ見ていない${unseen}件）`;
}

/** 見出しの前に付ける印：まだ見ていない新着は NEW、見終わったものは 済み */
const nwMark = (e) => (e.seen ? '<span class="nw-mark seen">済み</span>' : e.isNew ? '<span class="nw-mark new">NEW</span>' : '');

let nwData = null; // いま表示しているニュース（「見た」ボタンで書き換える）
// 表示の切りかえ（すべて／まだ見ていない／NEWだけ）。選んだものはブラウザに覚えておく
const NW_FILTERS = {
  all: { label: '', test: () => true },
  unseen: { label: 'まだ見ていない', test: (e) => !e.seen },
  new: { label: 'NEWの', test: (e) => e.isNew },
};
// ブラウザの保存領域が使えない環境（プライベートモードなど）でも止まらないようにする
const store = {
  get(k) { try { return globalThis.localStorage?.getItem(k) ?? null; } catch { return null; } },
  set(k, v) { try { globalThis.localStorage?.setItem(k, v); } catch { /* 覚えられなくても表示はできる */ } },
};
let nwFilter = Object.hasOwn(NW_FILTERS, store.get('nwFilter') ?? '') ? store.get('nwFilter') : 'all';

function nwItem(e, i) {
  const [cls, ar] = NW_DIR[e.direction] ?? NW_DIR.結果しだい;
  const url = safeUrl(e.url);
  return `<article class="nw-item ${e.kind === '起きた' ? 'past' : ''} ${e.seen ? 'seen' : ''}">
    <div class="nw-meta">
      ${nwMark(e)}
      <span class="nw-day num">${nwDay(e.date)}${e.time ? ` ${esc(e.time)}` : ''}</span>
      <span class="badge">${esc(e.category)}</span>
      <span class="nw-stars" aria-label="重要度${e.importance}">${nwStars(e.importance)}</span>
    </div>
    <h3>${esc(e.title)}</h3>
    ${e.what ? `<p>${esc(e.what)}</p>` : ''}
    <div class="nw-impact"><b>株への関わり</b>${esc(e.impact)}</div>
    <div class="nw-foot">
      <span class="nw-dir ${cls}">日経平均 ${ar} ${esc(e.direction)}</span>
      ${(e.affects ?? []).map((a) => `<span class="nw-aff">${esc(a)}</span>`).join('')}
      ${url ? `<a href="${url}" target="_blank" rel="noopener">出典</a>` : ''}
      <button type="button" class="nw-seen-btn" data-i="${i}" aria-pressed="${e.seen}">${e.seen ? '✓ 済み（戻す）' : '見た ✓'}</button>
    </div>
  </article>`;
}

function renderNews(d) {
  const news = d?.news;
  nwData = d;
  $('#nwHeadline').textContent = news?.headline ?? '';
  $('#nwUpdated').textContent = news ? nwUpdated(news.created_at) : '';
  const events = news?.events ?? [];
  const unseen = events.filter((e) => !e.seen).length;
  const fresh = events.filter((e) => e.isNew).length;
  $('#nwCount').hidden = !events.length;
  $('#nwCount').innerHTML = `まだ見ていない <b>${unseen}件</b> / 全${events.length}件${fresh ? `（うち今回の更新で増えた NEW ${fresh}件）` : ''}`;
  $('#nwFilter').hidden = !events.length;
  for (const b of $('#nwFilter').querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.f === nwFilter);
  // 番号は events の中の位置（「見た」ボタンでどのニュースかを知るため）
  const items = events.map((e, i) => [e, i]).filter(([e]) => NW_FILTERS[nwFilter].test(e));
  const upcoming = items.filter(([e]) => e.kind === '予定');
  const past = items.filter(([e]) => e.kind !== '予定').reverse(); // 新しい順
  const empty = (msg) => `<p class="empty">${msg}</p>`;
  const none = !news ? '「ニュースを更新」を押すと、今週の予定と出来事を Claude が調べます（2〜3分）'
    : nwFilter !== 'all' ? `${NW_FILTERS[nwFilter].label}ニュースはありません` : null;
  $('#nwUpcoming').innerHTML = upcoming.length ? upcoming.map(([e, i]) => nwItem(e, i)).join('') : empty(none ?? '予定は見つかりませんでした');
  $('#nwPast').innerHTML = past.length ? past.map(([e, i]) => nwItem(e, i)).join('') : empty(none ?? '大きな出来事は見つかりませんでした');
  renderNewsJob(d?.job, d?.runBusy);
}

$('#nwFilter').addEventListener('click', (ev) => {
  const f = ev.target.closest('button')?.dataset.f;
  if (!Object.hasOwn(NW_FILTERS, f ?? '')) return;
  nwFilter = f;
  store.set('nwFilter', f);
  if (nwData) renderNews(nwData);
});

// 「見た ✓」：済みを付ける／外す（先に画面を変えて、保存に失敗したら元に戻す）
$('#tab-news').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('.nw-seen-btn');
  const e = btn && nwData?.news?.events?.[+btn.dataset.i];
  if (!e) return;
  const before = { seen: e.seen, isNew: e.isNew };
  const seen = !e.seen;
  Object.assign(e, { seen, isNew: false });
  renderNews(nwData);
  try {
    const r = await api('/api/news/seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: e.url, date: e.date, title: e.title, seen }),
    });
    if (!r.ok) throw new Error(r.reason);
  } catch (err) {
    console.error(err);
    alert('保存できませんでした。もう一度押してください');
    Object.assign(e, before);
    renderNews(nwData);
  }
  loadHomeNews().catch(console.error);
});

function renderNewsJob(j, runBusy) {
  const running = j?.running;
  $('#nwRefresh').disabled = !!(running || runBusy);
  $('#nwRefresh').textContent = running ? '更新中…' : runBusy ? '今日の判断の実行中' : 'ニュースを更新';
  $('#nwProgress').hidden = !running && !j?.error;
  if (running || j?.error) {
    $('#nwStage').textContent = j.error ? `エラー: ${j.error}（もう一度押せます）` : j.stage;
    $('#nwLog').innerHTML = j.logs.map((l) => `<li>${esc(l.msg)}</li>`).join('');
    $('#nwProgress .spinner').style.display = running ? '' : 'none';
  }
}

let nwPolling = null;
function pollNews() {
  if (nwPolling) return;
  nwPolling = setInterval(async () => {
    let j;
    try { j = await api('/api/news/job'); } catch { return; }
    renderNewsJob(j);
    if (!j.running) {
      clearInterval(nwPolling);
      nwPolling = null;
      loadNews();
      loadHomeNews().catch(console.error);
    }
  }, 2000);
}

async function loadHomeNews() {
  const d = await api('/api/news');
  renderHomeNews(d?.news);
  if (d?.job?.running) pollNews();
}

async function loadNews() {
  const d = await api('/api/news');
  renderNews(d);
  if (d?.job?.running) pollNews();
}

$('#nwMore').addEventListener('click', () => showTab('news'));
$('#nwRefresh').addEventListener('click', async () => {
  if (!confirm('今週の出来事を Claude に調べてもらいますか？\n（2〜3分かかります・Claude の利用量を使います）')) return;
  $('#nwRefresh').disabled = true;
  try {
    const r = await api('/api/news/refresh', { method: 'POST' });
    if (!r.ok) { alert(r.reason ?? r.error); loadNews(); return; }
  } catch (e) {
    console.error(e);
  }
  pollNews();
});

const loaders = { home: loadHome, news: loadNews, reports: loadReports, uslink: loadUsLink, trades: loadTrades, glossary: loadGlossary, guide: loadGuide };

// ダークモード切替時にグラフの色を更新
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  loadHome();
  if ($('#tab-uslink').classList.contains('active')) loadUsLink();
});

loadHome();
