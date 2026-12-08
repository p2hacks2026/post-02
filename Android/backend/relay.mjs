// relay.mjs — 文字起こしを Gemini Live に送り、回答を API に送るだけの版（live_relay.py の Node.js 移植）
//
// 役目:
//   受け取った文字起こし → Gemini Live API に送る → 回答をもらう → 回答を送り先API に送る
//
// 使い方（受け取り側のコードから）:
//   import { Relay } from './relay.mjs';
//   const relay = new Relay();
//   await relay.start();
//   relay.onLine(話者名, 文字);   … 確定した文字起こしを受け取るたびに呼ぶ
//   await relay.stop();           … 終了するときに呼ぶ
//
// .env（node --env-file=.env で読み込む。単体実行時は自動で読み込む）:
//   AI_API_KEY=Geminiのキー
//   OUTPUT_URL=送り先のURL（省略すると画面に出すだけ）
//   LIVE_MODEL=gemini-3.8-live（省略可）
//
// 必要なパッケージ: npm i @google/genai   （Node.js 20.12 以上）

import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { GoogleGenAI, Modality } from '@google/genai';

// ========== 設定 ==========
const LIVE_TIMEOUT_MS = 15_000;      // 返事を待つ最長時間
const LIVE_REFRESH_MS = 780_000;     // 接続は約15分で切れるため、13分で張り直す
const SEED_LINES = 100;              // 張り直すとき、Live に入れ直す過去の発言数（適当に100にしている）
const POST_TIMEOUT_MS = 10_000;

// Gemini への指示(とても適当)
const SYSTEM_PROMPT = `あなたは、会話を支援するAIです。
会話の文字起こし（話者名つき）が届きます。会話に不適切なことがあれば、短く(20文字以内)コメントしてください。
特に伝えることがなければ、「なし」とだけ答えてください。`;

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
        const session = await ai.live.connect({
            model: this.config.model,
            config: {
                responseModalities: [Modality.AUDIO],   // このモデルは音声応答のみ。文字は文字起こしで受け取る
                outputAudioTranscription: {},
                systemInstruction: SYSTEM_PROMPT,
            },
            callbacks: {
                onmessage: message => this.onMessage(token, message),
                onerror: event => this.fail(token, event?.error ?? new Error(event?.message || 'Live 接続でエラーが起きました')),
                onclose: event => this.fail(token, new Error(`Live 接続が閉じました (${event?.code ?? '?'} ${event?.reason ?? ''})`.trim())),
            },
        });
        if (this.token !== token) {   // 接続中に close() された
            session.close();
            return;
        }
        this.session = session;
        this.tStart = Date.now();
    }

    close() {
        this.token = null;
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
        if (sc.outputTranscription?.text) this.buf.push(sc.outputTranscription.text);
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
            this.session.sendRealtimeInput({ text });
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
    try {
        const response = await fetch(outputUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ answer, time: now }),
            signal: AbortSignal.timeout(POST_TIMEOUT_MS),
        });
        console.log(`   [送信] → ${response.status}`);
    } catch (error) {
        console.log(`   [送信エラー] ${error.name} ${error.message}`);
    }
}

// ========== 本体 ==========
export class Relay {
    /**
     * @param {object} [options]
     * @param {(answer: string) => void | Promise<void>} [options.onAnswer]
     *        回答の渡し先。省略すると画面に出し、OUTPUT_URL があればそこへ送る。
     * その他 apiKey / outputUrl / model / apiVersion で .env の値を上書きできる。
     */
    constructor({ onAnswer, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.history = [];          // 過去の発言（接続を張り直すときに使う）
        this.pending = [];          // まだ Gemini に送っていない発言
        this.live = new LiveChannel(this.config);
        this.busy = false;
        this.stopped = true;
        this.wake = null;
        this.drainWaiters = [];
        this.worker = null;
    }

    async start() {
        if (!this.config.apiKey) throw new Error('.env に AI_API_KEY がありません。');
        await this.live.connect();
        this.stopped = false;
        this.worker = this.runWorker();
        console.log(`Live API 接続OK: ${this.config.model}`);
    }

    /** 送った発言への回答が出そろうのを待ってから、接続を閉じる。 */
    async stop() {
        if (this.pending.length || this.busy) {
            const drained = new Promise(resolve => this.drainWaiters.push(resolve));
            await withTimeout(drained, LIVE_TIMEOUT_MS + 5_000, '').catch(() => {});
        }
        this.stopped = true;
        this.wake?.();
        this.live.close();
        await this.worker;
    }

    /** 確定した文字起こしを受け取るたびに呼ぶ。 */
    onLine(speaker, text) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed || this.stopped) return;
        this.pending.push(`${speaker}: ${trimmed}`);
        this.wake?.();
    }

    async runWorker() {
        while (!this.stopped) {
            if (!this.pending.length) {
                this.notifyDrained();
                await new Promise(resolve => { this.wake = resolve; });
                this.wake = null;
                continue;
            }
            const lines = this.pending.splice(0);     // 待っている間にたまった発言は、まとめて送る
            this.busy = true;
            try {
                const answer = await this.live.ask(lines.join('\n'), this.history.slice(-SEED_LINES));
                this.history.push(...lines);
                if (answer) await this.onAnswer(answer);
            } catch (error) {
                console.log(`[Liveでエラー] ${error.name} ${error.message}`);
            } finally {
                this.busy = false;
            }
        }
        this.notifyDrained();
    }

    notifyDrained() {
        if (this.pending.length || this.busy) return;
        for (const resolve of this.drainWaiters.splice(0)) resolve();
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
    for await (const line of input) {
        const cmd = line.trim();
        if (cmd === '/quit') break;
        const m = /^([^:：]{1,10})[:：]\s*(.+)$/.exec(cmd);
        const [speaker, text] = m ? [m[1], m[2]] : ['S1', cmd];
        relay.onLine(speaker, text);
    }
    input.close();
    await relay.stop();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.on('SIGINT', () => { console.log('\n終了しました'); process.exit(0); });
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}