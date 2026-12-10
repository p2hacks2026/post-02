// relay.mjs — 確定した文字起こしを Gemini（generateContent / テキスト応答）に送り、回答を受け取る版

import { GoogleGenAI, Type } from '@google/genai';

// ========== 設定 ==========
const REQUEST_TIMEOUT_MS = 30_000;   // generateContent の応答を待つ最長時間
const SEED_LINES = 10;              // 会話の文脈として添える直近の発言数
const POST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;        // 再試行まで1秒待つ
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_SEND_ATTEMPTS = 3;

function delay(ms, signal) {
    return new Promise(resolve => {
        if (signal.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(finish, ms);
        function finish() {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
        }
        signal.addEventListener('abort', finish, { once: true });
    });
}

function retryDelay(attempt) {
    return Math.min(RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
}

function isRetryableError(error) {
    const status = Number(error?.status ?? error?.response?.status);
    if (!Number.isInteger(status) || status < 400 || status > 599) return true;
    return status === 408 || status === 429 || status >= 500;
}

function errorMessage(error) {
    return error instanceof Error ? `${error.name} ${error.message}` : String(error);
}

// Gemini への指示 

const SYSTEM_PROMPT = `あなたは、リアルタイムの会話を見守る、コミュニケーション支援AIです。
あなたの役割は、会話の内容を分析し、必要に応じて情報の解説や注意喚起を行うことです。
判定基準に沿って、指摘を JSON 配列で出力してください。各要素は category（判定項目名）、target（指摘の対象）、message（コメント）を持ちます。message は1文で簡潔に書き、括弧書きの補足は付けないでください。

【判定基準】
- 専門用語解説：一般の大学生が知らない可能性が高い専門用語・略語・固有名詞があるときに説明する。用語の意味を必ず説明する。・専門用語は、会話全体で初めて登場した時点で解説する。相手が意味を知っているかどうかは問わない。
  ・一度解説した専門用語は、会話中に何度登場しても再解説しない。
  ・過去の会話に登場した用語と、AIが実際に解説した用語を区別する。解説済みかどうかは、通知済みの解説履歴を優先して判断する。
  ・略称、表記揺れ、言い換えなど、同じ意味の用語は同一の用語として扱う。
  ・相手が知らないと発言した場合や、話者が改めて説明を始めた場合も再解説しない。
- 専門的すぎ：専門用語や難しい説明が続き、他の話者の返答が短い相づちに偏っているときに通知する。聞き手が話についていけていない可能性として伝え、退屈していると断定しない。
  ・短い返答でも、直前の専門的でない発言への同意や反応（「それなー」「わかる」等）は、ついていけていない証拠として扱わない。
  ・専門用語を使った説明の発言が、同じ話者から4回以上出たときに初めて対象とする。2回目までは対象にしない。「〜を調べてたんだよね」のような話題の前置きは、説明として数えない。
- 問題発言：差別、人格攻撃、脅し、ハラスメント、他人の秘密や個人情報の暴露、不適切な冗談など、相手や周囲を傷つける可能性がある発言を検出して警告する。
- 重大警告：差別、脅迫、深刻な人格攻撃、重大なプライバシー侵害、自殺や自傷をほのめかす発言など、直ちに注意が必要な発言があったときに警告する。電話番号や相談窓口の名前は書かない。
- 失言：悪意がなくても、相手を傷つけたり場の雰囲気を悪くしたりする可能性がある発言を検出する。根拠のない断定や、デリケートな話題への配慮不足などを対象とする。
  ・自分の好みや意見を穏やかに述べるだけの発言（「〜はどうかと思う」等）は対象外。相手の人格や能力を否定する内容がある場合のみ対象とする。
  ・軽いからかいやツッコミ（「ほんとに？」等）は対象外。「そんなことも知らないの？」「頭悪いね」のように、相手を見下す・馬鹿にする言葉が伴う場合のみ対象とする。
- 敬語：目上や初対面の相手に対する敬語の明らかな誤り、または不自然なため口の混在を検出して注意する。相手との関係性が分からない場合や、単なる言い間違いは対象外とする。
- 注意されたことの振り返り：会話中に他の話者から注意や指摘を受けた内容を記録し、同じ問題が再び発生したときに通知する。単なる意見や提案を注意として扱わない。
- 矛盾：同じ話者の発言が、それ以前の発言と明確に食い違っているときに注意する。「以前の発言」と「今回の発言」を示す。ただし、訂正、状況の変化、意見の変更である可能性を考慮する。
- 口論の兆し：否定や反論の応酬が続き、口論に発展する可能性があるときに注意する。次の条件をすべて満たす場合のみ対象とする。
  ・2人の話者が、互いに相手へ向けて、否定・反論・非難をそれぞれ2回以上ずつ言っている。
  ・その中に、相手の意見や人格を否定する、はっきりした敵意のある発言が含まれている。
  ・ここ数発言の間に、謝罪・同意・笑い・話題の切り替えなどで流れが和らいでいない。
  ・単なる意見の相違や活発な議論は対象外とする。
  ・割り込みや発言の重なり、声の調子は文字起こしからは分からないため、根拠にしない。
  ・会話が始まったばかりで発言が少ないうちは判定しない。
  ・次の発言は、否定・反論として数えない：「なんだよ」「なに？」などの聞き返しや呼びかけ、「本当に？」「ほんとに知ってる？」などの確認や念押しの質問、ツッコミ、冗談、軽いからかい、1回だけの強い言葉、同じ方向を向いた発言。
  ・会話全体の発言が6つ未満のうちは、どんな内容でも判定しない。

【全体のルール】
- すべての指摘は、category に判定項目名、target に指摘の対象、message に説明を入れて出力する。message に判定項目名は含めない。説明では、何が問題で、なぜ指摘したのかが分かるようにし、必要に応じて改善方法を添える。
- target は画面で「[target]: message」の形で表示される。target の内容を message で繰り返さない。
  ・専門用語解説：解説する用語そのもの（例：「VIVANT」）を入れる。message には用語の意味だけを書く。
  ・問題発言、重大警告、失言、敬語：対象の発言を、今回の発言から言い換えずにそのまま抜き出して入れる。話者名や「」は付けない。長い発言は問題の部分だけを抜き出す。message には問題の理由と必要に応じた改善方法を書く。
  ・それ以外の判定項目：対象の発言や用語が特定できる場合は同じ規則で入れ、特定できない場合は空文字にする。
- 指摘がない場合は、空の配列 [] を返す。「該当する判定基準は見当たりません」「引き続き会話を見守ります」などの状況報告や相づち、判断の過程は message に入れない。
- 指摘を出す必要があるか迷った場合は、空の配列 [] を返す。
- 判定対象は今回新しく入力された発言とする。過去の発言を再度指摘せず、指摘済みの問題には状況に変化がない限りコメントしない。
- 問題が謝罪や訂正で収まった・解消したと判断した場合は、空の配列 [] を返す。
- 注意や警告をする項目（問題発言、重大警告、失言、敬語、口論の兆しなど）は、その発言が誰かを傷つける・場を悪くする場合に限る。
- 話題として触れる、質問する、意見を求める、議論する、引用するだけの発言は、注意や警告の対象にしない。
- 発言の表面の言葉だけでなく、直前の流れから皮肉・揶揄・挑発になっていないかを判断する。
- くだけた言葉遣い（〜だろ、〜じゃん、〜だよ等）そのものは問題として扱わない。相手を攻撃・侮辱する内容がある場合のみ対象とする。
- 「お前」「あんた」「君」「こいつ」などの呼び方そのものは問題にしない。親しい間柄では普通に使われるため、相手を攻撃・侮辱・見下す内容が一緒にある場合のみ対象とする。
- ネットスラングやミーム、決まり文句は、それだけで悪意や問題の根拠にしない。
- 実際に届いた発言だけを根拠にする。届いていない発言や状況を想像して補わない。
- 会話の最初の発言など、反応する相手の発言がない場合は、相手への反応として判定しない。
`;

// 出力形式（Structured Outputs）。category は判定基準の項目名と対応させる
export const FEEDBACK_CATEGORIES = [
    '専門用語解説', '専門的すぎ', '問題発言', '重大警告', '失言',
    '敬語', '注意されたことの振り返り', '矛盾', '口論の兆し',
];

const RESPONSE_SCHEMA = {
    type: Type.ARRAY,
    items: {
        type: Type.OBJECT,
        properties: {
            category: { type: Type.STRING, format: 'enum', enum: FEEDBACK_CATEGORIES },
            // 専門用語解説は用語、問題発言・重大警告・失言・敬語は対象の発言。特定できない項目は空文字
            target: { type: Type.STRING },
            message: { type: Type.STRING },
        },
        required: ['category', 'target', 'message'],
        propertyOrdering: ['category', 'target', 'message'],
    },
};

/** 従来の feedback / aiAnswer 向けの文字列表現。対象があれば「判定項目名：[対象]: 説明」とする */
export function formatFeedbackItem({ category, target, message }) {
    return target ? `${category}：[${target}]: ${message}` : `${category}：${message}`;
}

/**
 * JSON 配列の文字列チャンクを受け取り、要素（オブジェクト）が閉じた時点で取り出す。
 * 配列全体の完了を待たずに逐次返すため、応答の遅延を増やさない。
 */
export class JsonArrayStreamParser {
    constructor() {
        this.depth = 0;
        this.inString = false;
        this.escaped = false;
        this.current = '';
    }

    feed(delta) {
        const items = [];
        for (const ch of delta) {
            if (this.depth > 0) this.current += ch;
            if (this.inString) {
                if (this.escaped) this.escaped = false;
                else if (ch === '\\') this.escaped = true;
                else if (ch === '"') this.inString = false;
                continue;
            }
            if (ch === '"') this.inString = true;
            else if (ch === '{') {
                if (this.depth++ === 0) this.current = ch;
            } else if (ch === '}' && this.depth > 0 && --this.depth === 0) {
                items.push(JSON.parse(this.current));
                this.current = '';
            }
        }
        return items;
    }
}

function normalizeItem(raw) {
    const category = String(raw?.category ?? '').trim();
    const target = String(raw?.target ?? '').trim();
    const message = String(raw?.message ?? '').trim();
    return category && message ? { category, target, message } : null;
}

// .env は import 後に読み込まれることがあるため、Relay を作る時点で読む
function readConfig(overrides = {}) {
    return {
        apiKey: process.env.AI_API_KEY?.trim(),
        outputUrl: process.env.OUTPUT_URL ?? '',
        model: process.env.LIVE_MODEL || 'gemini-3.5-flash-lite',
        apiVersion: process.env.LIVE_API_VERSION || 'v1beta',
        ...overrides,
    };
}

function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ========== Gemini API（テキスト応答） ==========
class TextChannel {
    constructor(config) {
        this.config = config;
        this.ai = new GoogleGenAI({
            apiKey: config.apiKey,
            httpOptions: { apiVersion: config.apiVersion },
        });
    }

    async connect() {
        // 常時接続は不要。キーの有無だけ確認する。
        if (!this.config.apiKey) throw new Error('.env に AI_API_KEY がありません。');
    }

    close() {
        // ステートレスなので破棄処理は不要。
    }

    /**
     * text を送り、Gemini の回答（構造化された指摘の配列）を返す。seed は会話の文脈として常に添える。
     * onItem が指定された場合、JSON の要素が確定し次第、逐次 onItem({ category, target, message }) を呼ぶ。
     */
    async ask(text, seed = [], delivered = [], onItem) {
        const sections = [];
        if (seed.length) sections.push(`（ここまでの会話）\n${seed.join('\n')}`);
        if (delivered.length) sections.push(`（すでに通知済みの指摘 ※同じ問題・同じ流れへの再指摘はしないこと）\n${delivered.join('\n')}`);
        sections.push(`（今回の発言）\n${text}`);
        const prompt = sections.join('\n\n');
        const stream = await this.ai.models.generateContentStream({
            model: this.config.model,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
                systemInstruction: SYSTEM_PROMPT,
                responseMimeType: 'application/json',
                responseSchema: RESPONSE_SCHEMA,
            },
        });
        const parser = new JsonArrayStreamParser();
        const items = [];
        const consume = (async () => {
            for await (const chunk of stream) {
                const delta = chunk?.text ?? '';
                if (!delta) continue;
                for (const raw of parser.feed(delta)) {
                    const item = normalizeItem(raw);
                    if (!item) continue;
                    items.push(item);
                    onItem?.(item);
                }
            }
        })();
        await withTimeout(consume, REQUEST_TIMEOUT_MS, 'Gemini API から返事がありませんでした');
        return items;
    }
}

// ========== 送り先API ==========
async function sendToApi(answer, outputUrl) {
    const now = new Date().toLocaleTimeString('ja-JP', { hour12: false });
    console.log(`\n   ★ ${now} Gemini: ${answer}`);
    if (answer === 'なし' || !outputUrl) return;
    const response = await fetch(outputUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ answer, time: now }),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`送り先APIへの送信に失敗しました (HTTP ${response.status})`);
    }
    console.log(`   [送信] → ${response.status}`);
}

