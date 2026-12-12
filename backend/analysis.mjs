export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const MAX_SECONDS = 10_800;

const MIN_WARNING_SECONDS = 10;
const WARNING_SHARE = 0.7;
const TURN_GAP_SECONDS = 0.8;

export function isSelfSpeaker(label, selfLabel) {
    if (typeof label !== 'string' || !selfLabel) return false;
    if (typeof selfLabel === 'string') return label === selfLabel;
    if (selfLabel instanceof Set) return selfLabel.has(label);
    return false;
}

// summarize と同じ規則で、Speechmatics の話者ラベルを表示用の話者番号に対応付ける
export function speakerNumber(rawSegments, label, selfLabel) {
    if (isSelfSpeaker(label, selfLabel)) return 0;
    const seen = [];
    for (const segment of [...rawSegments].sort((left, right) => left.start - right.start || left.end - right.end)) {
        if (typeof segment?.speaker !== 'string' || isSelfSpeaker(segment.speaker, selfLabel)) continue;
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
        const self = isSelfSpeaker(segment.speaker, selfLabel);
        const mapKey = self ? '__self__' : segment.speaker;
        if (!labels.has(mapKey)) {
            const speaker = self ? 0 : nextSpeaker++;
            labels.set(mapKey, speaker);
            stats.set(speaker, { speaker, key: segment.speaker, seconds: 0, turns: 0, lastEnd: 0 });
        }

        const speaker = labels.get(mapKey);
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
    const speakers = [...stats.values()].map(({ speaker, key, seconds, turns }) => ({
        speaker, key, seconds, turns, share: seconds / totalSpeech,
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

// ========== 会話の進め方の警告（サーバーの統計で判定する。feedbackItems の category「警告」） ==========
export const WARNING_CATEGORY = '警告';
const MONOLOGUE_SECONDS = 60;          // 本人が相手に割り込まれず話し続けた時間がこれ以上なら「一人語り」
const MONOLOGUE_COOLDOWN_SECONDS = 120;
const NO_QUESTION_SECONDS = 180;       // 本人がこれ以上質問していなければ「質問なし」
const NO_QUESTION_COOLDOWN_SECONDS = 180;
const SILENCE_SECONDS = 10;            // 誰も話していない時間がこれ以上なら「沈黙」
const SILENCE_MIN_SPEECH_SECONDS = 20; // 会話が始まっていると見なす最低限の発話量（録音の冒頭の無音では出さない）
const QUESTION_PATTERN = /[？?]|(?:か|かな|かね|の|だっけ|でしょうか)[。、\s]*$/;

export const WARNING_MESSAGES = {
    一人語り: '長く話し続けています。相手に話を振ってみては。',
    質問なし: '相手への質問がしばらくありません。今の話題について聞いてみると広がりやすいです。',
    沈黙: '少し間が空いています。相手の話に戻るか、新しい話題を出してみては。',
};

export function createWarningState() {
    return { lastFired: {}, silenceFor: null, lastQuestionAt: null };
}

/** 本人の確定した1文が質問なら、その時刻（録音の位置、秒）を記録する。文単位の判定が必要なため、単語ごとの発言ではなく文を渡す。 */
export function noteQuestion(state, text, atSeconds) {
    if (QUESTION_PATTERN.test(String(text ?? '').trim()) && Number.isFinite(atSeconds)) state.lastQuestionAt = atSeconds;
}

/**
 * 確定した発言（話者ラベル付き）と現在の録音位置から、会話の進め方の警告を返す。
 * 本人（selfLabel）が分からない場合は、本人への助言ができないため何も返さない。
 * 同じ種類は一定時間出さず、沈黙は無音の区間ごとに1回だけ出す。state は呼び出し側が保持する。
 * 本人の質問の時刻は noteQuestion で state に記録しておく。
 * @returns {{ category: string, subcategory: string, message: string }[]}
 */
export function detectConversationWarnings(rawSegments, nowSeconds, selfLabel, state) {
    const hasSelf = typeof selfLabel === 'string' ? Boolean(selfLabel) : (selfLabel instanceof Set && selfLabel.size > 0);
    if (!hasSelf || !Number.isFinite(nowSeconds)) return [];
    const ordered = rawSegments
        .filter(segment => segment && typeof segment.speaker === 'string' && Number.isFinite(segment.start) && Number.isFinite(segment.end))
        .sort((left, right) => left.start - right.start || left.end - right.end);
    if (!ordered.length) return [];

    const speech = ordered.reduce((sum, segment) => sum + Math.max(0, segment.end - segment.start), 0);
    const lastEnd = Math.max(...ordered.map(segment => segment.end));
    const items = [];
    const fire = (subcategory, cooldown) => {
        if (cooldown && nowSeconds - (state.lastFired[subcategory] ?? -Infinity) < cooldown) return;
        state.lastFired[subcategory] = nowSeconds;
        items.push({ category: WARNING_CATEGORY, subcategory, message: WARNING_MESSAGES[subcategory] });
    };

    // 一人語り: 末尾から、本人以外が割り込まない連続した発話（間が TURN_GAP_SECONDS 以内）の長さを測る
    const last = ordered.at(-1);
    if (isSelfSpeaker(last.speaker, selfLabel) && nowSeconds - last.end <= TURN_GAP_SECONDS * 2) {
        let begin = last.start;
        for (let index = ordered.length - 2; index >= 0; index--) {
            const segment = ordered[index];
            if (!isSelfSpeaker(segment.speaker, selfLabel) || begin - segment.end > TURN_GAP_SECONDS) break;
            begin = segment.start;
        }
        if (last.end - begin >= MONOLOGUE_SECONDS) fire('一人語り', MONOLOGUE_COOLDOWN_SECONDS);
    }

    // 質問なし: 相手も話している会話で、本人の最後の質問（なければ会話の最初）から一定時間たっている
    if (ordered.some(segment => !isSelfSpeaker(segment.speaker, selfLabel))) {
        const since = state.lastQuestionAt ?? ordered[0].start;
        if (nowSeconds - since >= NO_QUESTION_SECONDS) fire('質問なし', NO_QUESTION_COOLDOWN_SECONDS);
    }

    // 沈黙: 最後の発話から一定時間、誰も話していない。同じ無音の区間では1回だけ出す
    if (speech >= SILENCE_MIN_SPEECH_SECONDS && nowSeconds - lastEnd >= SILENCE_SECONDS && state.silenceFor !== lastEnd) {
        state.silenceFor = lastEnd;
        items.push({ category: WARNING_CATEGORY, subcategory: '沈黙', message: WARNING_MESSAGES.沈黙 });
    }
    return items;
}
