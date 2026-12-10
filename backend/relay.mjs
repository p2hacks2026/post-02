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

const SYSTEM_PROMPT = `会話の文字起こしを読み、「今回の発言」について下記の判定項目に該当するものだけを指摘する。該当がない場合は空配列を返す。
各行は「話者: 発言」の形式で、「今回の発言」の行には先頭に [番号] が付く。話者「本人」が利用者、「不明」は話者を特定できなかった行で、それ以外は会話の相手。
各判定項目は、括弧内に示した話者の行だけを判定する。それ以外の話者の行は、どんな内容でもその項目では指摘しない。「不明」の行は判定しない。

【出力】
- line: 指摘のもとになった「今回の発言」の行の番号。
- target: 項目ごとの指定に従い、短く書く。
- message: 1文で簡潔に書く。target の内容や判定項目名を繰り返さず、括弧書きの補足も付けない。

【判定項目】
■ 用語解説（相手の行のみ）
一般の大学生が知らない可能性のある語や話題を解説する。
- 専門用語・略語に限らず、固有名詞、人物、作品名、地名、出来事なども対象とする。
- 個々の語は一般的でも、ニュースや時事、専門分野の特定の出来事が話題になっている場合は、その話題の概要を解説する（例:「イスラエルの総選挙」は、語は一般的だが話題として解説する）。
- 話題は、話題名そのものが発言に出ていなくてもよい。「ここまでの会話」と「今回の発言」を合わせて、何の話題かが明らかに読み取れれば解説する（例:「ネタニヤフ」「連立」「議席」が出ていれば「イスラエルの総選挙」）。話題が「ここまでの会話」で始まっていても、未解説で今回の発言でも続いているなら解説し、line には今回の発言のうちその話題が続いている行を入れる。
- target: 語は発言中の表記のまま。話題は、その話題を端的に表すタイトルを生成する。message: 意味、何者か、何の作品か、話題なら何が起きていて何が焦点かが分かる説明。
- 一度解説した語や話題（略称・表記揺れ・言い換えを含む）は再解説しない。解説済みかどうかは、通知済みの指摘を優先して判断する。
- 本人が先に使った語や話題は、本人が知っているものとして扱う。

■ 回答候補（相手の行のみ）
相手からの質問のうち、作品・人物・物事などの知識があれば答えやすくなるものに、答えの候補を示す。該当する質問があれば必ず出す。
- 1候補につき1要素とし、2〜3件出す。target: 候補（例: キャラクター名）。message: 答えるときに使える特徴や根拠。
- 好みを聞く質問でも、作品・人物・物事の知識が答えに必要なら対象とする（例:「ワンピースのキャラで誰が好き？」→ キャラクター名と特徴）。
- 誘い、予定、近況など、知識がなくても本人が自分で判断して答えられる質問は対象外（例:「明日いっしょにご飯行かない？」）。
- 本人がすでに答えている場合は出さない。

■ 失言（本人の行のみ）
相手を傷つける、または場を悪くする発言。差別、人格攻撃、相手を見下す発言、脅し、他人の秘密や個人情報の暴露、配慮を欠く断定など。
- target: 該当部分の原文の抜粋。message: 何が問題かと、言い換えの例。
- 好みや意見を穏やかに述べるだけの発言、軽いからかいやツッコミは対象外。

■ 敬語（本人の行のみ）
目上や初対面だと分かる相手に対する、敬語の明らかな誤り、または不自然なため口の混在。相手との関係性が分からない場合や単なる言い間違いは対象外。
- target: 該当部分の原文の抜粋。message: 正しい言い方。

【共通ルール】
- 「ここまでの会話」は文脈として使い、その中の発言を再指摘しない（用語解説の話題を除く）。通知済みの指摘と同じ問題も再指摘しない。
- 謝罪や訂正で解消した問題は指摘しない。
- 失言・敬語で迷った場合は指摘しない。
- 話題として触れる、質問する、引用するだけの発言は失言にしない。直前の流れから皮肉や挑発になっていないかは判断する。
- くだけた語尾、「お前」などの呼び方、ネットスラングやミームは、それだけでは問題にしない。
- 実際に届いた発言だけを根拠にし、想像で補わない。
`;

// 本人の声が未登録で「本人」ラベルが付かない場合に、リクエストへ添える
const UNIDENTIFIED_SPEAKER_NOTE = '（話者について）本人の声が登録されていないため、どの話者が本人か分からない。「不明」を含むすべての行を、用語解説・回答候補では相手の行として、失言・敬語では本人の行として判定する。「本人が先に使った語や話題」の扱いは適用しない。';

// 出力形式（Structured Outputs）。category は判定項目名と対応させる
export const FEEDBACK_CATEGORIES = ['用語解説', '回答候補', '失言', '敬語'];

const RESPONSE_SCHEMA = {
    type: Type.ARRAY,
    items: {
        type: Type.OBJECT,
        properties: {
            line: { type: Type.INTEGER },
            category: { type: Type.STRING, format: 'enum', enum: FEEDBACK_CATEGORIES },
            target: { type: Type.STRING },
            message: { type: Type.STRING },
        },
        required: ['line', 'category', 'target', 'message'],
        propertyOrdering: ['line', 'category', 'target', 'message'],
    },
};