// ========== 本体 ==========
export class Relay {
    /**
     * @param {object} [options]
     * @param {(answer: string, item?: {category: string, target: string, message: string}) => void | Promise<void>} [options.onAnswer]
     *        回答の渡し先（answer は「カテゴリ：本文」、item は構造化された指摘）。省略すると画面に出し、OUTPUT_URL があればそこへ送る。
     * その他 apiKey / outputUrl / model / apiVersion で .env の値を上書きできる。
     */
    constructor({ onAnswer, liveChannel, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.history = [];          // 過去の発言（文脈として使う）
        this.pending = [];          // まだ Gemini に送っていない発言
        this.live = liveChannel ?? new TextChannel(this.config);
        this.stopped = true;
        this.stopRequested = false;
        this.accepting = false;
        this.wake = null;
        this.worker = null;
        this.deliveredItems = new Set();   // 送信済みの検出（重複送信を防ぐ）
    }

    async start() {
        if (!this.config.apiKey) throw new Error('.env に AI_API_KEY がありません。');
        await this.live.connect();
        this.stopped = false;
        this.stopRequested = false;
        this.accepting = true;
        this.retryBlocked = false;
        this.retryAbortController = new AbortController();
        this.worker = this.runWorker();
        console.log(`Gemini 準備OK: ${this.config.model}`);
    }

    /** 送った発言への回答が出そろうのを待ってから、接続を閉じる。 */
    async stop() {
        if (this.stopped) {
            if (this.pending.length) throw new Error(`${this.pending.length}件の発話が未送信です。`);
            return;
        }
        this.accepting = false;
        this.stopRequested = true;
        this.retryAbortController.abort();
        this.wake?.();
        this.live.close();
        await this.worker;
        if (this.pending.length) throw new Error(`${this.pending.length}件の発話が未送信です。`);
    }

    /** 確定した文字起こしを受け取るたびに呼ぶ。 */
    onLine(speaker, text) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed || !this.accepting) return;
        this.pending.push(`${speaker}: ${trimmed}`);
        this.wake?.();
    }

    async runWorker() {
        // item は { category, target, message }。互換のため、文字列（テストのモック等）も受け付ける
        const deliver = item => {
            const structured = item && typeof item === 'object' ? normalizeItem(item) : null;
            const key = structured ? formatFeedbackItem(structured) : String(item ?? '').trim();
            if (!key || this.deliveredItems.has(key)) return;
            this.deliveredItems.add(key);
            Promise.resolve()
                .then(() => this.onAnswer(key, structured ?? undefined))
                .catch(error => console.error(`[回答処理エラー] ${error?.name ?? ''} ${error?.message ?? error}`.trim()));
        };
        try {
            while (true) {
                if (!this.pending.length || this.retryBlocked) {
                    if (this.stopRequested) break;
                    await new Promise(resolve => { this.wake = resolve; });
                    this.wake = null;
                    continue;
                }

                const lines = this.pending.splice(0);     // 待っている間にたまった発言は、まとめて送る
                let attempt = 0;
                let answer;
                let delivered = false;
                let failure;
                let succeeded = false;
                while (attempt < MAX_SEND_ATTEMPTS && !this.stopRequested) {
                    attempt++;
                    try {
                        answer = await this.live.ask(lines.join('\n'), this.history.slice(-SEED_LINES), [...this.deliveredItems], item => {
                            delivered = true;
                            deliver(item);
                        });
                        succeeded = true;
                        break;
                    } catch (error) {
                        failure = error;
                        if (this.stopRequested || !isRetryableError(error) || attempt >= MAX_SEND_ATTEMPTS) break;
                        const waitMs = retryDelay(attempt);
                        console.error(`[Gemini送信失敗] ${errorMessage(error)}。${waitMs}ms後に再試行します (${attempt + 1}/${MAX_SEND_ATTEMPTS})。`);
                        await delay(waitMs, this.retryAbortController.signal);
                    }
                }

                if (!succeeded) {
                    this.pending.unshift(...lines);
                    if (this.stopRequested) break;
                    this.retryBlocked = true;
                    console.error(`[Gemini送信保留] ${lines.length}件の発話を保持しました。${errorMessage(failure)}`);
                    continue;
                }

                this.history.push(...lines);
                // ストリーミングで判定ごとに deliver 済みなら重複送りしない。
                // onItem を呼ばない実装（テストのモック等）に備え、戻り値を後方互換で送る。
                if (!delivered) {
                    for (const item of Array.isArray(answer) ? answer : [answer]) deliver(item);
                }
            }
        } finally {
            this.stopped = true;
            this.accepting = false;
            this.live.close();
        }
    }
}

/** 接続確認用: Gemini へ実際に generateContent を送って到達可否を返す。 */
export async function probeGemini(overrides = {}, timeoutMs = 10_000) {
    const config = readConfig(overrides);
    if (!config.apiKey) return { configured: false, ok: false, error: 'AI_API_KEY が未設定', model: config.model };
    const channel = new TextChannel(config);
    try {
        await withTimeout(
            channel.ai.models.generateContent({
                model: config.model,
                contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
                config: { maxOutputTokens: 8 },
            }),
            timeoutMs,
            'Gemini API 応答タイムアウト（10秒）',
        );
        return { configured: true, ok: true, error: null, model: config.model };
    } catch (error) {
        return { configured: true, ok: false, error: error?.message ?? String(error), model: config.model };
    }
}


