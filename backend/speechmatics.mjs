import { BYTES_PER_SECOND, SAMPLE_RATE } from './analysis.mjs';

const REALTIME_URL = 'wss://global.rt.speechmatics.com/v2/';
const MAX_QUEUED_BYTES = 12 * BYTES_PER_SECOND;
export const SELF_LABEL = 'Self';
export const DEFAULT_MAX_DELAY = 2;
export const DEFAULT_ENROLL_MAX_DELAY = 4;
export const DEFAULT_ENROLL_SENSITIVITY = 0.3;
export const DEFAULT_IDENTIFIED_SENSITIVITY = 0.7;
export const DEFAULT_UNIDENTIFIED_SENSITIVITY = 0.8;
export const DEFAULT_PREFER_CURRENT_SPEAKER = true;

function resolveEnvSensitivity(fallback) {
    const raw = process.env.SPEECHMATICS_SPEAKER_SENSITIVITY;
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function appendText(text, content) {
    const space = /[a-z0-9]$/i.test(text) && /^[a-z0-9]/i.test(content) ? ' ' : '';
    return text + space + content;
}

function speakerSegments(transcript, sentence, relay) {
    if (!Array.isArray(transcript?.results)) {
        throw new Error('話者別の解析結果を取得できませんでした。');
    }

    const segments = [];
    const relayLines = [];   // 文末句読点まで届いて確定した発言のみ（Gemini へ送る単位）
    let pendingPunctuation = '';
    for (const result of transcript.results) {
        const alternative = result?.alternatives?.[0];
        const content = alternative?.content;
        if (typeof content !== 'string' || !content) continue;

        if (result.type === 'punctuation') {
            if (sentence.line && result.attaches_to !== 'next') sentence.line.text += content;
            if (result.attaches_to === 'next') {
                pendingPunctuation += content;
            } else if (relay.line) {
                relay.line.text += content;
            }
            if (result.is_eos ?? /[。！？.!?]$/.test(content)) {
                sentence.line = undefined;
                if (relay.line && relay.line.text.trim()) relayLines.push(relay.line);
                relay.line = undefined;
            }
            continue;
        }

        const { start_time: start, end_time: end } = result;
        if (result.type !== 'word' || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const speaker = alternative.speaker || 'UU';
        const word = { speaker, start, end, text: '' };
        segments.push(word);

        const relayText = appendText(pendingPunctuation, content);
        pendingPunctuation = '';
        if (relay.line?.speaker !== speaker) {
            // 文の途中で話者が変わったら、直前の話者の発言を一旦確定する
            if (relay.line && relay.line.text.trim()) relayLines.push(relay.line);
            relay.line = { speaker, text: relayText };
        } else {
            relay.line.text = appendText(relay.line.text, relayText);
        }

        // The leading word holds the display text across final messages.
        // Each word retains its own timestamps for the speaking statistics.
        if (sentence.line?.speaker !== speaker) sentence.line = word;
        sentence.line.text = appendText(sentence.line.text, content);
    }
    return { segments, relayLines };
}

export function openSpeechmatics(
    apiKey,
    callbacks,
    Socket = WebSocket,
    { enroll, identifiers, speakerSensitivity, maxDelay, preferCurrentSpeaker, maxSpeakers } = {},
) {
    const socket = new Socket(REALTIME_URL, { headers: { Authorization: `Bearer ${apiKey}` } });
    const pending = [];
    const sentence = {};
    const relay = {};
    let queuedBytes = 0;
    let sent = 0;
    let ready = false;
    let finishing = false;
    let closed = false;
    let transcriptEnded = false;
    let enrolledIdentifiers;
    let timer = setTimeout(() => fail('接続タイムアウト'), 10_000).unref();

    function close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        pending.length = 0;
        socket.close();
    }

    function fail(reason) {
        if (closed) return;
        close();
        callbacks.error(`文字起こし API エラー (Speechmatics Realtime: ${reason})`);
    }

    function sendAudio(chunk) {
        if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount + chunk.length > MAX_QUEUED_BYTES) {
            fail('音声送信が遅延しました');
            return;
        }
        socket.send(chunk);
        sent++;
    }

    function endStream() {
        if (!closed) socket.send(JSON.stringify({ message: 'EndOfStream', last_seq_no: sent }));
    }

    function complete() {
        close();
        callbacks.complete(enrolledIdentifiers);
    }

    socket.addEventListener('open', () => {
        if (closed) return;
        const resolvedMaxDelay = Number.isFinite(maxDelay)
            ? maxDelay
            : (enroll ? DEFAULT_ENROLL_MAX_DELAY : DEFAULT_MAX_DELAY);
        const config = { language: 'ja', diarization: 'speaker', enable_partials: !enroll, max_delay: resolvedMaxDelay };
        if (enroll) {
            const sensitivity = Number.isFinite(speakerSensitivity) ? speakerSensitivity : DEFAULT_ENROLL_SENSITIVITY;
            config.speaker_diarization_config = { get_speakers: true, speaker_sensitivity: sensitivity };
            config.model = 'enhanced';
        } else if (identifiers) {
            const sensitivity = Number.isFinite(speakerSensitivity)
                ? speakerSensitivity
                : resolveEnvSensitivity(DEFAULT_IDENTIFIED_SENSITIVITY);
            config.speaker_diarization_config = {
                speakers: [{ label: SELF_LABEL, speaker_identifiers: identifiers }],
                speaker_sensitivity: sensitivity,
            };
            config.model = 'enhanced';
        } else {
            const sensitivity = Number.isFinite(speakerSensitivity)
                ? speakerSensitivity
                : DEFAULT_UNIDENTIFIED_SENSITIVITY;
            config.speaker_diarization_config = { speaker_sensitivity: sensitivity };
        }
        if (!enroll) {
            config.speaker_diarization_config.prefer_current_speaker =
                preferCurrentSpeaker === true || preferCurrentSpeaker === false
                    ? preferCurrentSpeaker
                    : DEFAULT_PREFER_CURRENT_SPEAKER;
            if (Number.isInteger(maxSpeakers) && maxSpeakers >= 2) {
                config.speaker_diarization_config.max_speakers = maxSpeakers;
            }
        }
        socket.send(JSON.stringify({
            message: 'StartRecognition',
            audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE },
            transcription_config: config,
        }));
    });
    socket.addEventListener('message', event => {
        if (closed) return;
        try {
            const result = JSON.parse(event.data);
            switch (result.message) {
                case 'RecognitionStarted':
                    if (ready) break;
                    ready = true;
                    if (!finishing) clearTimeout(timer);
                    for (const chunk of pending) {
                        sendAudio(chunk);
                        if (closed) break;
                    }
                    pending.length = 0;
                    queuedBytes = 0;
                    if (finishing) endStream();
                    break;
                case 'AddPartialTranscript': {
                    const text = result.metadata?.transcript ?? '';
                    const speakers = result.results?.filter(token => token.type === 'word')
                        .map(token => token.alternatives?.[0]?.speaker) ?? [];
                    const speaker = speakers[0];
                    const line = sentence.line;
                    // 確定済みの文は segments 側に載るため、暫定は未確定の続きだけを返す
                    const continues = Boolean(text && line && (!speaker || speaker === line.speaker));
                    const known = speakers.length && speakers.every(label => label === speaker) ? speaker : undefined;
                    const partialSpeaker = known ?? (continues ? line.speaker : undefined);
                    // 先行判定用に、確定済みで未送信の続きと暫定を合わせた文全体も渡す
                    const unsent = relay.line && relay.line.speaker === partialSpeaker ? relay.line.text : '';
                    callbacks.partial(text, partialSpeaker, continues, text ? appendText(unsent, text) : '');
                    break;
                }
                case 'AddTranscript': {
                    const { segments, relayLines } = speakerSegments(result, sentence, relay);
                    callbacks.final(segments, result.metadata?.end_time, relayLines);
                    break;
                }
                case 'SpeakersResult':
                    if (!enroll || !finishing) break;
                    if (result.speakers?.length !== 1) {
                        console.warn(`[Speechmatics] 登録音声の話者数が1ではありません (${result.speakers?.length ?? 0}人)`);
                    }
                    enrolledIdentifiers = result.speakers?.length === 1
                        ? result.speakers[0].speaker_identifiers : [];
                    if (!Array.isArray(enrolledIdentifiers) || !enrolledIdentifiers.length) {
                        close();
                        callbacks.error('声を登録できませんでした。静かな場所で一人で続けて話してください。');
                        break;
                    }
                    if (transcriptEnded) complete();
                    break;
                case 'EndOfTranscript':
                    transcriptEnded = true;
                    if (!enroll || enrolledIdentifiers) complete();
                    break;
                case 'Warning':
                    if (identifiers && result.type === 'speaker_id') {
                        console.warn(`[Speechmatics] speaker_id warning: ${result.reason ?? result.code ?? 'unknown'}`);
                        // 照合できないと本人にも S1 などのラベルが付くため、本人を特定できない扱いに切り替えさせる
                        callbacks.selfUnidentified?.();
                        callbacks.warning?.('登録した声を照合できませんでした。自分の声を再登録してください。');
                    }
                    break;
                case 'Error': {
                    const code = result.type;
                    fail(typeof code === 'string' && /^[a-z_]+$/.test(code) ? code : '認識エラー');
                    break;
                }
            }
        } catch {
            fail('認識結果を読み取れませんでした');
        }
    });
    socket.addEventListener('error', () => fail('接続エラー。APIキーとネットワークを確認してください'));
    socket.addEventListener('close', () => fail('接続が切断されました'));

    return {
        send(chunk) {
            if (closed) return;
            if (ready) {
                sendAudio(chunk);
            } else if (queuedBytes + chunk.length <= MAX_QUEUED_BYTES) {
                pending.push(chunk);
                queuedBytes += chunk.length;
            } else {
                fail('認識を開始できませんでした');
            }
        },
        finish() {
            if (closed || finishing) return;
            finishing = true;
            clearTimeout(timer);
            timer = setTimeout(() => fail('確定結果の受信タイムアウト'), 20_000).unref();
            if (ready) endStream();
        },
        close,
    };
}
export function probeSpeechmatics(apiKey, Socket = WebSocket, timeoutMs = 8_000) {
    if (!apiKey) return Promise.resolve({ configured: false, ok: false, error: 'SPEECHMATICS_API_KEY が未設定' });
    return new Promise(resolve => {
        let done = false;
        let timer;
        let socket;
        const finish = result => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { socket?.close(); } catch { /* 無視 */ }
            resolve(result);
        };
        try {
            socket = new Socket(REALTIME_URL, { headers: { Authorization: `Bearer ${apiKey}` } });
        } catch (error) {
            resolve({ configured: true, ok: false, error: `WebSocket を作成できません: ${error.message}` });
            return;
        }
        timer = setTimeout(() => finish({ configured: true, ok: false, error: 'Speechmatics 応答タイムアウト（8秒）' }), timeoutMs);
        socket.addEventListener('open', () => {
            socket.send(JSON.stringify({
                message: 'StartRecognition',
                audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE },
                transcription_config: { language: 'ja', diarization: 'speaker', enable_partials: false, max_delay: 2 },
            }));
        });
        socket.addEventListener('message', event => {
            try {
                const message = JSON.parse(event.data);
                if (message.message === 'RecognitionStarted') {
                    finish({ configured: true, ok: true, error: null });
                } else if (message.message === 'Error') {
                    finish({ configured: true, ok: false, error: `Speechmatics Error: ${message.type ?? ''}`.trim() });
                }
            } catch { /* 読み取れないメッセージは無視して継続 */ }
        });
        socket.addEventListener('error', () => finish({ configured: true, ok: false, error: 'Speechmatics 接続エラー（キー・ネットワーク確認）' }));
        socket.addEventListener('close', () => finish({ configured: true, ok: false, error: 'Speechmatics 接続が切断されました' }));
    });
}
