import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
    BYTES_PER_SECOND, MAX_SECONDS, demoSegments, summarize, transcribe,
} from './analysis.mjs';

const MAX_BYTES = MAX_SECONDS * BYTES_PER_SECOND;
const MAX_SESSIONS = 8;
const IDLE_MS = 5 * 60_000;

class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function readState(session) {
    return {
        id: session.id,
        status: session.status,
        receivedSeconds: session.bytes / BYTES_PER_SECOND,
        analyzedSeconds: session.analyzedBytes / BYTES_PER_SECOND,
        error: session.error,
        ...session.analysis,
    };
}

function reply(response, status, data) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
}

export function createBackend({ analyzeAudio } = {}) {
    const sessions = new Map();

    function pruneSessions() {
        const cutoff = Date.now() - IDLE_MS;
        for (const [id, session] of sessions) {
            if (!session.running && session.lastSeen <= cutoff) sessions.delete(id);
        }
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

    async function route(request, response) {
        const { pathname, searchParams } = new URL(request.url, 'http://localhost');
        const method = request.method;
        if (method === 'GET' && pathname === '/health') {
            return reply(response, 200, { microphoneAvailable: Boolean(analyzeAudio), maxSeconds: MAX_SECONDS });
        }
        if (method === 'POST' && pathname === '/sessions') {
            const mode = searchParams.get('mode');
            if (mode !== 'demo' && mode !== 'microphone') throw new RequestError(400, '録音モードが不明です。');
            if (mode === 'microphone' && !analyzeAudio) {
                throw new RequestError(503, 'マイク録音にはサーバーの OPENAI_API_KEY が必要です。デモはすぐに試せます。');
            }
            pruneSessions();
            if (sessions.size >= MAX_SESSIONS) {
                const removable = [...sessions.values()].find(session => ['complete', 'failed'].includes(session.status));
                if (removable) sessions.delete(removable.id);
            }
            if (sessions.size >= MAX_SESSIONS) throw new RequestError(429, 'サーバーの録音枠が空くまでお待ちください。');
            const session = {
                id: randomUUID(), mode, status: 'recording', chunks: [], bytes: 0,
                attemptedBytes: 0, analyzedBytes: 0, running: false, finished: false,
                lastSeen: Date.now(), error: null, analysis: summarize([], 0),
            };
            sessions.set(session.id, session);
            return reply(response, 201, readState(session));
        }

        const match = /^\/sessions\/([a-f0-9-]+)(?:\/(finish|audio\/(\d+)))?$/.exec(pathname);
        const session = match && sessions.get(match[1]);
        if (!session) throw new RequestError(404, 'セッションが見つかりません。');
        session.lastSeen = Date.now();
        if (method === 'GET' && !match[2]) return reply(response, 200, readState(session));
        if (method === 'POST' && match[2] === 'finish') {
            if (!session.finished) {
                session.finished = true;
                session.status = 'processing';
                scheduleAnalysis(session);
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
            if (session.finished) throw new RequestError(409, 'このセッションは録音を終了しています。');
            if (sequence !== session.chunks.length) throw new RequestError(409, '音声チャンクの順序が不正です。');
            if (session.bytes + length > MAX_BYTES) throw new RequestError(413, '録音は最大5分です。');
            session.chunks.push(chunk);
            session.bytes += chunk.length;
            scheduleAnalysis(session);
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
    server.on('close', () => clearInterval(cleanup));
    return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 8765);
    const analyzeAudio = apiKey ? pcm => transcribe(pcm, apiKey) : undefined;
    createBackend({ analyzeAudio }).listen(port, host, () => {
        console.log(`CommunicationAssistant: http://${host}:${port} (${apiKey ? 'マイク / デモ' : 'デモのみ'})`);
    });
}
