// Claude Code をヘッドレスモード（claude -p）で動かして、今日の判断をもらう
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PROMPT_TEMPLATE = readFileSync(fileURLToPath(new URL('./prompt.md', import.meta.url)), 'utf8');
const TIMEOUT_MS = 15 * 60 * 1000;

// Claude に返してほしい JSON の形（JSON Schema）
export const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['outlook', 'market_summary', 'news', 'us_link', 'analysis', 'strategy', 'orders', 'forecast', 'lessons', 'chart_tip', 'next_watch'],
  properties: {
    forecast: {
      type: 'object',
      additionalProperties: false,
      required: ['direction', 'reason', 'days'],
      properties: {
        direction: { type: 'string', enum: ['上昇', '下落', '横ばい'], description: '5取引日後までの全体的な方向' },
        reason: { type: 'string', description: '予測の根拠（初心者向けに）' },
        days: {
          type: 'array',
          minItems: 5,
          maxItems: 5,
          description: '次の取引日から5取引日分の日経平均の終値予測',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['close', 'low', 'high'],
            properties: {
              close: { type: 'number', description: '最も可能性が高いと考える終値' },
              low: { type: 'number', description: '80%の確率でこれより上になる下限' },
              high: { type: 'number', description: '80%の確率でこれより下になる上限' },
            },
          },
        },
      },
    },
    outlook: { type: 'string', enum: ['強気', '中立', '弱気'], description: '今の相場に対するスタンス' },
    market_summary: { type: 'string', description: '今日の日経平均の動きとその理由（3〜6文）' },
    news: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'impact'],
        properties: {
          title: { type: 'string' },
          impact: { type: 'string', description: 'このニュースが株価にどう影響するか、初心者向けに' },
          url: { type: 'string' },
        },
      },
    },
    us_link: { type: 'string', description: '前の晩の米国株・AI株が今日の日本株にどう影響したかの解説（初心者向け、3〜6文）' },
    analysis: { type: 'string', description: '今日の判断の根拠を解説する読者向けコラム。段落は改行で区切る' },
    strategy: { type: 'string', description: '現在の運用方針（1〜3文）' },
    orders: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ticker', 'side', 'shares', 'reason'],
        properties: {
          ticker: { type: 'string', description: '例: 7203.T' },
          side: { type: 'string', enum: ['buy', 'sell'] },
          shares: { type: 'integer', minimum: 1 },
          reason: { type: 'string' },
        },
      },
    },
    lessons: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['term', 'explanation'],
        properties: { term: { type: 'string' }, explanation: { type: 'string' } },
      },
    },
    chart_tip: { type: 'string' },
    next_watch: { type: 'string' },
  },
};

// 「今週の出来事」の JSON の形（ニュース専用の呼び出しで使う）
export const NEWS_CATEGORIES = ['経済指標', '中央銀行', '決算', '企業', '政治・地政学', 'その他'];
export const NEWS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'events'],
  properties: {
    headline: { type: 'string', description: '今週の相場の注目点を2〜3文で（初心者向け）' },
    events: {
      type: 'array',
      maxItems: 15,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['date', 'kind', 'category', 'title', 'what', 'impact', 'affects', 'direction', 'importance', 'url'],
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD（日本時間）' },
          time: { type: 'string', description: 'HH:MM（日本時間）。わからなければ空文字' },
          kind: { type: 'string', enum: ['予定', '起きた'] },
          category: { type: 'string', enum: NEWS_CATEGORIES },
          title: { type: 'string', description: '短い見出し（30字くらいまで）' },
          what: { type: 'string', description: '何が起きる／起きたか（1〜2文）' },
          impact: { type: 'string', description: '株にどう関わるか。「A → B → 日経平均」の流れで、初心者向けに2〜4文' },
          affects: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '影響しそうな指数・為替・銘柄（例: 日経平均, S&P500, ナスダック, SOX, ドル円, アドバンテスト）' },
          direction: { type: 'string', enum: ['上がりやすい', '下がりやすい', '結果しだい'], description: '日経平均への影響の向き' },
          importance: { type: 'integer', minimum: 1, maximum: 3, description: '3が一番重要' },
          url: { type: 'string', description: '出典 URL（必須）' },
        },
      },
    },
  },
};

