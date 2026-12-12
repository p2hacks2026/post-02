import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    BYTES_PER_SECOND, MAX_SECONDS, createWarningState, demoSegments, detectConversationWarnings, noteQuestion, speakerNumber, summarize, transcribe,
} from './analysis.mjs';
import { openSpeechmatics, probeSpeechmatics, SELF_LABEL } from './speechmatics.mjs';
import { Relay, formatFeedbackItem, probeGemini } from './relay.mjs';
import { useOpenAI } from './llm.mjs';

const MAX_BYTES = MAX_SECONDS * BYTES_PER_SECOND;
const MAX_SESSIONS = 8;
const IDLE_MS = 5 * 60_000;
const MAX_PROFILE_BYTES = 128 * 1024;

class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function getBackendMode({ speechmaticsKey, geminiKey, openAIKey, judge = 'Gemini' }) {
    if (speechmaticsKey) {
        // judge は判定 AI の名前（LLM_PROVIDER=openai なら OpenAI）
        const active = judge === 'Gemini' ? 'Gemini Live' : `判定AI ${judge}`;
        return geminiKey ? `Speechmatics Realtime / ${active}` : `Speechmatics Realtime (${judge}無効)`;
    }
    return openAIKey ? 'OpenAI / デモ' : 'デモのみ';
}

function stopRelay(relay) {
    if (!relay) return Promise.resolve();
    return relay.stop().catch(error => {
        const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
        console.error(`[Gemini終了エラー] ${message}`);
    });
}

/**
 * 保留中を含むカードの一覧（作った順）。pending を指定したクライアントと SSE にだけ返す。
 * 旧クライアントは feedbackItems を id なしで読むため、本文が埋まったカードだけを返す。
 */
function cardItems(session) {
    const items = [...session.cards.values()];
    for (const item of session.feedbackItems) if (!item.id) items.push({ ...item, pending: false });
    return items;
}

function readSessionState(session, { pending = false } = {}) {
    return {
        id: session.id,
        status: session.status,
        receivedSeconds: session.bytes / BYTES_PER_SECOND,
        analyzedSeconds: session.analyzedBytes / BYTES_PER_SECOND,
        error: session.error,
        realtime: Boolean(session.stream),
        partialTranscript: session.partialTranscript ?? '',
        partialIsSelf: session.partialIsSelf || undefined,
        partialSpeaker: session.partialSpeaker,
        partialContinues: session.partialContinues || undefined,
        voiceProfile: session.status === 'complete' ? session.voiceProfile : undefined,
        aiAnswer: session.aiAnswer ?? '',
        feedback: session.feedback ?? [],
        feedbackItems: pending ? cardItems(session) : session.feedbackItems ?? [],
        ...session.analysis,
        // 要約 AI の要約は analysis とは別に持つ（文字起こしのたびに analysis が作り直されて消えるため）
        ...(session.summaryJson ? { summary: session.summaryJson } : {}),
        ...(session.summaryTitle ? { title: session.summaryTitle } : {}),
    };
}

const SSE_STATE_INTERVAL_MS = 200;   // SSE で状態を送る最短の間隔（途中の文字起こしは頻繁に変わるため）
const SSE_HEARTBEAT_MS = 1_000;      // 変化がなくても状態を確認して送る間隔（録音の状態の変化も拾う）

/** SSE の購読者に送る。card は即時、state は間引いて送る。 */
function notify(session, event, data) {
    for (const listener of session.listeners) listener(event, data);
}

function reply(response, status, data) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
}

async function readVoiceProfile(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_PROFILE_BYTES) throw new RequestError(413, '声の登録データが大きすぎます。');
        chunks.push(chunk);
    }
    if (size === 0) return undefined;
    let identifiers;
    try {
        identifiers = JSON.parse(Buffer.concat(chunks)).voiceProfile;
    } catch {
        throw new RequestError(400, '声の登録データが不正です。');
    }
    if (!Array.isArray(identifiers) || !identifiers.length || identifiers.length > 50 ||
        identifiers.some(id => typeof id !== 'string' || !id) || new Set(identifiers).size !== identifiers.length) {
        throw new RequestError(400, '声の登録データが不正です。');
    }
    return identifiers;
}

