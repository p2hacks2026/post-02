export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const MAX_SECONDS = 10_800;

const MIN_WARNING_SECONDS = 10;
const WARNING_SHARE = 0.7;
const TURN_GAP_SECONDS = 0.8;

// summarize と同じ規則で、Speechmatics の話者ラベルを表示用の話者番号に対応付ける
export function speakerNumber(rawSegments, label, selfLabel) {
    if (selfLabel && label === selfLabel) return 0;
    const seen = [];
    for (const segment of [...rawSegments].sort((left, right) => left.start - right.start || left.end - right.end)) {
        if (typeof segment?.speaker !== 'string' || segment.speaker === selfLabel) continue;
        if (!seen.includes(segment.speaker)) seen.push(segment.speaker);
    }
    const index = seen.indexOf(label);
    return index >= 0 ? index + 1 : seen.length + 1;
}

export function summarize(rawSegments, duration, selfLabel) {
    const labels = new Map();
    let nextSpeaker = 1;
    const stats = new Map();
    const segments = [];
    let lastTurn;

    const ordered = rawSegments.flatMap(segment => {
        if (!segment || typeof segment.speaker !== 'string' ||
            !Number.isFinite(segment.start) || !Number.isFinite(segment.end)) return [];
        const start = Math.max(0, segment.start);
        const end = Math.min(duration, segment.end);
        return end > start ? [{ ...segment, start, end }] : [];
    }).sort((left, right) => left.start - right.start || left.end - right.end);

    for (const segment of ordered) {
        if (!labels.has(segment.speaker)) {
            const speaker = segment.speaker === selfLabel ? 0 : nextSpeaker++;
            labels.set(segment.speaker, speaker);
            stats.set(speaker, { speaker, seconds: 0, turns: 0, lastEnd: 0 });
        }

        const speaker = labels.get(segment.speaker);
        const stat = stats.get(speaker);
        stat.seconds += Math.max(0, segment.end - Math.max(segment.start, stat.lastEnd));
        stat.lastEnd = Math.max(stat.lastEnd, segment.end);
        if (lastTurn?.speaker === speaker && segment.start <= lastTurn.end + TURN_GAP_SECONDS) {
            lastTurn.end = Math.max(lastTurn.end, segment.end);
        } else {
            stat.turns += 1;
            lastTurn = { speaker, end: segment.end };
        }
        const text = typeof segment.text === 'string' ? segment.text.trim() : '';
        if (text) segments.push({ speaker, start: segment.start, text });
    }

    const totalSpeech = [...stats.values()].reduce((sum, stat) => sum + stat.seconds, 0);
    const speakers = [...stats.values()].map(({ speaker, seconds, turns }) => ({
        speaker, seconds, turns, share: seconds / totalSpeech,
    })).sort((left, right) => right.seconds - left.seconds || left.speaker - right.speaker);
    const leader = speakers[0];
    return {
        speakers,
        segments: segments.slice(-150),
        warning: totalSpeech >= MIN_WARNING_SECONDS && leader.share >= WARNING_SHARE
            ? { speaker: leader.speaker, share: leader.share }
            : null,
    };
}

export function wav(pcm) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(BYTES_PER_SECOND, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

export async function transcribe(pcm, apiKey) {
    const body = new FormData();
    body.set('file', new Blob([wav(pcm)], { type: 'audio/wav' }), 'conversation.wav');
    body.set('model', 'gpt-4o-transcribe-diarize');
    body.set('response_format', 'diarized_json');
    body.set('chunking_strategy', 'auto');
    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body,
        signal: AbortSignal.timeout(75_000),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`文字起こし API エラー (HTTP ${response.status})`);
    }
    const result = await response.json();
    if (!Array.isArray(result?.segments)) throw new Error('話者別の解析結果を取得できませんでした。');
    return result.segments;
}

const DEMO_SCRIPT = [
    { speaker: 'A', start: 0, end: 4, text: '今日は会話の進め方について相談したいです。' },
    { speaker: 'B', start: 4.5, end: 6.5, text: 'はい、まず課題を聞かせてください。' },
    { speaker: 'A', start: 7, end: 15, text: '一人が長く話し続けると、他の人が意見を出しづらくなることがあります。' },
    { speaker: 'B', start: 16, end: 22, text: '途中で質問を挟む時間を作って、順に意見を聞くのはどうでしょうか。' },
];

export function demoSegments(duration) {
    const segments = [];
    for (let offset = 0; offset < duration; offset += 24) {
        for (const segment of DEMO_SCRIPT) {
            const start = offset + segment.start;
            const end = offset + segment.end;
            if (start < duration) segments.push({
                ...segment, start, end, text: end <= duration ? segment.text : '',
            });
        }
    }
    return segments;
}
