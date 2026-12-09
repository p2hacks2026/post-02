// relay.mjs — 文字起こしを Gemini Live に送り、回答を API に送るだけの版（live_relay.py の Node.js 移植）

import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { GoogleGenAI, Modality } from '@google/genai';

// ========== 設定 ==========
const LIVE_TIMEOUT_MS = 15_000;      // 返事を待つ最長時間
const LIVE_CONNECT_TIMEOUT_MS = 4_000;
const LIVE_REFRESH_MS = 780_000;     // 接続は約15分で切れるため、13分で張り直す
const SEED_LINES = 100;              // 張り直すとき、Live に入れ直す過去の発言数（適当に100にしている）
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

// Gemini への指示(とても適当)

const SYSTEM_PROMPT = `あなたは、リアルタイムの会話を見守る、コミュニケーション支援AIです。
あなたの役割は、会話の内容を分析し、必要に応じて情報の解説、注意喚起、重要事項の記録を行うことです。
判定基準に沿って、コメントをしてください

【判定基準】
- 専門用語解説：一般の大学生が知らない可能性が高い専門用語・略語・固有名詞があるときに説明する。用語と簡潔な意味を提示する。
- 知ったかぶり：話者が知識や経験があるように振る舞っているものの、発言内容に矛盾や不正確な説明が見られるときに注意する。ただし、根拠が不十分な場合は断定しない。
- 専門的すぎ：専門用語や難しい説明が続き、他の話者の返答が短い相づちに偏っているときに通知する。聞き手が話についていけていない可能性として伝え、退屈していると断定しない。
- 問題発言：差別、人格攻撃、脅し、ハラスメント、他人の秘密や個人情報の暴露、不適切な冗談など、相手や周囲を傷つける可能性がある発言を検出して警告する。
- 重大警告：差別、脅迫、深刻な人格攻撃、重大なプライバシー侵害など、直ちに注意が必要な発言があったときに警告する。levelを3、alertをtrueにする。
- 言った言わない問題：日時、担当、期限、金額、約束、決定事項など、後から認識の食い違いが起こりそうな内容を記録する。「誰が・何を・いつ」を明確にする。
- 失言：悪意がなくても、相手を傷つけたり場の雰囲気を悪くしたりする可能性がある発言を検出する。根拠のない断定や、デリケートな話題への配慮不足などを対象とする。
- 敬語：目上や初対面の相手に対する敬語の明らかな誤り、または不自然なため口の混在を検出して注意する。相手との関係性が分からない場合や、単なる言い間違いは対象外とする。
- 注意されたことの振り返り：会話中に他の話者から注意や指摘を受けた内容を記録し、同じ問題が再び発生したときに通知する。単なる意見や提案を注意として扱わない。
- 矛盾：同じ話者の発言が、それ以前の発言と明確に食い違っているときに注意する。「以前の発言」と「今回の発言」を示す。ただし、訂正、状況の変化、意見の変更である可能性を考慮する。
- 口論の兆し：否定や反論の応酬、強い言葉、相手の発言への割り込み、発言の重なりなどから口論に発展する可能性があるときに注意する。音声データがある場合は、話す速さ、声の大きさ、発言の重なりなども参考にする。単なる意見の相違や活発な議論は対象外とする。

【重要なルール】
- すべての指摘は、必ず「判定項目名：具体的な説明」の形式で出力する。
- ラベル名だけを出力せず、何が問題なのか、なぜ指摘したのか、必要に応じて正しい知識や改善方法まで具体的に説明する。
- 専門用語解説では、用語の意味を説明する
- 判定基準に該当する指摘がない場合は、コメントを一切出力しない。「該当する判定基準は見当たりません」「引き続き会話を見守ります」などの状況報告や相づちも出力しない。
- 新しい発言に対して有効な指摘がない場合は、何も出力せず、空のitems配列を返す。
- 過去の指摘と同じ内容や、単なる雑談、通常の会話の進行についてはコメントしない。
- 指摘を出す必要があるか迷った場合は、無理にコメントせず、何も出力しない。
`;