export function buildPrompt(vars, template = PROMPT_TEMPLATE) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? `{{${k}}}`));
}

/**
 * claude -p を起動して構造化された判断（JSON）を受け取る。
 * @param {string} prompt
 * @param {(msg:string)=>void} onProgress  検索などの途中経過を通知
 */
// 実行中の claude プロセス（サーバーを止めるときに一緒に止める）
const running = new Set();
export function killRunningClaude() {
  for (const c of running) c.kill('SIGTERM');
}

// 一時的な通信エラー・混雑など、待ってやり直せば直りそうなエラー
const TRANSIENT = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|Connection (dropped|error)|overloaded|529|50[234]|rate.?limit|timed? ?out/i;
const MAX_ATTEMPTS = 3;

export async function askClaude(prompt, onProgress = () => {}, { schema = DECISION_SCHEMA } = {}) {
  // CLAUDE_MODEL 環境変数でモデルを指定できる（未指定なら契約内で最強の Opus）
  let model = process.env.CLAUDE_MODEL || 'opus';
  let switchedModel = false;

  for (let attempt = 1; ; attempt++) {
    try {
      return await runClaudeOnce(prompt, onProgress, model, schema);
    } catch (e) {
      // まれに安全フィルターが普通の内容を誤検知することがあるので、その場合だけ別モデルで1回やり直す
      if (/safeguards flagged/i.test(e.message) && !switchedModel && model !== 'sonnet') {
        onProgress('⚠️ 安全フィルターの誤検知が出たので、Sonnet モデルでやり直します');
        model = 'sonnet';
        switchedModel = true;
        continue;
      }
      // 通信エラーなら少し待ってやり直す（30秒 → 60秒）
      if (TRANSIENT.test(e.message) && attempt < MAX_ATTEMPTS) {
        const wait = 30 * attempt;
        onProgress(`⚠️ 通信エラーが出ました（${attempt}回目）。${wait}秒後にやり直します`);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      throw e;
    }
  }
}

function runClaudeOnce(prompt, onProgress, model, schema) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--tools', 'WebSearch,WebFetch',          // 使えるツールを検索・閲覧だけに制限
      '--allowedTools', 'WebSearch,WebFetch',
      '--strict-mcp-config',                     // 外部の MCP サーバーは読み込まない
      '--no-session-persistence',
      '--json-schema', JSON.stringify(schema),
      ...(model ? ['--model', model] : []),
      // CLAUDE_EFFORT 環境変数で考える深さを指定できる（未指定なら high）
      '--effort', process.env.CLAUDE_EFFORT || 'high',
    ];

    let child;
    try {
      child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      running.add(child);
    } catch (e) {
      return reject(new Error(`claude コマンドを起動できませんでした: ${e.message}`));
    }

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Claude の応答が15分以内に返ってきませんでした'));
    }, TIMEOUT_MS);

    let buf = '';
    let stderr = '';
    let finalEvent = null;

    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        handleEvent(ev);
      }
    });

    function handleEvent(ev) {
      if (ev.type === 'assistant' && !ev.parent_tool_use_id) {
        for (const c of ev.message?.content ?? []) {
          if (c.type !== 'tool_use') continue;
          if (c.name === 'WebSearch') onProgress(`🔍 検索中: 「${c.input?.query}」`);
          else if (c.name === 'WebFetch') onProgress(`📄 記事を読んでいます: ${c.input?.url}`);
          else if (c.name === 'StructuredOutput') onProgress('✍️ レポートをまとめています');
        }
      }
      if (ev.type === 'result') finalEvent = ev;
    }

    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT'
        ? 'claude コマンドが見つかりません。Claude Code をインストールしてログインしてください'
        : e.message));
    });

    child.on('close', (code) => {
      running.delete(child);
      clearTimeout(timer);
      if (finalEvent?.structured_output) return resolve(finalEvent.structured_output);
      // 念のため: result が JSON 文字列で返ってきた場合
      if (typeof finalEvent?.result === 'string') {
        try { return resolve(JSON.parse(finalEvent.result)); } catch { /* fallthrough */ }
      }
      reject(new Error(`Claude から判断を受け取れませんでした (exit ${code}) ${finalEvent?.result ?? stderr}`.slice(0, 800)));
    });

    child.stdin.end(prompt);
  });
}