/** 判定 AI（LLM_PROVIDER に応じて Gemini か OpenAI）のキー。 */
function judgeApiKey() {
    return (useOpenAI() ? process.env.OPENAI_API_KEY : process.env.AI_API_KEY)?.trim();
}

export function createBackend({
    analyzeAudio, streamAudio, relayEnabled = true,
    relayFactory = options => new Relay(options),
    geminiApiKey = judgeApiKey(),
    checks,
} = {}) {
    const sessions = new Map();
    const microphoneAvailable = Boolean(analyzeAudio || streamAudio);

    function pruneSessions() {
        const cutoff = Date.now() - IDLE_MS;
        for (const [id, session] of sessions) {
            if (!session.running && session.lastSeen <= cutoff) {
                session.stream?.close();
                stopRelay(session.relay);
                sessions.delete(id);
            }
        }
    }

    function activeSelfLabels(session) {
        return session.selfLabels?.size ? session.selfLabels : undefined;
    }

    /** 会話の進め方の警告（質問なし・沈黙・一人語り）を判定し、新しいものを feedbackItems に追加する。 */
    function checkWarnings(session, words) {
        const selfLabels = activeSelfLabels(session);
        if (!selfLabels || session.mode === 'enroll') return;
        const items = detectConversationWarnings(words, session.bytes / BYTES_PER_SECOND, selfLabels, session.warningState);
        for (const item of items) {
            console.log(`   ★ 警告 [${session.id}]: ${item.subcategory}`);
            session.feedback.push(formatFeedbackItem(item));
            session.feedbackItems.push(item);
        }
        if (items.length) notify(session, 'state');
    }

    function startRealtime(session, identifiers) {
        const words = [];
        session.realtimeWords = words;
        session.realtimeIdentifiers = identifiers;
        const isSelf = raw => session.selfLabels.has(raw);
        return streamAudio({
            partial(text, speaker, continuing, sentenceText) {
                const selfLabels = activeSelfLabels(session);
                session.partialTranscript = text;
                session.partialRawSpeaker = text && speaker ? speaker : undefined;
                session.partialIsSelf = Boolean(text && speaker && isSelf(speaker));
                // 話者が確定した暫定だけ番号を付け、確定済みの文が続いていれば同じ行に足す
                session.partialSpeaker = text && speaker
                    ? speakerNumber(words, speaker, selfLabels) : undefined;
                session.partialContinues = Boolean(text && continuing);
                notify(session, 'state');
                // 文が確定する前でも、用語解説・回答候補だけ先に判定させる
                if (session.relay && speaker && sentenceText) {
                    session.relay.onPartial(isSelf(speaker) ? '本人' : speaker, sentenceText);
                }
            },
            final(segments, end, relayLines) {
                session.partialTranscript = '';
                session.partialRawSpeaker = undefined;
                session.partialIsSelf = false;
                session.partialSpeaker = undefined;
                session.partialContinues = false;
                const selfLabels = activeSelfLabels(session);
                if (session.mode !== 'enroll') {
                    words.push(...segments);
                    session.analysis = summarize(words, session.bytes / BYTES_PER_SECOND, selfLabels);
                };
                notify(session, 'state');
                if (session.relay) {
                    // 本人と他者、すべての確定発言を Gemini に送って分析する
                    for (const line of relayLines) {
                        session.relay.onLine(isSelf(line.speaker) ? '本人' : line.speaker, line.text, line.speaker);
                    }
                }
                const atSeconds = session.bytes / BYTES_PER_SECOND;
                for (const line of relayLines) {
                    session.realtimeLines.push({ speaker: line.speaker, text: line.text, atSeconds });
                    if (isSelf(line.speaker)) noteQuestion(session.warningState, line.text, atSeconds);
                }
                checkWarnings(session, words);
                if (Number.isFinite(end)) {
                    session.analyzedBytes = Math.max(session.analyzedBytes, Math.min(session.bytes, Math.round(end * BYTES_PER_SECOND)));
                }
            },
            async complete(voiceProfile) {
                session.partialTranscript = '';
                session.partialRawSpeaker = undefined;
                session.partialIsSelf = false;
                session.partialSpeaker = undefined;
                session.partialContinues = false;
                session.voiceProfile = voiceProfile;
                session.analyzedBytes = session.bytes;

                // 最後の発言への Gemini 回答が aiAnswer に反映されてから完了にする
                if (session.relay) {
                    try {
                        await session.relay.stop();
                    } catch (error) {
                        console.log(`   [Gemini終了エラー] ${error.name} ${error.message}`);
                    }
                }

                session.status = 'complete';
            },
            warning(message) { session.error = message; },
            selfUnidentified() {
                session.selfLabels.clear();
                session.relay?.setSelfIdentified?.(false);
            },
            error(message) {
                session.partialTranscript = '';
                session.partialRawSpeaker = undefined;
                session.partialIsSelf = false;
                session.partialSpeaker = undefined;
                session.partialContinues = false;
                session.error = message;
                session.status = 'failed';
                stopRelay(session.relay);
            },
        }, { enroll: session.mode === 'enroll', identifiers });
    }

    function scheduleAnalysis(session) {
        if (session.running || session.status === 'complete' || session.status === 'failed') return;
        if (session.finished && session.bytes === session.analyzedBytes) {
            session.status = 'complete';
            session.chunks = [];
            return;
        }

        const interval = session.mode === 'demo'
            ? 3 * BYTES_PER_SECOND
            : Math.max(12 * BYTES_PER_SECOND, session.attemptedBytes / 2);
        if (!session.finished && session.bytes - session.attemptedBytes < interval) return;

        const target = session.bytes;
        const finalAttempt = session.finished;
        session.running = true;
        session.attemptedBytes = target;
        const duration = target / BYTES_PER_SECOND;
        const pcm = session.mode === 'demo' ? null : Buffer.concat(session.chunks, target);
        setImmediate(async () => {
            try {
                const segments = session.mode === 'demo' ? demoSegments(duration) : await analyzeAudio(pcm);
                session.analysis = summarize(segments, duration);
                session.analyzedBytes = target;
                session.error = null;
            } catch (error) {
                const message = error instanceof Error ? error.message : '';
                session.error = message.startsWith('文字起こし API エラー') || message.startsWith('話者別')
                    ? message : '文字起こしサービスに接続できませんでした。';
                if (finalAttempt) session.status = 'failed';
            } finally {
                session.running = false;
                if (session.status === 'failed') {
                    session.chunks = [];
                } else {
                    scheduleAnalysis(session);
                }
            }
        });
    }

    async function runCheck(check) {
        if (typeof check !== 'function') return { configured: false, ok: false, error: 'チェックが未設定です' };
        try {
            return await check();
        } catch (error) {
            return { configured: true, ok: false, error: error?.message ?? String(error) };
        }
    }

    /**
     * GET /sessions/{id}/events: 状態とカードの変化を SSE で即時に送る。
     * event: state は readState と同じ内容（保留中のカードを含む）、event: card は1枚のカードの追加・更新・削除。
     */
    function streamEvents(session, request, response) {
        response.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        response.flushHeaders?.();
        let lastState = '';
        let stateTimer = null;
        let lastStateAt = 0;
        const write = (event, data) => {
            if (response.destroyed || response.writableEnded) return;
            session.lastSeen = Date.now();
            response.write(`event: ${event}\ndata: ${data}\n\n`);
        };
        const sendState = () => {
            stateTimer = null;
            lastStateAt = Date.now();
            const json = JSON.stringify(readSessionState(session, { pending: true }));
            if (json !== lastState) {
                lastState = json;
                write('state', json);
            } else {
                response.write(': keep-alive\n\n');
            }
            if (['complete', 'failed'].includes(session.status)) close();
        };
        const listener = (event, data) => {
            if (event === 'card') {
                write('card', JSON.stringify(data));
                return;
            }
            if (stateTimer) return;
            stateTimer = setTimeout(sendState, Math.max(0, SSE_STATE_INTERVAL_MS - (Date.now() - lastStateAt)));
        };
        const heartbeat = setInterval(sendState, SSE_HEARTBEAT_MS);
        function close() {
            clearInterval(heartbeat);
            clearTimeout(stateTimer);
            session.listeners.delete(listener);
            if (!response.writableEnded) response.end();
        }
        session.listeners.add(listener);
        request.on('close', close);
        sendState();
    }

    async function route(request, response) {
        const { pathname, searchParams } = new URL(request.url, 'http://localhost');
        const method = request.method;
        // pending=1 のクライアントには、保留中のカードも feedbackItems に入れて返す
        const pendingCards = searchParams.get('pending') === '1';
        const readState = target => readSessionState(target, { pending: pendingCards });
        if (method === 'GET' && pathname === '/health') {
            return reply(response, 200, { microphoneAvailable, maxSeconds: MAX_SECONDS });
        }
        if (method === 'GET' && pathname === '/healthz') {
            const [speechmatics, gemini] = await Promise.all([
                runCheck(checks.checkSpeechmatics),
                runCheck(checks.checkGemini),
            ]);
            return reply(response, 200, {
                server: 'ok',
                speechmatics,
                gemini,
                checkedAt: new Date().toISOString(),
            });
        }
        if (method === 'POST' && pathname === '/sessions') {
            const mode = searchParams.get('mode');
            if (mode !== 'demo' && mode !== 'microphone' && mode !== 'enroll') throw new RequestError(400, '録音モードが不明です。');
            if (mode === 'enroll' && !streamAudio) throw new RequestError(503, '声の登録にはSpeechmaticsでの起動が必要です。');
            if (mode === 'microphone' && !microphoneAvailable) {
                throw new RequestError(503, 'マイク録音にはサーバーの SPEECHMATICS_API_KEY または OPENAI_API_KEY が必要です。');
            }
            const identifiers = mode === 'microphone' && streamAudio ? await readVoiceProfile(request) : undefined;
            pruneSessions();
            if (sessions.size >= MAX_SESSIONS) {
                const removable = [...sessions.values()].find(session => ['complete', 'failed'].includes(session.status));
                if (removable) {
                    removable.stream?.close();
                    stopRelay(removable.relay);
                    sessions.delete(removable.id);
                }
            }
            if (sessions.size >= MAX_SESSIONS) throw new RequestError(429, 'サーバーの録音枠が空くまでお待ちください。');
            const session = {
                id: randomUUID(), mode, status: 'recording', chunks: [], bytes: 0, nextSequence: 0,
                attemptedBytes: 0, analyzedBytes: 0, running: false, finished: false,
                lastSeen: Date.now(), error: null, analysis: summarize([], 0), aiAnswer: '', feedback: [], feedbackItems: [], relay: null,
                cards: new Map(), listeners: new Set(), warningState: createWarningState(),
                selfLabels: new Set(identifiers ? [SELF_LABEL] : []), realtimeLines: [], partialRawSpeaker: undefined,
            };

            if (searchParams.get('allSpeakers') === '1') console.log(`   [デモモード] 全話者に通知 [${session.id}]`);
            if (mode === 'microphone' && streamAudio && relayEnabled && geminiApiKey) {
                session.relay = relayFactory({
                    selfIdentified: Boolean(identifiers),   // 声が未登録なら「本人」ラベルが付かない
                    allSpeakers: searchParams.get('allSpeakers') === '1',   // デモモード: 全員の発言に通知する
                    onAnswer(answer, structured, meta) {
                        const item = String(answer ?? '').trim();
                        if (!item || item === 'なし') return;
                        console.log(`   ★ Gemini 回答 [${session.id}]: ${item}`);
                        const entry = structured ? (meta?.id ? { id: meta.id, ...structured } : structured) : null;
                        const existingIndex = meta?.id ? session.feedbackItems.findIndex(x => x.id === meta.id) : -1;
                        if (existingIndex >= 0) {
                            if (entry) session.feedbackItems[existingIndex] = entry;
                            if (existingIndex < session.feedback.length) session.feedback[existingIndex] = item;
                        } else if (!session.feedback.includes(item)) {
                            session.feedback.push(item);
                            if (entry) session.feedbackItems.push(entry);
                        }
                        session.aiAnswer = item;   // 直近の検出も aiAnswer に残す（後方互換）
                    },
                    // 要約 AI の出力をセッション状態に保存。readState() が summary として Android に送る
                    onSummary(summaryJson, title) {
                        if (summaryJson) session.summaryJson = summaryJson;
                        if (title) session.summaryTitle = title;
                        notify(session, 'state');
                    },
                    // 保留中カードの先出しと、同じ id での更新・削除（SSE ですぐ通知する）
                    onCard(card) {
                        if (!card?.id) return;
                        if (card.removed) session.cards.delete(card.id);
                        else session.cards.set(card.id, { id: card.id, category: card.category, ...(card.subcategory ? { subcategory: card.subcategory } : {}), ...(card.target ? { target: card.target } : {}), message: card.message ?? '', pending: Boolean(card.pending) });
                        notify(session, 'card', card.removed ? { id: card.id, removed: true } : session.cards.get(card.id));
                    },
                });

                try {
                    await session.relay.start();
                } catch (error) {
                    await stopRelay(session.relay);
                    session.relay = null;
                    throw new RequestError(503, `Gemini Live APIに接続できませんでした。(${error.message})`);
                }
                if (request.aborted || response.destroyed) {
                    await stopRelay(session.relay);
                    return;
                }
            }

            try {
                if (mode !== 'demo' && streamAudio) session.stream = startRealtime(session, identifiers);
            } catch (error) {
                session.stream?.close();
                await stopRelay(session.relay);
                throw error;
            }
            if (request.aborted || response.destroyed) {
                session.stream?.close();
                await stopRelay(session.relay);
                return;
            }
            sessions.set(session.id, session);
            return reply(response, 201, readState(session));
        }

        const match = /^\/sessions\/([a-f0-9-]+)(?:\/(finish|events|self-speaker|audio\/(\d+)))?$/.exec(pathname);
        const session = match && sessions.get(match[1]);
        if (!session) throw new RequestError(404, 'セッションが見つかりません。');
        session.lastSeen = Date.now();
        if (method === 'GET' && !match[2]) return reply(response, 200, readState(session));
        if (method === 'GET' && match[2] === 'events') return streamEvents(session, request, response);
        if (method === 'PUT' && match[2] === 'self-speaker') {
            if (session.mode === 'enroll' || session.status !== 'recording') {
                throw new RequestError(409, '会話の録音中のみ自分の話を切り替えられます。');
            }
            const pieces = [];
            let size = 0;
            for await (const piece of request) {
                size += piece.length;
                if (size > 4096) throw new RequestError(413, 'リクエストが大きすぎます。');
                pieces.push(piece);
            }
            let body;
            try {
                body = JSON.parse(Buffer.concat(pieces).toString('utf8'));
            } catch {
                throw new RequestError(400, '話者指定の JSON が不正です。');
            }
            let keys;
            if (Array.isArray(body?.speakerKeys)) {
                keys = body.speakerKeys;
            } else if (body?.speakerKey === null) {
                keys = [];
            } else if (typeof body?.speakerKey === 'string') {
                keys = [body.speakerKey];
            } else {
                throw new RequestError(400, 'speakerKey が不正です。');
            }
            const known = new Set(
                (session.realtimeWords ?? [])
                    .map(word => word?.speaker)
                    .filter(label => typeof label === 'string' && label && label !== 'UU'),
            );
            if (session.partialRawSpeaker && session.partialRawSpeaker !== 'UU') known.add(session.partialRawSpeaker);
            const normalized = [];
            for (const key of keys) {
                if (typeof key !== 'string' || !key || key === 'UU' || !known.has(key)) {
                    throw new RequestError(400, '指定された話者が見つかりません。');
                }
                if (!normalized.includes(key)) normalized.push(key);
            }
            session.selfLabels = new Set(normalized);
            const selfLabels = activeSelfLabels(session);
            session.analysis = summarize(session.realtimeWords ?? [], session.bytes / BYTES_PER_SECOND, selfLabels);
            if (session.partialTranscript && session.partialRawSpeaker) {
                session.partialIsSelf = session.selfLabels.has(session.partialRawSpeaker);
                session.partialSpeaker = speakerNumber(session.realtimeWords ?? [], session.partialRawSpeaker, selfLabels);
            }
            session.warningState.lastQuestionAt = null;
            for (const line of session.realtimeLines) {
                if (session.selfLabels.has(line.speaker)) noteQuestion(session.warningState, line.text, line.atSeconds);
            }
            session.relay?.remapSelfSpeakers?.(session.selfLabels);
            notify(session, 'state');
            return reply(response, 200, readState(session));
        }
        if (method === 'POST' && match[2] === 'finish') {
            if (!session.finished && session.status === 'recording') {
                session.finished = true;
                session.status = 'processing';
                if (session.mode === 'enroll' && session.bytes < 5 * BYTES_PER_SECOND) {
                    session.stream.close();
                    session.error = '声を登録するには5秒以上録音してください。';
                    session.status = 'failed';
                } else if (session.stream && session.bytes > 0) {
                    session.stream.finish();
                } else {
                    session.stream?.close();
                    await stopRelay(session.relay);
                    scheduleAnalysis(session);
                }
            }
            return reply(response, 200, readState(session));
        }
        if (method === 'PUT' && match[3]) {
            const length = Number(request.headers['content-length']);
            if (!Number.isSafeInteger(length) || length < 2 || length > BYTES_PER_SECOND || length % 2 !== 0) {
                throw new RequestError(400, '音声チャンクのサイズが不正です。');
            }
            if (request.headers['content-type'] !== 'application/octet-stream') {
                throw new RequestError(415, 'PCM 音声を送ってください。');
            }
            const pieces = [];
            for await (const piece of request) pieces.push(piece);
            const chunk = Buffer.concat(pieces);
            const sequence = Number(match[3]);
            if (chunk.length !== length) throw new RequestError(400, '音声チャンクが途中で切れています。');
            if (session.status === 'failed') throw new RequestError(502, session.error);
            if (session.finished) throw new RequestError(409, 'このセッションは録音を終了しています。');
            if (sequence !== session.nextSequence) throw new RequestError(409, '音声チャンクの順序が不正です。');
            if (session.mode === 'enroll' && session.bytes + length > 30 * BYTES_PER_SECOND) {
                throw new RequestError(413, '声の登録は最大30秒です。');
            }
            if (session.bytes + length > MAX_BYTES) throw new RequestError(413, '録音は最大5分です。');
            session.nextSequence++;
            session.bytes += chunk.length;
            if (session.stream) {
                session.stream.send(chunk);
                // 沈黙は発言が届かない間に起きるため、音声が届くたびに確認する（認識の途中の発言があるときは沈黙ではない）
                if (session.realtimeWords && !session.partialTranscript) checkWarnings(session, session.realtimeWords);
            } else {
                session.chunks.push(chunk);
                scheduleAnalysis(session);
            }
            return reply(response, 200, readState(session));
        }
        throw new RequestError(404, '操作が見つかりません。');
    }

    const server = createServer((request, response) => {
        route(request, response).catch(error => {
            if (response.destroyed) return;
            const knownError = error instanceof RequestError;
            reply(response, knownError ? error.status : 500, {
                error: knownError ? error.message : 'サーバーで処理が中断されました。',
            });
        });
    });
    const cleanup = setInterval(pruneSessions, 60_000).unref();
    server.on('close', () => {
        clearInterval(cleanup);
        for (const session of sessions.values()) {
            session.stream?.close();
            stopRelay(session.relay);
        }
    });
    return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    // ルートの .env を読み込む（単体実行時のみ。テスト時は import されても読み込まない）
    try {
        process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const apiKey = process.env.OPENAI_API_KEY?.trim();
    const speechmaticsKey = process.env.SPEECHMATICS_API_KEY?.trim();
    const geminiKey = judgeApiKey();
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 8765);
    const analyzeAudio = apiKey ? pcm => transcribe(pcm, apiKey) : undefined;
    const streamAudio = speechmaticsKey
        ? (callbacks, options) => openSpeechmatics(speechmaticsKey, callbacks, WebSocket, options) : undefined;
    const mode = getBackendMode({
        speechmaticsKey, geminiKey, openAIKey: apiKey, judge: useOpenAI() ? 'OpenAI' : 'Gemini',
    });
    const checks = {
        checkSpeechmatics: () => probeSpeechmatics(speechmaticsKey, WebSocket),
        checkGemini: () => probeGemini(),
    };
    createBackend({ analyzeAudio, streamAudio, checks }).listen(port, host, () => {
        console.log(`CommunicationAssistant: http://${host}:${port} (${mode})`);
    });
}