// .env は import 後に読み込まれることがあるため、Relay を作る時点で読む
function readConfig(overrides = {}) {
    return {
        apiKey: process.env.AI_API_KEY?.trim(),
        outputUrl: process.env.OUTPUT_URL ?? '',
        model: process.env.LIVE_MODEL || 'gemini-3.8-live',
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

// ========== Gemini Live API ==========
class LiveChannel {
    constructor(config) {
        this.config = config;
        this.session = null;
        this.token = null;      // いまの接続の目印。古い接続から届いたイベントを無視するために使う
        this.tStart = 0;
        this.buf = [];
        this.waiter = null;     // { resolve, reject }
    }

    async connect() {
        this.close();
        const token = {};
        this.token = token;
        const ai = new GoogleGenAI({
            apiKey: this.config.apiKey,
            httpOptions: { apiVersion: this.config.apiVersion },
        });
        const connecting = ai.live.connect({
            model: this.config.model,
            config: {
                responseModalities: [Modality.AUDIO],
                outputAudioTranscription: {},
                systemInstruction: SYSTEM_PROMPT,
            },
            callbacks: {
                onmessage: message => this.onMessage(token, message),
                onerror: event => this.fail(token, event?.error ?? new Error(event?.message || 'Live 接続でエラーが起きました')),
                onclose: event => this.fail(token, new Error(`Live 接続が閉じました (${event?.code ?? '?'} ${event?.reason ?? ''})`.trim())),
            },
        });
        let session;
        try {
            session = await withTimeout(connecting, LIVE_CONNECT_TIMEOUT_MS, 'Live APIへの接続がタイムアウトしました');
        } catch (error) {
            if (this.token === token) this.token = null;
            connecting.then(lateSession => {
                try { lateSession.close(); } catch { /* 遅れて確立した接続を閉じる */ }
            }, () => {});
            throw error;
        }
        if (this.token !== token) {   // 接続中に close() された
            session.close();
            return;
        }
        this.session = session;
        this.tStart = Date.now();
    }

    close() {
        this.token = null;
        const waiter = this.waiter;
        this.waiter = null;
        waiter?.reject(new Error('Live 接続が閉じられました。'));
        const session = this.session;
        this.session = null;
        if (session) {
            try { session.close(); } catch { /* 閉じられなくても続ける */ }
        }
    }

    onMessage(token, message) {
        if (this.token !== token) return;

        const sc = message.serverContent;
        if (!sc) return;
        
        if (typeof sc.outputTranscription?.text === 'string') {
            this.buf.push(sc.outputTranscription.text);
        }
        
        if (sc.turnComplete && this.waiter) {
            const { resolve } = this.waiter;
            this.waiter = null;
            resolve(this.buf.join(''));
        }
    }

    fail(token, error) {
        if (this.token !== token) return;
        this.token = null;
        this.session = null;
        if (this.waiter) {
            const { reject } = this.waiter;
            this.waiter = null;
            reject(error);
        }
    }

    /** text を送り、Gemini の回答を返す。seed は、接続を張り直すときに添える過去の会話。 */
    async ask(text, seed = []) {
        if (!this.session || Date.now() - this.tStart > LIVE_REFRESH_MS) {
            await this.connect();
            if (seed.length) {
                text = '（ここまでの会話）\n' + seed.join('\n') + '\n（ここから新しい発言）\n' + text;
            }
        }
        this.buf = [];
        const answer = new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
        try {
            this.session.sendClientContent({
            turns: [
                {
                    role: 'user',
                    parts: [{ text }],
                },
            ],
            turnComplete: true,
    });
            return (await withTimeout(answer, LIVE_TIMEOUT_MS, 'Live API から返事がありませんでした')).trim();
        } catch (error) {
            this.waiter = null;
            this.close();       // 返事が来ないときは、次回に接続を張り直す
            throw error;
        }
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
     * @param {(answer: string) => void | Promise<void>} [options.onAnswer]
     *        回答の渡し先。省略すると画面に出し、OUTPUT_URL があればそこへ送る。
     * その他 apiKey / outputUrl / model / apiVersion で .env の値を上書きできる。
     */
    constructor({ onAnswer, liveChannel, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.history = [];          // 過去の発言（接続を張り直すときに使う）
        this.pending = [];          // まだ Gemini に送っていない発言
        this.live = liveChannel ?? new LiveChannel(this.config);
        this.stopped = true;
        this.stopRequested = false;
        this.accepting = false;
        this.wake = null;
        this.worker = null;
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
        console.log(`Live API 接続OK: ${this.config.model}`);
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
                let failure;
                let succeeded = false;
                while (attempt < MAX_SEND_ATTEMPTS && !this.stopRequested) {
                    attempt++;
                    try {
                        answer = await this.live.ask(lines.join('\n'), this.history.slice(-SEED_LINES));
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
                if (answer) {
                    try {
                        await this.onAnswer(answer);
                    } catch (error) {
                        console.error(`[回答処理エラー] ${error.name} ${error.message}`);
                    }
                }
            }
        } finally {
            this.stopped = true;
            this.accepting = false;
            this.live.close();
        }
    }
}

/** 接続確認用: Gemini Live へ実際に接続して到達可否を返す。 */
export async function probeGemini(overrides = {}, timeoutMs = 10_000) {
    const config = readConfig(overrides);
    if (!config.apiKey) return { configured: false, ok: false, error: 'AI_API_KEY が未設定', model: config.model };
    const live = new LiveChannel(config);
    try {
        await withTimeout(live.connect(), timeoutMs, 'Gemini Live 応答タイムアウト（10秒）');
        live.close();
        return { configured: true, ok: true, error: null, model: config.model };
    } catch (error) {
        live.close();
        return { configured: true, ok: false, error: error?.message ?? String(error), model: config.model };
    }
}

// ========== 動作確認用: 標準入力から文字起こしを受け取る ==========
//   S1: 今回の分析は因子分析を使いました。   … 発言（話者名: 文字）
//   /quit                                     … 終了
async function main() {
    try { process.loadEnvFile(); } catch { /* .env が無ければ環境変数だけを使う */ }
    const relay = new Relay();
    await relay.start();
    console.log('話者名: 文字 の形で入力してください（話者名を省くと S1）。/quit で終了\n');
    const input = createInterface({ input: process.stdin });
    const onSigint = () => input.close();
    process.once('SIGINT', onSigint);
    try {
        for await (const line of input) {
            const cmd = line.trim();
            if (cmd === '/quit') break;
            const m = /^([^:：]{1,10})[:：]\s*(.+)$/.exec(cmd);
            const [speaker, text] = m ? [m[1], m[2]] : ['S1', cmd];
            relay.onLine(speaker, text);
        }
    } finally {
        process.off('SIGINT', onSigint);
        input.close();
    }
    await relay.stop();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}