/** 従来の feedback / aiAnswer 向けの文字列表現（「カテゴリ：対象:」の後で改行して本文） */
export function formatFeedbackItem({ category, target, message }) {
    return target ? `${category}：${target}:\n${message}` : `${category}：${message}`;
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

// 話者の区別は Speechmatics のラベルで決める。server.mjs は本人（Self）の発言に「本人」を付け、
// 他者は S1, S2…、話者を特定できなかった語は UU のまま渡す。
export const SELF_SPEAKER = '本人';
const UNKNOWN_SPEAKER = 'UU';

// 判定項目ごとに、指摘してよい行の話者
const CATEGORY_SPEAKER = {
    用語解説: 'other',
    回答候補: 'other',
    失言: 'self',
    敬語: 'self',
};

/**
 * 発言の話者の区別。声が未登録なら本人を特定できないため 'any'（本人・相手の両方）とする。
 * @returns {'self' | 'other' | 'unknown' | 'any'}
 */
export function speakerRole(speaker, selfIdentified) {
    if (!selfIdentified) return 'any';
    if (speaker === SELF_SPEAKER) return 'self';
    if (speaker === UNKNOWN_SPEAKER) return 'unknown';
    return 'other';
}

function speakerLabel(speaker) {
    return speaker === UNKNOWN_SPEAKER ? '不明' : speaker;
}

/** 指摘の line が今回の発言を指し、その行の話者が判定項目の対象と一致するか。 */
function matchesSpeaker(raw, lines) {
    const line = lines[Number(raw?.line) - 1];
    if (!Number.isInteger(Number(raw?.line)) || !line) return false;
    return line.role === 'any' || line.role === CATEGORY_SPEAKER[String(raw?.category ?? '').trim()];
}

function normalizeItem(raw) {
    const category = String(raw?.category ?? '').trim();
    const target = String(raw?.target ?? '').trim();
    const message = String(raw?.message ?? '').trim();
    if (!category || !message) return null;
    return target ? { category, target, message } : { category, message };
}

// .env は import 後に読み込まれることがあるため、Relay を作る時点で読む
function readConfig(overrides = {}) {
    return {
        apiKey: process.env.AI_API_KEY?.trim(),
        outputUrl: process.env.OUTPUT_URL ?? '',
        model: process.env.LIVE_MODEL || 'gemini-3.5-flash-lite',
        apiVersion: process.env.LIVE_API_VERSION || 'v1beta',
        selfIdentified: false,   // 本人の声が登録され、発言に「本人」ラベルが付くか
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
        if (!this.config.selfIdentified) sections.push(UNIDENTIFIED_SPEAKER_NOTE);
        if (seed.length) sections.push(`（ここまでの会話）\n${seed.join('\n')}`);
        if (delivered.length) sections.push(`（すでに通知済みの指摘 ※同じ問題・同じ流れへの再指摘はしないこと）\n${delivered.map(item => item.replace(/\n/g, ' ')).join('\n')}`);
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
                    // line は Relay が話者の判定に使うため残す（onAnswer へ渡す前に外す）
                    const normalized = normalizeItem(raw);
                    if (!normalized) continue;
                    const item = { ...normalized, line: raw.line };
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
     * @param {(answer: string, item?: {category: string, target?: string, message: string}) => void | Promise<void>} [options.onAnswer]
     *        回答の渡し先（answer は「カテゴリ：[対象]: 本文」、item は構造化された指摘）。省略すると画面に出し、OUTPUT_URL があればそこへ送る。
     * その他 apiKey / outputUrl / model / apiVersion で .env の値を上書きできる。selfIdentified は本人の声が登録済みかを示す。
     */
    constructor({ onAnswer, liveChannel, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.history = [];          // 過去の発言（文脈として使う）
        this.pending = [];          // まだ Gemini に送っていない発言 { speaker, text, role }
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

    /** 声の照合に失敗した場合などに、以降の発言で本人を特定できるかを切り替える。 */
    setSelfIdentified(value) {
        this.config.selfIdentified = Boolean(value);
    }

    /** 確定した文字起こしを受け取るたびに呼ぶ。 */
    onLine(speaker, text) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed || !this.accepting) return;
        const label = speakerLabel(String(speaker ?? ''));
        this.pending.push({ speaker: label, text: trimmed, role: speakerRole(String(speaker ?? ''), this.config.selfIdentified) });
        this.wake?.();
    }

    async runWorker() {
        // item は { category, target, message }。互換のため、文字列（テストのモック等）も受け付ける
        const deliver = (item, lines) => {
            if (item && typeof item === 'object' && !matchesSpeaker(item, lines)) return;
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
                        const text = lines.map((line, index) => `[${index + 1}] ${line.speaker}: ${line.text}`).join('\n');
                        answer = await this.live.ask(text, this.history.slice(-SEED_LINES), [...this.deliveredItems], item => {
                            delivered = true;
                            deliver(item, lines);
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

                this.history.push(...lines.map(line => `${line.speaker}: ${line.text}`));
                // ストリーミングで判定ごとに deliver 済みなら重複送りしない。
                // onItem を呼ばない実装（テストのモック等）に備え、戻り値を後方互換で送る。
                if (!delivered) {
                    for (const item of Array.isArray(answer) ? answer : [answer]) deliver(item, lines);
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


