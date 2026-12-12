import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { BYTES_PER_SECOND, createWarningState, detectConversationWarnings, noteQuestion, summarize, wav } from './analysis.mjs';
import { ARCHIVE_AFTER_LINES, ConversationState, EARLY_SYSTEM_PROMPT, JsonArrayStreamParser, RECENT_LINES, Relay, SUMMARY_LIMITS, buildRealtimePrompt, speakerRole } from './relay.mjs';
import { createBackend, getBackendMode } from './server.mjs';
import { openSpeechmatics } from './speechmatics.mjs';
import { evaluateDiarization, parseTruth, parseWav } from './tools/benchmark-diarization.mjs';

test('retries a failed Gemini send and drains the queued utterance before stopping', async t => {
    let calls = 0;
    const answers = [];
    const errorLogs = [];
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', (...args) => errorLogs.push(args.join(' ')));
    const liveChannel = {
        async connect() {},
        async ask(text) {
            calls++;
            assert.equal(text, '[1] S1: こんにちは');
            if (calls === 1) throw new Error('temporary failure');
            return '回答';
        },
        close() {},
    };
    const relay = new Relay({
        apiKey: 'test-key',
        liveChannel,
        onAnswer: answer => answers.push(answer),
    });

    await relay.start();
    relay.onLine('S1', 'こんにちは');
    for (let attempt = 0; calls < 2 && attempt < 150; attempt++) await pause(10);
    assert.equal(calls, 2, 'the failed utterance should be retried');
    assert.match(errorLogs[0], /Gemini送信失敗.*temporary failure.*再試行/);
    for (let attempt = 0; answers.length === 0 && attempt < 150; attempt++) await pause(10);
    await relay.stop();
    assert.deepEqual(answers, ['回答']);
});

test('does not retry a permanent Gemini error forever and reports the retained utterance on stop', async t => {
    let calls = 0;
    let closed = false;
    const errorLogs = [];
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', (...args) => errorLogs.push(args.join(' ')));
    const liveChannel = {
        async connect() {},
        async ask() {
            calls++;
            throw Object.assign(new Error('invalid model'), { status: 403 });
        },
        close() { closed = true; },
    };
    const relay = new Relay({ apiKey: 'test-key', liveChannel });

    await relay.start();
    relay.onLine('S1', 'こんにちは');
    for (let attempt = 0; errorLogs.length === 0 && attempt < 150; attempt++) await pause(10);
    assert.equal(calls, 1);
    assert.match(errorLogs[0], /Gemini送信保留.*invalid model/);
    await assert.rejects(relay.stop(), /1件の発話が未送信です/);
    assert.equal(closed, true);
    assert.equal(calls, 1);
});

test('treats a non-success OUTPUT_URL response as a failed delivery', async t => {
    const errorLogs = [];
    const successLogs = [];
    t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
    t.mock.method(console, 'log', (...args) => successLogs.push(args.join(' ')));
    t.mock.method(console, 'error', (...args) => errorLogs.push(args.join(' ')));
    const liveChannel = {
        async connect() {},
        async ask() { return '回答'; },
        close() {},
    };
    const relay = new Relay({ apiKey: 'test-key', outputUrl: 'http://output.invalid', liveChannel });

    await relay.start();
    relay.onLine('S1', 'こんにちは');
    for (let attempt = 0; errorLogs.length === 0 && attempt < 150; attempt++) await pause(10);
    await relay.stop();

    assert.match(errorLogs[0], /HTTP 503/);
    assert.equal(successLogs.some(message => message.includes('[送信] → 503')), false);
});

test('parses streamed JSON array chunks into items as soon as each object closes', () => {
    const parser = new JsonArrayStreamParser();
    const json = JSON.stringify([
        { category: '失言', target: '括弧 } や "引用"', message: '括弧 } や "引用" を含む\\文' },
        { category: '用語解説', target: 'RAM', message: '二件目' },
    ]);
    const items = [];
    for (let i = 0; i < json.length; i += 3) items.push(...parser.feed(json.slice(i, i + 3)));
    assert.deepEqual(items, [
        { category: '失言', target: '括弧 } や "引用"', message: '括弧 } や "引用" を含む\\文' },
        { category: '用語解説', target: 'RAM', message: '二件目' },
    ]);
    assert.deepEqual(new JsonArrayStreamParser().feed('[]'), []);
});

test('passes structured Gemini items to onAnswer and removes duplicates', async t => {
    const answers = [];
    t.mock.method(console, 'log', () => {});
    const item = { line: 1, category: '失言', target: '頭悪いね', message: '相手を見下す発言です。' };
    const liveChannel = {
        async connect() {},
        async ask(text, seed, delivered, onItem) {
            onItem(item);
            onItem({ ...item });
            return [item];
        },
        close() {},
    };
    const relay = new Relay({
        apiKey: 'test-key',
        liveChannel,
        onAnswer: (answer, structured) => answers.push([answer, structured]),
    });

    await relay.start();
    relay.onLine('S1', 'こんにちは');
    for (let attempt = 0; answers.length === 0 && attempt < 150; attempt++) await pause(10);
    await relay.stop();
    assert.deepEqual(answers, [['失言：頭悪いね:\n相手を見下す発言です。', { category: '失言', target: '頭悪いね', message: '相手を見下す発言です。' }]]);
});

test('delivers feedback only for the speakers each category targets', async t => {
    t.mock.method(console, 'log', () => {});
    // 今回の発言: [1] S1 / [2] 本人 / [3] UU
    const items = [
        { line: 1, category: '用語解説', target: 'RAG', message: '外部情報を検索して回答に使う手法。' },
        { line: 1, category: '失言', target: '頭悪いね', message: '相手を見下す発言。' },
        { line: 2, category: '敬語', target: '参られた', message: '「いらっしゃった」が適切。' },
        { line: 2, category: '回答候補', target: 'ルフィ', message: '主人公。' },
        { line: 3, category: '失言', target: 'うるさい', message: '強い言い方。' },
        { line: 9, category: '用語解説', target: '範囲外', message: '存在しない行。' },
        { category: '用語解説', target: '行なし', message: 'line がない。' },
    ];
    const run = async selfIdentified => {
        const answers = [];
        let prompt;
        const liveChannel = {
            async connect() {},
            async ask(text, seed, delivered, onItem) {
                prompt = text;
                items.forEach(item => onItem(item));
                return items;
            },
            close() {},
        };
        const relay = new Relay({ apiKey: 'test-key', liveChannel, selfIdentified, onAnswer: (_, item) => answers.push(item) });
        await relay.start();
        relay.pending.push(
            { speaker: 'S1', text: 'RAG も知らないの？頭悪いね', role: speakerRole('S1', selfIdentified) },
            { speaker: '本人', text: '田中さんが参られたんですね', role: speakerRole('本人', selfIdentified) },
            { speaker: '不明', text: 'うるさい', role: speakerRole('UU', selfIdentified) },
        );
        relay.wake?.();
        for (let attempt = 0; !prompt && attempt < 150; attempt++) await pause(10);
        await pause(20);
        await relay.stop();
        return { prompt, categories: answers.map(item => `${item.category}:${item.target}`) };
    };
    const identified = await run(true);
    assert.equal(identified.prompt, '[1] S1: RAG も知らないの？頭悪いね\n[2] 本人: 田中さんが参られたんですね\n[3] 不明: うるさい');
    assert.deepEqual(identified.categories, ['用語解説:RAG', '警告:参られた']);   // 旧カテゴリの敬語は警告に読み替える
    // 回答候補は、答えを求める言い方を含む行だけ（「田中さんが参られたんですね」には出さない）
    assert.deepEqual((await run(false)).categories, ['用語解説:RAG', '失言:頭悪いね', '警告:参られた', '失言:うるさい']);
});

test('keeps line from the Gemini stream so speaker filtering works end to end', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, onAnswer: (answer, item) => answers.push([answer, item]) });
    const json = JSON.stringify([
        { line: 1, category: '用語解説', target: 'RAG', message: '検索で回答を補う手法。' },
        { line: 1, category: '失言', target: '頭悪いね', message: '相手を見下す発言。' },
    ]);
    relay.live.ai.models.generateContentStream = async () => (async function* () {
        for (let i = 0; i < json.length; i += 7) yield { text: json.slice(i, i + 7) };
    })();
    await relay.start();
    relay.onLine('S1', 'RAG も知らないの？頭悪いね');
    for (let attempt = 0; answers.length === 0 && attempt < 150; attempt++) await pause(10);
    await pause(20);
    await relay.stop();
    assert.deepEqual(answers, [['用語解説：RAG:\n検索で回答を補う手法。', { category: '用語解説', target: 'RAG', message: '検索で回答を補う手法。' }]]);
});

test('labels speakers from Speechmatics strictly', () => {
    assert.equal(speakerRole('本人', true), 'self');
    assert.equal(speakerRole('S1', true), 'other');
    assert.equal(speakerRole('UU', true), 'unknown');
    assert.equal(speakerRole('S1', false), 'any');
    assert.equal(speakerRole('UU', false), 'any');
});

test('treats every speaker as both roles after the voice match fails', () => {
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true });
    relay.accepting = true;
    relay.onLine('S1', '照合前');
    relay.setSelfIdentified(false);
    relay.onLine('S1', '照合失敗後');
    assert.deepEqual(relay.pending.map(line => line.role), ['other', 'any']);
});

test('returns feedbackItems alongside feedback and aiAnswer', async t => {
    let onAnswer;
    const request = await startServer(t, {
        relayEnabled: true,
        geminiApiKey: 'test-key',
        relayFactory: options => {
            onAnswer = options.onAnswer;
            return { async start() {}, async stop() {}, onLine() {} };
        },
        streamAudio: () => ({ send() {}, close() {}, finish() {} }),
    });
    const { data: session } = await request('POST', '/sessions?mode=microphone');
    assert.deepEqual(session.feedbackItems, []);

    const item = { category: '用語解説', target: 'RAM', message: 'コンピューターの作業用メモリです。' };
    onAnswer('用語解説：RAM:\nコンピューターの作業用メモリです。', item);
    const { data } = await request('GET', `/sessions/${session.id}`);
    assert.deepEqual(data.feedbackItems, [item]);
    assert.deepEqual(data.feedback, ['用語解説：RAM:\nコンピューターの作業用メモリです。']);
    assert.equal(data.aiAnswer, '用語解説：RAM:\nコンピューターの作業用メモリです。');
});

// ========== 要約 AI とリアルタイム AI（#130） ==========
async function waitUntil(check, tries = 300) {
    for (let attempt = 0; !check() && attempt < tries; attempt++) await pause(10);
}

const emptySummary = () => ({ scene: { relations: [], tone: '' }, topics: [], terms: [], questions: [], resolved: [] });

function summaryMock(handler) {
    const calls = [];
    return {
        calls,
        async summarize(previous, lines, options) {
            calls.push({ previous, lines });
            return handler({ previous, lines, options, count: calls.length });
        },
    };
}

function realtimeMock(handler) {
    const asks = [];
    return {
        asks,
        async connect() {},
        close() {},
        async ask(text, recentLines, summaryText, onItem) {
            asks.push({ text, recentLines, summaryText });
            const items = handler({ text, recentLines, summaryText, count: asks.length }) ?? [];
            items.forEach(item => onItem(item));
            return items;
        },
    };
}

test('answers an elliptical question whose topic has left the recent window by using the summary', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const summaryChannel = summaryMock(() => ({
        ...emptySummary(),
        topics: [{ id: 't1', title: 'キャンディキャンディ', summary: 'S1 が好きなキャラを本人に聞いている。', status: '継続中', startLine: 1 }],
        terms: [{ term: 'キャンディキャンディ', kind: '作品', topic: 't1', speaker: 'S1' }],
        questions: [{ asker: 'S1', topic: 't1', question: 'キャンディキャンディのキャラの中で誰が好き？', condition: '', status: '未回答' }],
    }));
    // 要約に話題があるときだけ省略質問に答えられる、という判定を模す
    const liveChannel = realtimeMock(({ text, summaryText }) => (
        text.includes('女の子のキャラの中だと') && summaryText.includes('キャンディキャンディ')
            ? [{ line: 1, category: '回答候補', target: 'キャンディ', message: '主人公の女の子。', topic: 't1' }]
            : []
    ));
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel, summaryIntervalMs: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    relay.onLine('S1', 'キャンディキャンディのキャラの中で誰が好き？');
    await waitUntil(() => relay.state.topics.length > 0);
    const chat = RECENT_LINES + 5;
    for (let i = 1; i <= chat; i++) relay.onLine(i % 2 ? '本人' : 'S1', `雑談${i}`);
    await waitUntil(() => liveChannel.asks.at(-1).text.includes(`雑談${chat}`));
    relay.onLine('S1', '女の子のキャラの中だと？');
    await waitUntil(() => answers.length > 0);
    await relay.stop();

    const last = liveChannel.asks.at(-1);
    assert.equal(last.text, '[1] S1: 女の子のキャラの中だと？');
    assert.equal(last.recentLines.length, RECENT_LINES);
    assert.equal(last.recentLines.some(line => line.includes('キャンディキャンディ')), false, '話題は直近の窓から外れている');
    assert.match(last.summaryText, /t1「キャンディキャンディ」/);
    assert.match(last.summaryText, /キャンディキャンディのキャラの中で誰が好き？/);
    assert.deepEqual(answers, [{ category: '回答候補', target: 'キャンディ', message: '主人公の女の子。' }]);
});

test('explains a topic that started before the recent window once and does not explain it again', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const summaryChannel = summaryMock(() => ({
        ...emptySummary(),
        topics: [{ id: 't1', title: 'イスラエルの総選挙', summary: '連立と議席が焦点。', status: '継続中', startLine: 1 }],
    }));
    // 毎回、言い回しを変えて同じ話題を解説しようとする
    const liveChannel = realtimeMock(({ count }) => [
        { line: 1, category: '用語解説', target: 'イスラエルの総選挙', message: `説明${count}。`, topic: 't1' },
    ]);
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel, summaryIntervalMs: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    relay.onLine('S1', 'ネタニヤフが連立を組めるかが焦点だね');
    await waitUntil(() => answers.length > 0 && relay.state.topics.length > 0);
    const chat = RECENT_LINES + 5;
    for (let i = 1; i <= chat; i++) relay.onLine('S1', `議席の話${i}`);
    await waitUntil(() => liveChannel.asks.at(-1).text.includes(`議席の話${chat}`));
    relay.onLine('S1', '結局どの党が勝ちそう？');
    await waitUntil(() => liveChannel.asks.at(-1).text.includes('結局'));
    await pause(20);
    await relay.stop();

    assert.deepEqual(answers, [{ category: '用語解説', target: 'イスラエルの総選挙', message: '説明1。' }]);
    assert.deepEqual(relay.state.notified, [{ category: '用語解説', target: 'イスラエルの総選挙', topic: 't1' }]);
    assert.match(liveChannel.asks.at(-1).summaryText, /【通知済み】.*\n- 用語解説: イスラエルの総選挙（話題 t1）/);
});

test('does not flag a slip again after it was resolved by an apology', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const summaryChannel = summaryMock(({ previous, lines }) => ({
        ...emptySummary(),
        resolved: previous.notified.some(item => item.category === '失言') && lines.some(line => line.includes('ごめん')) ? ['頭悪いね'] : [],
    }));
    const liveChannel = realtimeMock(({ text, count }) => (
        text.includes('頭悪い') ? [{ line: 1, category: '失言', target: '頭悪いね', message: `見下す発言${count}。` }] : []
    ));
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel, summaryIntervalMs: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    relay.onLine('本人', 'RAG も知らないの？頭悪いね');
    await waitUntil(() => answers.length > 0);
    relay.onLine('本人', 'さっきはごめん、言いすぎた');
    await waitUntil(() => relay.state.notified[0]?.resolved === true);
    relay.onLine('本人', '頭悪いねって言ったのは冗談だよ');
    await waitUntil(() => liveChannel.asks.length >= 3);
    await pause(20);
    await relay.stop();

    assert.equal(answers.length, 1);
    assert.equal(relay.state.notified[0].resolved, true);
    assert.match(liveChannel.asks.at(-1).summaryText, /- 失言: 頭悪いね（解消済み）/);
});

test('keeps the realtime prompt within a fixed size however long the conversation gets', async t => {
    t.mock.method(console, 'log', () => {});
    const long = word => word.repeat(200);
    // 上限を大きく超える要約を返しても、件数と長さは切り詰められる
    const summaryChannel = summaryMock(({ count }) => ({
        scene: { relations: Array.from({ length: 20 }, (_, i) => ({ speaker: `S${i}`, relation: long('友') })), tone: long('く') },
        topics: Array.from({ length: 30 }, (_, i) => ({ id: `t${count}-${i}`, title: long('題'), summary: long('要'), status: i % 3 ? '継続中' : '終了', startLine: i + 1 })),
        terms: Array.from({ length: 50 }, (_, i) => ({ term: `${long('語')}${i}`, kind: '作品', topic: `t${i}`, speaker: 'S1' })),
        questions: Array.from({ length: 20 }, (_, i) => ({ asker: 'S1', topic: `t${i}`, question: long('問'), condition: long('条'), status: '未回答' })),
        resolved: [],
    }));
    const liveChannel = realtimeMock(({ count }) => Array.from({ length: 5 }, (_, k) => ({ line: 1, category: '用語解説', target: `語${count}-${k}`, message: long('説') })));
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel, summaryIntervalMs: 5, onAnswer: () => {} });
    await relay.start();
    const lengths = [];
    for (let round = 1; round <= 6; round++) {
        for (let i = 1; i <= 20; i++) relay.onLine('S1', `${round}-${i} ${long('話')}`);
        await waitUntil(() => !relay.pending.length && liveChannel.asks.at(-1).text.includes(`${round}-20 `));
        await waitUntil(() => summaryChannel.calls.length >= round && !relay.summaryRunning);
        const last = liveChannel.asks.at(-1);
        lengths.push(buildRealtimePrompt('', last.recentLines, last.summaryText).length);
    }
    await relay.stop();

    const topics = relay.state.topics;
    assert.ok(topics.filter(item => item.status === '継続中').length <= SUMMARY_LIMITS.activeTopics);
    assert.ok(topics.filter(item => item.status === '終了').length <= SUMMARY_LIMITS.endedTopics);
    assert.equal(relay.state.terms.length, SUMMARY_LIMITS.terms);
    assert.equal(relay.state.questions.length, SUMMARY_LIMITS.questions);
    assert.equal(relay.state.notified.length, SUMMARY_LIMITS.notified);
    assert.ok(liveChannel.asks.every(ask => ask.recentLines.length <= RECENT_LINES));
    // 発言 120 行・指摘 20 件超でも、文脈部分は一定の上限（直近 20 行 + 上限付きの要約）に収まる
    assert.ok(Math.max(...lengths) < 20_000, `prompt lengths: ${lengths.join(', ')}`);
    assert.ok(lengths.at(-1) <= lengths.at(2) * 1.1, `prompt should stop growing: ${lengths.join(', ')}`);
});

test('judges without waiting for the summary and runs at most one summary at a time', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    // 終わらない要約（中止されたときだけ抜ける）
    const summaryChannel = summaryMock(({ options }) => new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const liveChannel = realtimeMock(({ count }) => [{ line: 1, category: '用語解説', target: `語${count}`, message: '説明。' }]);
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel, summaryIntervalMs: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    for (let i = 1; i <= 3; i++) {
        relay.onLine('S1', `発言${i}`);
        await waitUntil(() => answers.length >= i);
        await pause(30);
    }
    const startedAt = Date.now();
    await relay.stop();

    assert.equal(answers.length, 3);
    assert.equal(summaryChannel.calls.length, 1, '実行中の要約があるあいだは次の要約を呼ばない');
    assert.ok(Date.now() - startedAt < 1_000, 'stop は実行中の要約を打ち切って終わる');
});

test('does not call the summary while nobody speaks and keeps the session going after a summary failure', async t => {
    t.mock.method(console, 'log', () => {});
    const errorLogs = [];
    t.mock.method(console, 'error', (...args) => errorLogs.push(args.join(' ')));
    const summaryChannel = summaryMock(({ count }) => {
        if (count === 1) throw new Error('summary down');
        return { ...emptySummary(), topics: [{ id: 't1', title: '挨拶', summary: '挨拶を交わした。', status: '継続中', startLine: 1 }] };
    });
    const liveChannel = realtimeMock(() => []);
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel, summaryIntervalMs: 10 });
    await relay.start();
    await pause(80);
    assert.equal(summaryChannel.calls.length, 0, '発言がない間は要約を呼ばない');

    relay.onLine('S1', 'こんにちは');
    await waitUntil(() => errorLogs.some(message => message.includes('要約失敗')));
    relay.onLine('S1', '元気？');
    await waitUntil(() => liveChannel.asks.length >= 2 && relay.state.topics.length > 0);
    await relay.stop();

    assert.match(errorLogs.find(message => message.includes('要約失敗')), /summary down.*前回の要約を使い続けます/);
    assert.equal(liveChannel.asks.length, 2, '要約の失敗後も判定は続く');
    assert.deepEqual(summaryChannel.calls[1].lines, ['[#1] S1: こんにちは', '[#2] S1: 元気？'], '失敗した発言は次の要約に回す');
    assert.equal(relay.state.topics[0].title, '挨拶');
});

test('caps every section of the conversation state and renders it for the prompt', () => {
    const state = new ConversationState();
    for (let i = 1; i <= 25; i++) state.recordNotified({ category: '用語解説', target: `語${i}` });
    state.recordNotified({ category: '警告', subcategory: '敬語', target: '参られた' });
    state.applySummary({ ...emptySummary(), scene: { relations: [{ speaker: 'S1', relation: '先輩' }], tone: '改まっている' }, resolved: ['参られた'] });
    assert.equal(state.notified.length, SUMMARY_LIMITS.notified);
    assert.equal(state.notified.at(-1).resolved, true);
    assert.deepEqual(state.toSummaryInput().notified, []);
    const text = state.toPromptText();
    assert.match(text, /【場】\n関係性: S1=先輩\nトーン: 改まっている/);
    assert.match(text, /- 警告（敬語）: 参られた（解消済み）/);
    assert.doesNotMatch(text, /語1（/);
    assert.throws(() => state.applySummary(null), /要約の形式が不正です/);
});

// ========== 古い話題のアーカイブと引き直し（#131） ==========
// 前回の要約をそのまま返し、最初の質問でだけ話題 t1 を作る要約 AI（アーカイブした話題は前回の要約に含まれないため戻らない）
function archivingSummaryMock() {
    return summaryMock(({ previous, lines }) => {
        if (!previous.topics.length && !previous.archived.length && lines.some(line => line.includes('キャンディキャンディ'))) {
            return {
                ...emptySummary(),
                topics: [{ id: 't1', title: 'キャンディキャンディ', summary: 'S1 が好きなキャラを本人に聞いている。', status: '継続中', startLine: 1, lastLine: 1 }],
                terms: [{ term: 'キャンディキャンディ', kind: '作品', topic: 't1', speaker: 'S1' }],
                questions: [{ asker: 'S1', topic: 't1', question: 'キャンディキャンディのキャラの中で誰が好き？', condition: '', status: '未回答' }],
            };
        }
        return { ...emptySummary(), topics: previous.topics, terms: previous.terms, questions: previous.questions };
    });
}

async function archiveCandyTopic(relay, chat = 12) {
    relay.onLine('S1', 'キャンディキャンディのキャラの中で誰が好き？');
    await waitUntil(() => relay.state.topics.length > 0);
    for (let i = 1; i <= chat; i++) relay.onLine(i % 2 ? '本人' : 'S1', `雑談${i}`);
    await waitUntil(() => relay.state.archived.length > 0 && !relay.pending.length);
}

test('recalls an archived topic to answer an elliptical question about it', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const elliptical = '女の子のキャラの中だと？';
    // 要約に詳細がなければ引き直しを求め、元の発言が足されたら回答候補を出す、という判定を模す
    const liveChannel = realtimeMock(({ text, summaryText }) => {
        if (!text.includes(elliptical)) return [];
        if (summaryText.includes('[#1] S1: キャンディキャンディのキャラの中で誰が好き？')) {
            return [{ line: 1, category: '回答候補', target: 'キャンディ', message: '主人公の女の子。', topic: 't1' }];
        }
        return summaryText.includes('t1「キャンディキャンディ」') ? [{ line: 1, category: '引き直し', target: 't1', message: '省略された質問の対象がアーカイブにある。' }] : [];
    });
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel: archivingSummaryMock(), summaryIntervalMs: 10, archiveAfterLines: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    await archiveCandyTopic(relay);
    relay.onLine('S1', elliptical);
    await waitUntil(() => answers.length > 0);
    await relay.stop();

    // 話題は要約から外れ、見出しだけが残っている
    assert.deepEqual(relay.state.topics, []);
    assert.deepEqual(relay.state.terms, []);
    assert.deepEqual(relay.state.questions, []);
    const asks = liveChannel.asks.filter(ask => ask.text.includes(elliptical));
    assert.equal(asks.length, 2, '引き直して、もう一度だけ判定する');
    assert.match(asks[0].summaryText, /【アーカイブ】.*\n- t1「キャンディキャンディ」（#1〜#1）$/);
    assert.doesNotMatch(asks[0].summaryText, /【話題】|誰が好き/);
    assert.doesNotMatch(asks[1].summaryText, /【アーカイブ】/);
    assert.match(asks[1].summaryText, /【引き直した話題】\n- t1「キャンディキャンディ」: .*\n {2}語: キャンディキャンディ\n {2}質問: キャンディキャンディのキャラの中で誰が好き？\n {2}元の発言:\n {2}\[#1\] S1: キャンディキャンディのキャラの中で誰が好き？/);
    assert.equal(asks[1].text, asks[0].text);
    assert.deepEqual(asks[1].recentLines, asks[0].recentLines);
    // 引き直しの要求そのものは利用者に届かない
    assert.deepEqual(answers, [{ category: '回答候補', target: 'キャンディ', message: '主人公の女の子。' }]);
});

test('recalls at most once per judgment and ignores a recall for a topic that is not archived', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    // 何度でも引き直しを求める判定（2回目も、存在しない話題も）
    const liveChannel = realtimeMock(({ text }) => (
        text.includes('さっきの') ? [{ line: 1, category: '引き直し', target: 't1', message: '再要求。' }, { line: 1, category: '引き直し', target: 't9', message: '別の話題。' }]
            : text.includes('知らない話') ? [{ line: 1, category: '引き直し', target: 't9', message: 'アーカイブにない話題。' }]
                : []
    ));
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel: archivingSummaryMock(), summaryIntervalMs: 10, archiveAfterLines: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    await archiveCandyTopic(relay);
    relay.onLine('S1', 'さっきの話だけど');
    await waitUntil(() => liveChannel.asks.filter(ask => ask.text.includes('さっきの')).length >= 2);
    relay.onLine('S1', '知らない話だけど');
    await waitUntil(() => liveChannel.asks.some(ask => ask.text.includes('知らない話')));
    relay.onLine('S1', 'おしまい');
    await waitUntil(() => liveChannel.asks.some(ask => ask.text.includes('おしまい')));
    await pause(30);
    await relay.stop();

    assert.equal(liveChannel.asks.filter(ask => ask.text.includes('さっきの')).length, 2, '引き直しは1回の判定につき1回まで');
    assert.equal(liveChannel.asks.filter(ask => ask.text.includes('知らない話')).length, 1, 'アーカイブにない話題は引き直さない');
    assert.deepEqual(answers, []);
});

test('keeps an ordinary judgment to one request that delivers each item as soon as it streams', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const asks = [];
    let releaseAsk;
    // 指摘を1件流したあと、応答の完了を待たせる
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recentLines, summaryText, onItem) {
            asks.push({ text, summaryText });
            onItem({ line: 1, category: '用語解説', target: `語${asks.length}`, message: '説明。' });
            await new Promise(resolve => { releaseAsk = resolve; });
            return [];
        },
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, summaryChannel: archivingSummaryMock(), summaryIntervalMs: 10, onAnswer: (_, item) => answers.push(item) });
    await relay.start();
    relay.onLine('S1', 'キャンディキャンディのキャラの中で誰が好き？');
    await waitUntil(() => answers.length > 0);
    assert.equal(answers.length, 1, '応答の完了を待たずに届く');
    await waitUntil(() => relay.state.topics.length > 0);
    releaseAsk();
    relay.onLine('S1', '次の話');
    await waitUntil(() => answers.length > 1);
    releaseAsk();
    await relay.stop();

    assert.equal(asks.length, 2, '引き直しがなければ1回の判定につき1回だけ送る');
    assert.equal(relay.state.archived.length, 0);
    assert.doesNotMatch(asks.at(-1).summaryText, /【アーカイブ】|【引き直した話題】/);
});

test('archives topics untouched for a set number of lines or time and restores one that returns', () => {
    const state = new ConversationState();
    state.applySummary({
        ...emptySummary(),
        topics: [
            { id: 't1', title: '古い話題', summary: '要旨1。', status: '終了', startLine: 1, lastLine: 3 },
            { id: 't2', title: '少し前の話題', summary: '要旨2。', status: '継続中', startLine: 4, lastLine: 30 },
            { id: 't3', title: '今の話題', summary: '要旨3。', status: '継続中', startLine: 31 },
        ],
        terms: [{ term: '古い語', kind: '作品', topic: 't1', speaker: 'S1' }, { term: '今の語', kind: '人物', topic: 't3', speaker: 'S1' }],
        questions: [{ asker: 'S1', topic: 't1', question: '古い質問？', condition: '', status: '未回答' }],
    }, { currentLine: 45 });
    assert.equal(state.topics.find(item => item.id === 't3').lastLine, 45, 'lastLine がなければ今も触れているとみなす');

    // 行数: t1 は 42 行、t2 は 15 行触れていない。時間: t2 の最後の発言は 4 分前
    const times = { 3: 0, 30: 0, 45: 4 * 60_000 };
    assert.deepEqual(state.archiveStale({ currentLine: 45, afterLines: ARCHIVE_AFTER_LINES, now: 4 * 60_000, lineTime: line => times[line] ?? 4 * 60_000 }), ['t1', 't2']);
    assert.deepEqual(state.topics.map(item => item.id), ['t3']);
    assert.deepEqual(state.terms.map(item => item.term), ['今の語']);
    assert.deepEqual(state.questions, []);
    assert.deepEqual(state.archived[0], { id: 't1', title: '古い話題', summary: '要旨1。', startLine: 1, lastLine: 3, terms: ['古い語'], questions: ['古い質問？'] });
    assert.deepEqual(state.toSummaryInput().archived, [{ id: 't1', title: '古い話題' }, { id: 't2', title: '少し前の話題' }]);
    assert.match(state.toPromptText(), /【アーカイブ】.*\n- t1「古い話題」（#1〜#3）\n- t2「少し前の話題」（#4〜#30）$/);
    assert.doesNotMatch(state.toPromptText({ archive: false }), /アーカイブ/);
    const transcript = { 1: 'S1: 最初', 2: '本人: 返事', 3: 'S1: 締め' };
    assert.equal(state.recallText('t1', line => transcript[line]), '【引き直した話題】\n- t1「古い話題」: 要旨1。\n  語: 古い語\n  質問: 古い質問？\n  元の発言:\n  [#1] S1: 最初\n  [#2] 本人: 返事\n  [#3] S1: 締め');
    assert.equal(state.recallText('t9', () => 'x'), '');

    // 話題が再び出たら同じ id で要約に戻り、アーカイブから外れる
    state.applySummary({ ...emptySummary(), topics: [{ id: 't1', title: '古い話題', summary: '再開。', status: '継続中', startLine: 1, lastLine: 46 }] }, { currentLine: 46 });
    assert.deepEqual(state.archived.map(item => item.id), ['t2']);
    assert.equal(state.archiveStale({ currentLine: 46, now: 4 * 60_000, lineTime: () => 4 * 60_000 }).length, 0);
});

test('describes Gemini as active only when both realtime API keys are configured', () => {
    assert.equal(getBackendMode({
        speechmaticsKey: 'speechmatics-key', geminiKey: 'gemini-key', openAIKey: undefined,
    }), 'Speechmatics Realtime / Gemini Live');
    assert.equal(getBackendMode({
        speechmaticsKey: 'speechmatics-key', geminiKey: undefined, openAIKey: undefined,
    }), 'Speechmatics Realtime (Gemini無効)');
    assert.equal(getBackendMode({
        speechmaticsKey: undefined, geminiKey: 'gemini-key', openAIKey: undefined,
    }), 'デモのみ');
    assert.equal(getBackendMode({
        speechmaticsKey: 'speechmatics-key', geminiKey: 'openai-key', openAIKey: 'openai-key', judge: 'OpenAI',
    }), 'Speechmatics Realtime / 判定AI OpenAI');
    assert.equal(getBackendMode({
        speechmaticsKey: 'speechmatics-key', geminiKey: undefined, openAIKey: undefined, judge: 'OpenAI',
    }), 'Speechmatics Realtime (OpenAI無効)');
});

test('stops the Gemini relay when a microphone session finishes without audio', async t => {
    let stopCalls = 0;
    const request = await startServer(t, {
        relayEnabled: true,
        geminiApiKey: 'test-key',
        relayFactory: () => ({
            async start() {},
            async stop() { stopCalls++; },
            onLine() {},
        }),
        streamAudio: () => ({ send() {}, close() {}, finish() {} }),
    });
    const { data: session } = await request('POST', '/sessions?mode=microphone');

    const finished = await request('POST', `/sessions/${session.id}/finish`);
    assert.equal(finished.data.status, 'complete');
    assert.equal(stopCalls, 1);
});

test('does not create a session when the client disconnects during Gemini startup', async t => {
    let resolveStart;
    let signalStarted;
    let stopCalls = 0;
    let streamCalls = 0;
    const started = new Promise(resolve => { signalStarted = resolve; });
    const request = await startServer(t, {
        relayEnabled: true,
        geminiApiKey: 'test-key',
        relayFactory: () => ({
            start() {
                signalStarted();
                return new Promise(resolve => { resolveStart = resolve; });
            },
            async stop() { stopCalls++; },
        }),
        streamAudio: () => {
            streamCalls++;
            return { close() {} };
        },
    });
    const controller = new AbortController();
    const response = fetch(`${request.root}/sessions?mode=microphone`, {
        method: 'POST',
        signal: controller.signal,
    });
    await started;
    controller.abort();
    await assert.rejects(response);
    await pause(50);
    resolveStart();
    await pause(50);

    assert.equal(stopCalls, 1);
    assert.equal(streamCalls, 0);
});

test('streams partial and final Japanese transcripts to Android before recording stops', async t => {
    const word = (speaker, content, start_time, end_time) => ({
        type: 'word', start_time, end_time, alternatives: [{ speaker, content }],
    });
    let upstream;
    const relayLines = [];
    class MockSocket extends EventTarget {
        readyState = WebSocket.OPEN;
        bufferedAmount = 0;
        sent = [];
        constructor(url, options) {
            super();
            assert.match(url, /^wss:\/\/global\.rt\.speechmatics\.com/);
            assert.equal(options.headers.Authorization, 'Bearer test-key');
            upstream = this;
        }
        send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
        receive(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
        close() { this.dispatchEvent(new Event('close')); }
    }
    const request = await startServer(t, {
        streamAudio: callbacks => openSpeechmatics('test-key', {
            ...callbacks,
            final(segments, end, lines) {
                relayLines.push(...lines);
                callbacks.final(segments, end, lines);
            },
        }, MockSocket),
    });
    const { data } = await request('POST', '/sessions?mode=microphone');
    assert.equal(data.realtime, true);
    const path = `/sessions/${data.id}`;
    upstream.dispatchEvent(new Event('open'));
    assert.deepEqual(upstream.sent[0], {
        message: 'StartRecognition',
        audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
        transcription_config: {
            language: 'ja', diarization: 'speaker', enable_partials: true, max_delay: 2,
            speaker_diarization_config: { speaker_sensitivity: 0.8, prefer_current_speaker: true },
        },
    });
    await request('PUT', `${path}/audio/0`, Buffer.alloc(BYTES_PER_SECOND));
    assert.equal(upstream.sent.length, 1);
    upstream.receive({ message: 'RecognitionStarted' });
    assert.equal(upstream.sent[1].length, BYTES_PER_SECOND);
    upstream.receive({ message: 'AddPartialTranscript', metadata: { transcript: 'こん' } });
    assert.equal((await request('GET', path)).data.partialTranscript, 'こん');
    upstream.receive({ message: 'AddPartialTranscript', metadata: { transcript: 'こんにちは' } });
    const live = (await request('PUT', `${path}/audio/1`, Buffer.alloc(8_000))).data;
    assert.equal(live.status, 'recording');
    assert.equal(live.partialTranscript, 'こんにちは');
    assert.deepEqual(live.speakers, []);
    upstream.receive({
        message: 'AddTranscript', metadata: { end_time: 0.25 },
        results: [word('S1', 'こんにちは', 0, 0.25)],
    });
    // Gemini へは文末（句読点）まで確定した発言だけを送る（#100）
    assert.deepEqual(relayLines, []);
    const firstLine = (await request('GET', path)).data.segments[0];
    upstream.receive({ message: 'AddPartialTranscript', metadata: { transcript: '皆さん' } });
    { const partial = (await request('GET', path)).data; assert.equal(partial.partialTranscript, '皆さん'); assert.equal(partial.partialSpeaker, 1); assert.equal(partial.partialContinues, true); }
    upstream.receive({
        message: 'AddTranscript', metadata: { end_time: 0.5 },
        results: [word('S1', '皆さん', 0.375, 0.5)],
    });
    assert.deepEqual(relayLines, []);
    const continued = (await request('GET', path)).data;
    assert.deepEqual(continued.segments, [{ ...firstLine, text: 'こんにちは皆さん' }]);
    upstream.receive({
        message: 'AddTranscript', metadata: { end_time: 1.125 }, results: [
            { type: 'punctuation', is_eos: true, alternatives: [{ content: '。' }] },
            word('S2', 'はい', 0.625, 0.875),
            { type: 'punctuation', is_eos: true, alternatives: [{ content: '。' }] },
            word('S2', '続けます', 1, 1.125),
        ],
    });
    assert.deepEqual(relayLines, [
        { speaker: 'S1', text: 'こんにちは皆さん。' },
        { speaker: 'S2', text: 'はい。' },
    ]);
    const confirmed = (await request('GET', path)).data;
    assert.equal(confirmed.status, 'recording');
    assert.equal(confirmed.partialTranscript, '');
    assert.equal(confirmed.analyzedSeconds, 1.125);
    assert.deepEqual(confirmed.segments.map(({ speaker, text }) => [speaker, text]), [
        [1, 'こんにちは皆さん。'], [2, 'はい。'], [2, '続けます'],
    ]);
    assert.deepEqual(confirmed.speakers.map(({ seconds, turns }) => [seconds, turns]), [[0.375, 1], [0.375, 1]]);
    assert.equal((await request('POST', `${path}/finish`)).data.status, 'processing');
    assert.deepEqual(upstream.sent.at(-1), { message: 'EndOfStream', last_seq_no: 2 });
    upstream.receive({ message: 'EndOfTranscript' });
    const final = (await request('GET', path)).data;
    assert.equal(final.status, 'complete');
    assert.equal(final.analyzedSeconds, 1.25);
    assert.deepEqual(final.segments, confirmed.segments);
});

async function startServer(t, options) {
    const server = createBackend({ relayEnabled: false, ...options }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const root = `http://127.0.0.1:${server.address().port}`;
    const request = async (method, path, body, contentType = 'application/octet-stream') => {
        const headers = body && { 'Content-Type': contentType };
        const response = await fetch(root + path, { method, headers, body });
        return { code: response.status, data: await response.json() };
    };
    request.root = root;
    return request;
}

test('enrolls a single voice and marks only its matched transcript and stats as self', async t => {
    let upstream;
    class MockSocket extends EventTarget {
        readyState = WebSocket.OPEN;
        bufferedAmount = 0;
        config;
        constructor() {
            super();
            upstream = this;
        }
        send(data) {
            if (typeof data === 'string') {
                const message = JSON.parse(data);
                if (message.message === 'StartRecognition') this.config = message.transcription_config;
            }
        }
        emit(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
        start() {
            this.dispatchEvent(new Event('open'));
            this.emit({ message: 'RecognitionStarted' });
        }
        close() {}
    }
    const request = await startServer(t, {
        streamAudio: (callbacks, options) => openSpeechmatics('test-key', callbacks, MockSocket, options),
    });
    const chunk = Buffer.alloc(BYTES_PER_SECOND);
    const enrollment = (await request('POST', '/sessions?mode=enroll')).data;
    const enrollPath = `/sessions/${enrollment.id}`;
    upstream.start();
    assert.equal(upstream.config.model, 'enhanced');
    assert.equal(upstream.config.max_delay, 4);
    assert.deepEqual(upstream.config.speaker_diarization_config, { get_speakers: true, speaker_sensitivity: 0.3 });
    for (let i = 0; i < 5; i++) assert.equal((await request('PUT', `${enrollPath}/audio/${i}`, chunk)).code, 200);
    assert.equal((await request('POST', `${enrollPath}/finish`)).data.status, 'processing');
    upstream.emit({ message: 'EndOfTranscript' });
    assert.equal((await request('GET', enrollPath)).data.status, 'processing');
    upstream.emit({ message: 'SpeakersResult', speakers: [{ label: 'S1', speaker_identifiers: ['test-profile'] }] });
    const registered = (await request('GET', enrollPath)).data;
    assert.equal(registered.status, 'complete');
    assert.deepEqual(registered.voiceProfile, ['test-profile']);

    const conversation = await request('POST', '/sessions?mode=microphone',
        JSON.stringify({ voiceProfile: registered.voiceProfile }), 'application/json');
    const path = `/sessions/${conversation.data.id}`;
    upstream.start();
    assert.equal(upstream.config.model, 'enhanced');
    assert.equal(upstream.config.max_delay, 2);
    assert.deepEqual(upstream.config.speaker_diarization_config, {
        speakers: [{ label: 'Self', speaker_identifiers: ['test-profile'] }],
        speaker_sensitivity: 0.7,
        prefer_current_speaker: true,
    });
    await request('PUT', `${path}/audio/0`, chunk);
    const word = (speaker, content, start_time, end_time) => ({
        type: 'word', start_time, end_time, alternatives: [{ speaker, content }],
    });
    const selfWord = word('Self', 'こんにちは', 0, 0.5);
    upstream.emit({ message: 'AddPartialTranscript', metadata: { transcript: 'こんにちは' }, results: [selfWord] });
    assert.equal((await request('GET', path)).data.partialIsSelf, true);
    upstream.emit({ message: 'AddTranscript', results: [selfWord, word('S1', 'はい', 0.5, 1)] });
    const result = (await request('GET', path)).data;
    assert.deepEqual(result.segments.map(segment => segment.speaker), [0, 1]);
    assert.deepEqual(result.speakers.map(speaker => speaker.speaker), [0, 1]);
    assert.equal(result.voiceProfile, undefined);
});

async function waitFor(request, path, predicate) {
    for (let attempt = 0; attempt < 70; attempt++) {
        const { data } = await request('GET', path);
        if (predicate(data)) return data;
        await pause(15);
    }
    throw new Error('Timed out waiting for an analysis result');
}

test('counts turns separately from speech duration and handles overlap, short pauses and separate turns', () => {
    const result = summarize([
        { speaker: 'B', start: 7, end: 9, text: 'はい' },
        { speaker: 'A', start: 0, end: 4, text: 'こんにちは' },
        { speaker: 'A', start: 1, end: 2, text: '' },
        { speaker: 'A', start: 4.5, end: 8, text: '話し合いましょう' },
        { speaker: 'A', start: 9, end: 14, text: '次の件です' },
    ], 12);
    assert.deepEqual(result.speakers.map(({ speaker, seconds, turns }) => [speaker, seconds, turns]), [
        [1, 10.5, 2], [2, 2, 1],
    ]);
    assert.equal(result.warning.speaker, 1);
    assert.equal(result.warning.share, 10.5 / 12.5);
    assert.equal(summarize([], 12).warning, null);
    assert.equal(summarize([{ speaker: 'A', start: 0, end: 9.9 }], 10).warning, null);
    assert.equal(summarize([
        { speaker: 'A', start: 0, end: 6 }, { speaker: 'B', start: 6, end: 12 },
    ], 12).warning, null);
});

test('serves a live demo over HTTP, rejects an out-of-order chunk and finalizes a partial chunk', async t => {
    const request = await startServer(t);
    assert.equal((await request('POST', '/sessions?mode=microphone')).code, 503);
    const { code, data } = await request('POST', '/sessions?mode=demo');
    assert.equal(code, 201);
    const path = `/sessions/${data.id}`;
    const chunk = Buffer.alloc(BYTES_PER_SECOND);
    assert.equal((await request('PUT', `${path}/audio/1`, chunk)).code, 409);
    for (let sequence = 0; sequence < 12; sequence++) {
        const result = await request('PUT', `${path}/audio/${sequence}`, chunk);
        assert.equal(result.code, 200);
        assert.equal(result.data.receivedSeconds, sequence + 1);
    }
    const live = await waitFor(request, path, result => result.analyzedSeconds === 12);
    assert.equal(live.status, 'recording');
    assert.equal(live.warning.speaker, 1);
    assert.equal(live.speakers.length, 2);
    assert.ok(live.segments.length > 0);
    assert.equal((await request('PUT', `${path}/audio/12`, chunk.subarray(0, 8_000))).code, 200);
    await request('POST', `${path}/finish`);
    const final = await waitFor(request, path, result => result.status === 'complete');
    assert.equal(final.analyzedSeconds, 12.25);
    assert.deepEqual((await request('POST', `${path}/finish`)).data, final);
    assert.equal((await request('PUT', `${path}/audio/13`, chunk)).code, 409);
});

test('keeps receiving PCM while analysis runs and uses the full recording once for the final snapshot', async t => {
    const captures = [];
    let finishInterim;
    const interim = new Promise(resolve => { finishInterim = resolve; });
    const request = await startServer(t, {
        analyzeAudio: async pcm => {
            captures.push(pcm);
            if (captures.length === 1) await interim;
            return [{ speaker: 'a', start: 0, end: 2, text: `snapshot ${captures.length}` }];
        },
    });
    const { data } = await request('POST', '/sessions?mode=microphone');
    const path = `/sessions/${data.id}`;
    const chunk = Buffer.alloc(BYTES_PER_SECOND, 1);
    for (let sequence = 0; sequence < 12; sequence++) {
        assert.equal((await request('PUT', `${path}/audio/${sequence}`, chunk)).code, 200);
    }
    const tail = Buffer.alloc(8_000, 2);
    const last = await request('PUT', `${path}/audio/12`, tail);
    assert.equal(last.data.receivedSeconds, 12.25);
    assert.equal(last.data.analyzedSeconds, 0);
    assert.equal((await request('POST', `${path}/finish`)).data.status, 'processing');
    finishInterim();

    const final = await waitFor(request, path, result => result.status === 'complete');
    assert.equal(captures.length, 2);
    assert.equal(captures[0].length, 12 * BYTES_PER_SECOND);
    assert.deepEqual(captures[1].subarray(-tail.length), tail);
    assert.equal(final.speakers[0].turns, 1);
    assert.equal(final.segments[0].text, 'snapshot 2');
    const waveFile = wav(captures[1]);
    assert.equal(waveFile.toString('ascii', 0, 4), 'RIFF');
    assert.equal(waveFile.readUInt32LE(24), 16_000);
    assert.equal(waveFile.readUInt32LE(40), captures[1].length);
    assert.equal(final.analyzedSeconds, 12.25);
});

test('reports a failed final analysis instead of silently marking it complete', async t => {
    const request = await startServer(t, { analyzeAudio: async () => { throw new Error('upstream timeout'); } });
    const { data } = await request('POST', '/sessions?mode=microphone');
    const path = `/sessions/${data.id}`;
    await request('PUT', `${path}/audio/0`, Buffer.alloc(BYTES_PER_SECOND));
    await request('POST', `${path}/finish`);
    const final = await waitFor(request, path, result => result.status === 'failed');
    assert.equal(final.analyzedSeconds, 0);
    assert.match(final.error, /文字起こし/);
});

test('judges terms and answer candidates on a partial sentence, then lets the final sentence add a new explanation', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const calls = [];
    const liveChannel = {
        async connect() {},
        async ask(text, recent, summary, onItem, options = {}) {
            calls.push({ text, options });
            if (options.partial) {
                // 失言は先行判定では出さない
                onItem({ line: 1, category: '用語解説', target: 'RAG', message: '検索で回答を補う手法。' });
                onItem({ line: 1, category: '失言', target: 'ばか', message: '見下す発言。' });
            } else {
                onItem({ line: 1, category: '用語解説', target: 'RAG', message: '検索で回答を補う手法。' });
                onItem({ line: 1, category: '用語解説', target: 'LangChain', message: 'LLM アプリの開発ライブラリ。' });
            }
            return [];
        },
        close() {},
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onAnswer: (_, item) => answers.push(item.target) });
    await relay.start();
    relay.onPartial('S1', 'RAG ってどう');                     // 6文字以上だが、短すぎる増分は送らない
    for (let attempt = 0; calls.length === 0 && attempt < 150; attempt++) await pause(10);
    await pause(20);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.partial, true);
    assert.deepEqual(answers, ['RAG']);
    relay.onPartial('S1', 'RAG ってどういうものか知ってますか');   // 間隔が短いので送らない
    relay.onPartial('UU', 'RAG ってどういうものか知っていますか？だけど');   // 話者不明の行は対象外
    await pause(20);
    assert.equal(calls.length, 1);

    relay.onLine('S1', 'RAG ってどういうものか知ってますか。LangChain でも使えます。');
    for (let attempt = 0; calls.length < 2 && attempt < 150; attempt++) await pause(10);
    await pause(20);
    await relay.stop();
    assert.equal(calls.length, 2);
    assert.ok(!calls[1].options.partial);
    assert.equal(calls[1].options.earlier.length, 1);
    assert.match(calls[1].options.earlier[0], /RAG/);
    assert.deepEqual(answers, ['RAG', 'LangChain']);
});

test('keeps a running partial judgment after the sentence is confirmed, but only for term explanations', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    let releasePartial;
    const gate = new Promise(resolve => { releasePartial = resolve; });
    let partialStarted = false;
    const liveChannel = {
        async connect() {},
        async ask(text, recent, summary, onItem, options = {}) {
            if (options.partial) {
                partialStarted = true;
                await gate;
                onItem({ line: 1, category: '回答候補', target: 'ルフィ', message: '主人公。' });
                onItem({ line: 1, category: '用語解説', target: 'ゾロ', message: '剣士。' });
                assert.equal(options.signal.aborted, false, 'a confirmed sentence must not cancel the partial judgment');
            }
            return [];
        },
        close() {},
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onAnswer: (_, item) => answers.push(`${item.category}:${item.target}`) });
    await relay.start();
    relay.onPartial('S1', 'ワンピースのキャラで好きなのは');
    for (let attempt = 0; !partialStarted && attempt < 150; attempt++) await pause(10);
    relay.onLine('S1', 'ワンピースのキャラで好きなのは誰？');
    await pause(30);
    releasePartial();
    await pause(50);
    await relay.stop();
    assert.deepEqual(answers, ['用語解説:ゾロ']);
});

test('passes the head of each streamed item to onHead before its message arrives', () => {
    const parser = new JsonArrayStreamParser();
    const json = JSON.stringify([
        { line: 1, category: '用語解説', heard: 'スコヴィル', target: 'スコ"ヴィラン', message: '長い説明', topic: '' },
        { line: 2, category: '回答候補', heard: '', target: 'ノエル', message: '説明' },
    ]);
    const events = [];
    for (const ch of json) {
        for (const item of parser.feed(ch, head => events.push(['head', head]))) events.push(['item', item.target]);
    }
    assert.deepEqual(events, [
        ['head', { index: 0, line: 1, category: '用語解説', heard: 'スコヴィル', target: 'スコ"ヴィラン' }],
        ['item', 'スコ"ヴィラン'],
        ['head', { index: 1, line: 2, category: '回答候補', heard: '', target: 'ノエル' }],
        ['item', 'ノエル'],
    ]);
});

// ========== 保留中カードの先出しと解説キャッシュ（#144） ==========

/** onHead と onItem を、実際のストリーミングと同じ順（target → message）で呼ぶ判定 AI のモック。 */
function streamingLiveChannel(respond) {
    return {
        calls: [],
        async connect() {},
        async ask(text, recent, summary, onItem, options = {}) {
            this.calls.push({ text, options });
            const items = await respond(text, options);
            for (const [index, item] of items.entries()) {
                options.onHead?.({ index, line: item.line, category: item.category, heard: item.heard ?? '', target: item.target });
                await pause(5);
                if (item.message !== undefined) onItem({ ...item, index });
            }
            return items;
        },
        close() {},
    };
}

test('shows a pending card as soon as the target arrives and fills the same id', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const answers = [];
    const liveChannel = streamingLiveChannel(async () => [
        { line: 1, category: '用語解説', heard: 'スコヴィル', target: 'スコヴィラン', message: 'ポケモンの一種。' },
        { line: 1, category: '回答候補', target: 'ノエル', message: '主人公の姉。' },
    ]);
    const relay = new Relay({
        apiKey: 'test-key', selfIdentified: true, liveChannel,
        onCard: card => cards.push(card),
        onAnswer: (answer, item, meta) => answers.push([item.target, meta.id]),
    });
    await relay.start();
    relay.onLine('S1', 'スコヴィルって強いの？女の子のキャラだと？');
    await waitUntil(() => answers.length === 2);
    await relay.stop();
    assert.deepEqual(cards, [
        { id: 'c1', category: '用語解説', target: 'スコヴィラン', message: '', pending: true },
        { id: 'c1', category: '用語解説', target: 'スコヴィラン', message: 'ポケモンの一種。', pending: false },
        { id: 'c2', category: '回答候補', target: 'ノエル', message: '', pending: true },
        { id: 'c2', category: '回答候補', target: 'ノエル', message: '主人公の姉。', pending: false },
    ], 'heard はカードに出さない');
    assert.deepEqual(answers, [['スコヴィラン', 'c1'], ['ノエル', 'c2']]);
});

test('removes a pending card whose item never completes and does not duplicate cards across runs', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const liveChannel = streamingLiveChannel(async (text, options) => options.partial
        ? [{ line: 1, category: '用語解説', target: 'RAG', message: '検索で回答を補う手法。' }, { line: 1, category: '用語解説', target: 'LangChain' }]
        : [{ line: 1, category: '用語解説', target: 'RAG', message: '検索で回答を補う手法。' }]);
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onCard: card => cards.push(card), onAnswer() {} });
    await relay.start();
    relay.onPartial('S1', 'RAG と LangChain って何');
    await waitUntil(() => cards.some(card => card.removed));
    relay.onLine('S1', 'RAG と LangChain って何ですか');
    await waitUntil(() => liveChannel.calls.length === 2);
    await pause(50);
    await relay.stop();
    assert.deepEqual(cards.map(card => card.removed ? `${card.id}:削除` : `${card.id}:${card.target}:${card.pending ? '保留' : '完成'}`), [
        'c1:RAG:保留', 'c1:RAG:完成', 'c2:LangChain:保留', 'c2:削除',
    ], '確定後の判定は RAG を重複させない');
});

test('streams pending cards over SSE and returns them only to clients that ask for pending', async t => {
    let options;
    const request = await startServer(t, {
        relayEnabled: true,
        geminiApiKey: 'test-key',
        relayFactory: relayOptions => {
            options = relayOptions;
            return { async start() {}, async stop() {}, onLine() {} };
        },
        streamAudio: () => ({ send() {}, close() {}, finish() {} }),
    });
    const { data: session } = await request('POST', '/sessions?mode=microphone');
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(`${request.root}/sessions/${session.id}/events`, { signal: controller.signal });
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    const nextEvent = async () => {
        while (!buffer.includes('\n\n')) buffer += (await reader.read()).value;
        const [block] = buffer.split('\n\n', 1);
        buffer = buffer.slice(block.length + 2);
        if (block.startsWith(':')) return nextEvent();
        const [, event] = /^event: (.+)$/m.exec(block);
        const [, data] = /^data: (.+)$/m.exec(block);
        return { event, data: JSON.parse(data) };
    };
    assert.equal((await nextEvent()).event, 'state');

    options.onCard({ id: 'c1', category: '用語解説', target: 'RAM', message: '', pending: true });
    await pause(10);
    assert.deepEqual(await nextEvent(), { event: 'card', data: { id: 'c1', category: '用語解説', target: 'RAM', message: '', pending: true } });
    assert.deepEqual((await request('GET', `/sessions/${session.id}`)).data.feedbackItems, [], '旧クライアントには保留中を返さない');
    assert.deepEqual((await request('GET', `/sessions/${session.id}?pending=1`)).data.feedbackItems, [
        { id: 'c1', category: '用語解説', target: 'RAM', message: '', pending: true },
    ]);

    const item = { category: '用語解説', target: 'RAM', message: '作業用メモリ。' };
    options.onCard({ id: 'c1', ...item, pending: false });
    options.onAnswer('用語解説：RAM:\n作業用メモリ。', item, { id: 'c1' });
    assert.deepEqual(await nextEvent(), { event: 'card', data: { id: 'c1', ...item, pending: false } });
    const { data } = await request('GET', `/sessions/${session.id}`);
    assert.deepEqual(data.feedbackItems, [{ id: 'c1', ...item }]);
    assert.deepEqual(data.feedback, ['用語解説：RAM:\n作業用メモリ。']);
    options.onCard({ id: 'c1', removed: true });
    assert.deepEqual(await nextEvent(), { event: 'card', data: { id: 'c1', removed: true } });
    controller.abort();
});

test('skips terms the user said first, paraphrases of explained terms, and repeated or excess answer candidates', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = new Map();
    const responses = [
        [{ line: 1, category: '用語解説', target: 'カイ二乗検定', message: '検定の一つ。' }],
        [{ line: 1, category: '用語解説', target: 'アンケートのカイ二乗検定', message: '言い換え。' }, { line: 1, category: '用語解説', target: '量子コンピュータ', message: '量子の計算機。' }],
        [1, 2, 3, 4].map(n => ({ line: 1, category: '回答候補', target: `候補${n}`, message: `理由${n}。` })),
        [{ line: 1, category: '回答候補', target: '候補1', message: '別の理由。' }, { line: 1, category: '回答候補', target: '候補5', message: '理由5。' }],
    ];
    const liveChannel = streamingLiveChannel(async text => text.includes('本人') ? [] : responses.shift() ?? []);
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => { if (!card.pending) cards.set(card.id, card); },
        onAnswer() {},
    });
    await relay.start();
    for (const [speaker, text] of [['S1', '一'], ['本人', '量子コンピュータの記事を読んでる'], ['S1', '二'], ['S1', '誰が好き？三'], ['S1', '誰が好き？四']]) {
        relay.onLine(speaker, text);
        await waitUntil(() => relay.pending.length === 0 && liveChannel.calls.length > 0);
        await pause(80);
    }
    await relay.stop();
    const settled = [...cards.values()].map(card => `${card.category}:${card.target || card.message}`);
    assert.deepEqual(settled, [
        '用語解説:カイ二乗検定',
        '回答候補:候補1: 理由1。\n候補2: 理由2。\n候補3: 理由3。',
        '回答候補:候補5',
    ]);
});

test('holds a term at the end of a partial transcript until the next text shows the word is complete', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const liveChannel = streamingLiveChannel(async (text, options) => {
        if (!options.partial) return [];
        if (text.endsWith('ブラッククロー')) return [{ line: 1, category: '用語解説', target: 'ブラッククロー', message: '特定できない語。' }];
        if (text.endsWith('ノエル')) return [
            { line: 1, category: '用語解説', target: 'ノエル', message: '登場人物。' },
            { line: 1, category: '回答候補', target: 'ノエル', message: '質問の語そのもの。' },
        ];
        return [];
    });
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onCard: card => cards.push(card), onAnswer() {} });
    await relay.start();
    relay.onPartial('S1', 'それでブラッククロー');
    await waitUntil(() => liveChannel.calls.length === 1);
    await pause(30);
    assert.deepEqual(cards, [], '末尾の語は次の文字起こしを待つ');
    relay.onPartial('S1', 'それでブラッククローバーの');   // 語が続いた: 言いかけだったので捨てる
    await pause(600);
    relay.onPartial('S1', 'それでブラッククローバーのノエル');
    await waitUntil(() => liveChannel.calls.length >= 2);
    await pause(30);
    relay.onPartial('S1', 'それでブラッククローバーのノエルのいいところ');   // 別の文字が続いた: 出す
    await pause(30);
    await relay.stop();
    assert.deepEqual(cards.filter(card => !card.pending).map(card => card.target), ['ノエル'], '質問の語そのものは回答候補にしない');
});

test('shows a term the AI completed from a word cut off at the end of a partial transcript without waiting', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const liveChannel = streamingLiveChannel(async (text, options) => options.partial
        ? [{ line: 1, category: '用語解説', heard: 'ブラッククロー', target: 'ブラッククローバー', message: '魔法の漫画。' }] : []);
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onCard: card => cards.push(card), onAnswer() {} });
    await relay.start();
    relay.onPartial('S1', 'それでブラッククロー');
    await waitUntil(() => cards.some(card => !card.pending));
    await relay.stop();
    assert.deepEqual(cards.map(card => `${card.target}:${card.pending ? '保留' : '完成'}`), ['ブラッククローバー:保留', 'ブラッククローバー:完成']);
});

test('limits answer candidates for one question across the early and final judgments', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = new Map();
    let updates = 0;
    const liveChannel = streamingLiveChannel(async (text, options) => options.partial
        ? [{ line: 1, category: '回答候補', target: 'アスタ', message: '主人公。' }, { line: 1, category: '回答候補', target: 'ユノ', message: 'ライバル。' }]
        : [{ line: 1, category: '回答候補', target: 'ノエル', message: '王族。' }, { line: 1, category: '回答候補', target: 'ヤミ', message: '団長。' }]);
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => {
            if (!card.pending) {
                cards.set(card.id, card);
                updates++;
            }
        },
        onAnswer() {},
    });
    await relay.start();
    relay.onPartial('S1', 'ブラクロのキャラだと誰');
    await waitUntil(() => updates === 2);
    relay.onLine('S1', 'ブラクロのキャラだと誰が好き？');
    await waitUntil(() => updates >= 3);
    await pause(50);
    await relay.stop();
    assert.equal(cards.size, 1);
    const [card] = cards.values();
    assert.equal(card.target, '');
    assert.equal(card.message, 'アスタ: 主人公。\nユノ: ライバル。\nノエル: 王族。');
});

test('gives a partial judgment the confirmed lines that are still being judged or waiting', async t => {
    t.mock.method(console, 'log', () => {});
    const calls = [];
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const liveChannel = {
        async connect() {},
        async ask(text, recent, summary, onItem, options = {}) {
            calls.push({ text, recent: [...recent], partial: Boolean(options.partial) });
            if (!options.partial) await blocked;   // 確定した発言の判定が終わらないうちに、次の発言が届く
            return [];
        },
        close() {},
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel });
    await relay.start();
    relay.onLine('S1', 'ヨルシカって知ってる？');
    await waitUntil(() => calls.length === 1);
    relay.onLine('本人', '知ってるよ。');
    relay.onPartial('S1', 'どんなところが好きなの');
    await waitUntil(() => calls.some(call => call.partial));
    const early = calls.find(call => call.partial);
    assert.deepEqual(early.recent.slice(-2), ['S1: ヨルシカって知ってる？', '本人: 知ってるよ。']);
    release();
    await waitUntil(() => calls.filter(call => !call.partial).length === 2);   // 待っていた「知ってるよ」も判定してから止める
    await relay.stop();
});

test('uses a shorter instruction without the 失言 and 警告 rules for partial judgments', () => {
    assert.doesNotMatch(EARLY_SYSTEM_PROMPT, /■ 失言|■ 警告|- 失言・警告: |デリカシー不足/);
    assert.match(EARLY_SYSTEM_PROMPT, /■ 用語解説/);
    assert.match(EARLY_SYSTEM_PROMPT, /■ 回答候補/);
    assert.match(EARLY_SYSTEM_PROMPT, /【途中の発言】/);
    assert.match(EARLY_SYSTEM_PROMPT, /【共通ルール】/);
});

test('emits 警告 with a valid subcategory and reads the legacy 敬語 category as a 警告 subcategory', async () => {
    const delivered = [];
    const relay = new Relay({ apiKey: 'x', selfIdentified: true, onAnswer: (_text, structured) => delivered.push(structured) });
    relay.deliver({ line: 1, category: '警告', subcategory: '自慢', target: '年収', message: '相手の話にも触れてみては。' }, [{ role: 'self' }]);
    relay.deliver({ line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃い', message: '外見への否定的な指摘は避けた方が無難です。' }, [{ role: 'self' }]);
    relay.deliver({ line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃い', message: '相手の発言には出さない。' }, [{ role: 'other' }]);
    relay.deliver({ line: 1, category: '警告', subcategory: 'でたらめ', target: '話題A', message: '話題を変えてみては。' }, [{ role: 'self' }]);
    relay.deliver({ line: 1, category: '敬語', target: '参られた', message: '「いらっしゃった」が適切。' }, [{ role: 'self' }]);
    relay.deliver({ line: 1, category: '失言', subcategory: '暴言', target: '死ね', message: '言い換えましょう。' }, [{ role: 'self' }]);
    relay.deliver({ line: 1, category: '警告', subcategory: '自慢', target: '年収', message: '別の言い方。' }, [{ role: 'other' }]);
    await pause(10);
    assert.deepEqual(delivered, [
        { category: '警告', subcategory: '自慢', target: '年収', message: '相手の話にも触れてみては。' },
        { category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃い', message: '外見への否定的な指摘は避けた方が無難です。' },
        { category: '警告', target: '話題A', message: '話題を変えてみては。' },
        { category: '警告', subcategory: '敬語', target: '参られた', message: '「いらっしゃった」が適切。' },
        { category: '失言', subcategory: '暴言', target: '死ね', message: '言い換えましょう。' },
    ]);
});

test('detects 一人語り, 質問なし and 沈黙 from the speech statistics and does not repeat them', () => {
    const state = createWarningState();
    const words = (speaker, from, to) => Array.from({ length: Math.round(to - from) }, (_, i) => ({ speaker, start: from + i, end: from + i + 0.9, text: 'あ' }));
    // 相手が先に少し話し、そのあと本人が70秒話し続ける
    const talk = [...words('S1', 0, 5), ...words('SELF', 5, 75)];
    assert.deepEqual(detectConversationWarnings(talk, 75, undefined, createWarningState()), []);
    const first = detectConversationWarnings(talk, 75, 'SELF', state);
    assert.deepEqual(first.map(item => item.subcategory), ['一人語り']);
    assert.equal(first[0].category, '警告');
    assert.deepEqual(detectConversationWarnings(talk, 76, 'SELF', state), []);   // 冷却中

    // 質問なし: 3分以上質問がない。質問したあとは出ない
    const long = [...words('S1', 0, 4), ...words('SELF', 4, 8), ...words('S1', 8, 200)];
    assert.deepEqual(detectConversationWarnings(long, 200, 'SELF', createWarningState()).map(item => item.subcategory), ['質問なし']);
    const asked = createWarningState();
    noteQuestion(asked, '昨日は何をしたの？', 150);
    assert.deepEqual(detectConversationWarnings(long, 200, 'SELF', asked), []);

    // 沈黙: 最後の発話から10秒。同じ無音では1回だけ
    const quiet = createWarningState();
    const spoken = [...words('S1', 0, 12), ...words('SELF', 12, 24)];
    assert.deepEqual(detectConversationWarnings(spoken, 30, 'SELF', quiet), []);
    assert.deepEqual(detectConversationWarnings(spoken, 35, 'SELF', quiet).map(item => item.subcategory), ['沈黙']);
    assert.deepEqual(detectConversationWarnings(spoken, 50, 'SELF', quiet), []);
    assert.deepEqual(detectConversationWarnings(spoken.slice(0, 5), 5.5, 'SELF', createWarningState()), []);
});

test('shows answer candidates on the user own line only while the user is stuck recalling something', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const liveChannel = {
        async connect() {},
        async ask(text, recent, summary, onItem) {
            onItem({ line: 1, category: '回答候補', target: '季節は次々死んでいく', message: 'amazarashi の代表曲。' });
            onItem({ line: 2, category: '回答候補', target: 'ルフィ', message: '主人公。' });
            return [];
        },
        close() {},
    };
    const relay = new Relay({ apiKey: 'test-key', liveChannel, selfIdentified: true, onAnswer: (_, item) => answers.push(item.target) });
    await relay.start();
    relay.pending.push(
        { speaker: '本人', text: 'amazarashiの、えー、なんだろうな', role: 'self' },
        { speaker: '本人', text: 'ワンピース好きだよ', role: 'self' },
    );
    relay.wake?.();
    await waitUntil(() => answers.length > 0);
    await pause(20);
    await relay.stop();
    assert.deepEqual(answers, ['季節は次々死んでいく']);
});

test('gives answer candidates only on lines that ask for an answer, and never offers a bare reply', async t => {
    t.mock.method(console, 'log', () => {});
    const answers = [];
    const liveChannel = {
        async connect() {},
        async ask(text, recent, summary, onItem) {
            text.split('\n').forEach((_, index) => {
                onItem({ line: index + 1, category: '回答候補', target: `候補${index + 1}`, message: '理由。' });
            });
            onItem({ line: 5, category: '回答候補', target: '知っている', message: '返事。' });
            return [];
        },
        close() {},
    };
    const relay = new Relay({ apiKey: 'test-key', liveChannel, selfIdentified: true, onAnswer: (_, item) => answers.push(item.target) });
    await relay.start();
    relay.pending.push(
        { speaker: 'S1', text: 'ギターの人がかっこいいんだよね', role: 'other' },     // 話題を出しただけ
        { speaker: 'S1', text: '京都って行ったことある', role: 'other' },             // はい／いいえの確認
        { speaker: 'S1', text: 'スプラトゥーンってやったことある？', role: 'other' }, // はい／いいえの確認
        { speaker: 'S1', text: '一番好きな曲は選べないんだけど', role: 'other' },     // 好みを促す
        { speaker: 'S1', text: 'どこがよかった', role: 'other' },                     // 疑問詞（「？」なし）
        { speaker: 'S1', text: '女の子のキャラの中だと？', role: 'other' },           // 省略された質問
    );
    relay.wake?.();
    await waitUntil(() => answers.length >= 3);
    await pause(20);
    await relay.stop();
    assert.deepEqual(answers, ['候補4', '候補5', '候補6']);
});

test('groups multiple answer candidates for one question into a single card in HTTP state and SSE', async t => {
    t.mock.method(console, 'log', () => {});
    let relayOptions;
    const request = await startServer(t, {
        relayEnabled: true,
        geminiApiKey: 'test-key',
        streamAudio: () => ({ send() {}, close() {}, finish() {} }),
        relayFactory: options => {
            relayOptions = options;
            return { async start() {}, onPartial() {}, onLine() {}, async stop() {} };
        },
    });

    const { data: created } = await request('POST', '/sessions?mode=microphone');
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(`${request.root}/sessions/${created.id}/events`, { signal: controller.signal });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    const nextEvent = async () => {
        while (!buffer.includes('\n\n')) buffer += (await reader.read()).value;
        const [block] = buffer.split('\n\n', 1);
        buffer = buffer.slice(block.length + 2);
        if (block.startsWith(':')) return nextEvent();
        const [, event] = /^event: (.+)$/m.exec(block);
        const [, data] = /^data: (.+)$/m.exec(block);
        return { event, data: JSON.parse(data) };
    };
    assert.equal((await nextEvent()).event, 'state');

    // Relay と同じように、同じ id (c1) で1件目→統合後の2件目を送る
    relayOptions.onCard({ id: 'c1', category: '回答候補', target: 'ルフィ', message: '', pending: true });
    assert.deepEqual(await nextEvent(), { event: 'card', data: { id: 'c1', category: '回答候補', target: 'ルフィ', message: '', pending: true } });

    relayOptions.onCard({ id: 'c1', category: '回答候補', target: 'ルフィ', message: '主人公。', pending: false });
    relayOptions.onAnswer('回答候補：ルフィ:\n主人公。', { category: '回答候補', target: 'ルフィ', message: '主人公。' }, { id: 'c1' });
    assert.deepEqual(await nextEvent(), { event: 'card', data: { id: 'c1', category: '回答候補', target: 'ルフィ', message: '主人公。', pending: false } });

    relayOptions.onCard({ id: 'c1', category: '回答候補', target: '', message: 'ルフィ：主人公。\nゾロ：剣士。', pending: false });
    relayOptions.onAnswer('回答候補：ルフィ：主人公。\nゾロ：剣士。', { category: '回答候補', target: '', message: 'ルフィ：主人公。\nゾロ：剣士。' }, { id: 'c1' });
    assert.deepEqual(await nextEvent(), { event: 'card', data: { id: 'c1', category: '回答候補', message: 'ルフィ：主人公。\nゾロ：剣士。', pending: false } });

    const { data: state } = await request('GET', `/sessions/${created.id}`);
    assert.deepEqual(state.feedbackItems, [
        { id: 'c1', category: '回答候補', target: '', message: 'ルフィ：主人公。\nゾロ：剣士。' },
    ]);
    assert.deepEqual(state.feedback, ['回答候補：ルフィ：主人公。\nゾロ：剣士。']);
    controller.abort();
});

test('allows a combined answer candidate card whose target names the question topic', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const liveChannel = streamingLiveChannel(async () => [
        { line: 1, category: '回答候補', target: 'ワンピースの好きなキャラ', message: 'ルフィ（主人公）、ゾロ（剣士）。' },
    ]);
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => { if (!card.pending) cards.push(card); },
        onAnswer() {},
    });
    await relay.start();
    relay.onLine('S1', 'ワンピースの好きなキャラって誰？');
    await waitUntil(() => cards.length === 1);
    await relay.stop();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].target, 'ワンピースの好きなキャラ');
    assert.equal(cards[0].message, 'ルフィ（主人公）、ゾロ（剣士）。');
});

test('updates the same answer candidate card across consecutive utterances about the same subject', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = new Map();
    const liveChannel = streamingLiveChannel(async text => text.includes('どこがよかった')
        ? [{ line: 1, category: '回答候補', target: '京都のおすすめスポット', message: '清水寺、金閣寺、伏見稲荷大社。' }]
        : [{ line: 1, category: '回答候補', target: '京都の見どころ', message: '歴史的な寺社仏閣。' }]);
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => { if (!card.pending) cards.set(card.id, card); },
        onAnswer() {},
    });
    await relay.start();
    relay.onLine('S1', '京都ってどんなところがおすすめ？');
    await waitUntil(() => cards.size === 1);
    relay.onLine('S1', 'どこがよかった？');
    await waitUntil(() => [...cards.values()][0]?.target === '京都のおすすめスポット');
    await relay.stop();
    assert.equal(cards.size, 1);
    const [card] = cards.values();
    assert.equal(card.target, '京都のおすすめスポット');
    assert.equal(card.message, '清水寺、金閣寺、伏見稲荷大社。');
});

test('applies Speechmatics diarization option overrides and env sensitivity', () => {
    let sentConfig;
    class MockSocket extends EventTarget {
        readyState = WebSocket.OPEN;
        bufferedAmount = 0;
        send(data) {
            if (typeof data === 'string') {
                const message = JSON.parse(data);
                if (message.message === 'StartRecognition') sentConfig = message.transcription_config;
            }
        }
        close() {}
    }

    const previousEnv = process.env.SPEECHMATICS_SPEAKER_SENSITIVITY;
    process.env.SPEECHMATICS_SPEAKER_SENSITIVITY = '0.65';
    try {
        let socket;
        const stream = openSpeechmatics('test-key', { partial() {}, final() {}, complete() {}, error() {} }, class extends MockSocket {
            constructor() {
                super();
                socket = this;
            }
        }, { identifiers: ['id-1'] });
        socket.dispatchEvent(new Event('open'));
        assert.equal(sentConfig.speaker_diarization_config.speaker_sensitivity, 0.65);
        assert.equal(sentConfig.max_delay, 2);
        stream.close();

        const stream2 = openSpeechmatics('test-key', { partial() {}, final() {}, complete() {}, error() {} }, class extends MockSocket {
            constructor() {
                super();
                socket = this;
            }
        }, {
            identifiers: ['id-1', 'id-2'],
            speakerSensitivity: 0.55,
            maxDelay: 3,
            preferCurrentSpeaker: true,
            maxSpeakers: 3,
        });
        socket.dispatchEvent(new Event('open'));
        assert.deepEqual(sentConfig, {
            language: 'ja',
            diarization: 'speaker',
            enable_partials: true,
            max_delay: 3,
            model: 'enhanced',
            speaker_diarization_config: {
                speakers: [{ label: 'Self', speaker_identifiers: ['id-1', 'id-2'] }],
                speaker_sensitivity: 0.55,
                prefer_current_speaker: true,
                max_speakers: 3,
            },
        });
        stream2.close();
    } finally {
        if (previousEnv === undefined) delete process.env.SPEECHMATICS_SPEAKER_SENSITIVITY;
        else process.env.SPEECHMATICS_SPEAKER_SENSITIVITY = previousEnv;
    }
});

test('benchmark-diarization parses WAV, truth intervals, and evaluates self and other speaker accuracy', () => {
    const pcm = Buffer.alloc(1600, 1);
    const wavBytes = wav(pcm);
    assert.deepEqual(parseWav(wavBytes), pcm);
    assert.throws(() => parseWav(Buffer.from('not-a-wav')), /RIFF\/WAVE|WAV ファイルが不正/);

    const truth = parseTruth(`
        # コメント
        0.0-4.0 Self
        4.0-8.0 A
        8.0-12.0 B
    `);
    assert.equal(truth.length, 3);
    assert.deepEqual(parseTruth(JSON.stringify([{ start: 1, end: 2, speaker: 'Self' }])), [{ start: 1, end: 2, speaker: 'Self' }]);

    const metrics = evaluateDiarization([
        { speaker: 'Self', start: 0.0, end: 3.0 },
        { speaker: 'S1', start: 3.0, end: 4.0 },
        { speaker: 'S1', start: 4.0, end: 7.0 },
        { speaker: 'Self', start: 7.0, end: 8.0 },
        { speaker: 'S2', start: 8.0, end: 12.0 },
    ], truth);
    assert.equal(metrics.evaluated, true);
    assert.equal(metrics.selfRecall, 0.75);
    assert.equal(metrics.selfPrecision, 0.75);
    assert.equal(metrics.falseNegativeSeconds, 1);
    assert.equal(metrics.falsePositiveSeconds, 1);
    assert.equal(metrics.otherSeparationAccuracy, 7 / 8);
    assert.equal(metrics.speakerSwitches, 3);
});

test('allows manually switching the self speaker mid-conversation while preserving auto identification', async t => {
    let upstream;
    class MockSocket extends EventTarget {
        readyState = WebSocket.OPEN;
        bufferedAmount = 0;
        constructor() {
            super();
            upstream = this;
        }
        send() {}
        emit(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
        start() {
            this.dispatchEvent(new Event('open'));
            this.emit({ message: 'RecognitionStarted' });
        }
        close() {}
    }

    const relayLines = [];
    let relayInstance;
    const request = await startServer(t, {
        relayEnabled: true,
        geminiApiKey: 'test-key',
        relayFactory: options => {
            const relay = new Relay({
                ...options,
                apiKey: 'test-key',
                liveChannel: {
                    async connect() {},
                    async ask(text) {
                        relayLines.push(text);
                        return [];
                    },
                    close() {},
                },
                summaryChannel: { async summarize() { return emptySummary(); } },
            });
            relayInstance = relay;
            return relay;
        },
        streamAudio: (callbacks, options) => openSpeechmatics('test-key', callbacks, MockSocket, options),
    });

    const created = await request(
        'POST',
        '/sessions?mode=microphone',
        JSON.stringify({ voiceProfile: ['auto-id'] }),
        'application/json',
    );
    assert.equal(created.code, 201);
    const path = `/sessions/${created.data.id}`;
    upstream.start();
    const chunk = Buffer.alloc(BYTES_PER_SECOND);
    await request('PUT', `${path}/audio/0`, chunk);

    const word = (speaker, content, start_time, end_time) => ({
        type: 'word', start_time, end_time, alternatives: [{ speaker, content }],
    });
    const eos = () => ({ type: 'punctuation', is_eos: true, alternatives: [{ content: '。' }] });

    // 自動認識で Self と S2 が検出される
    upstream.emit({
        message: 'AddTranscript',
        metadata: { end_time: 1.0 },
        results: [
            word('Self', 'はじめまして', 0, 0.4), eos(),
            word('S2', 'よろしくおねがいします', 0.5, 1.0), eos(),
        ],
    });
    await waitUntil(() => relayLines.length >= 1);

    const initial = (await request('GET', path)).data;
    assert.deepEqual(initial.segments.map(s => s.speaker), [0, 1]);
    assert.equal(initial.speakers.find(s => s.speaker === 0)?.key, 'Self');
    assert.equal(initial.speakers.find(s => s.speaker === 1)?.key, 'S2');

    // speaker_id 警告で一旦本人未特定になった後でも、手動選択で復帰し、S2 を自分として再計算する
    upstream.emit({ message: 'Warning', type: 'speaker_id', reason: 'no match' });
    assert.equal(relayInstance.config.selfIdentified, false);

    // 不正なラベルは 400
    assert.equal((await request('PUT', `${path}/self-speaker`, JSON.stringify({ speakerKey: 'UU' }), 'application/json')).code, 400);
    assert.equal((await request('PUT', `${path}/self-speaker`, JSON.stringify({ speakerKey: 'S9' }), 'application/json')).code, 400);

    const switched = await request('PUT', `${path}/self-speaker`, JSON.stringify({ speakerKey: 'S2' }), 'application/json');
    assert.equal(switched.code, 200);
    assert.equal(relayInstance.config.selfIdentified, true);
    assert.deepEqual(switched.data.segments.map(s => s.speaker), [1, 0]);
    assert.equal(switched.data.speakers.find(s => s.speaker === 0)?.key, 'S2');
    assert.equal(switched.data.speakers.find(s => s.speaker === 1)?.key, 'Self');
    assert.ok(relayInstance.history.some(line => line.startsWith('本人: よろしくおねがいします')));
    assert.ok(relayInstance.selfLines.some(line => line.includes('よろしくおねがいします')));

    // 以降の partial / final も S2 が本人として扱われる
    upstream.emit({
        message: 'AddPartialTranscript',
        metadata: { transcript: 'そうですね' },
        results: [word('S2', 'そうですね', 1.1, 1.4)],
    });
    const partialState = (await request('GET', path)).data;
    assert.equal(partialState.partialIsSelf, true);
    assert.equal(partialState.partialSpeaker, 0);

    upstream.emit({
        message: 'AddTranscript',
        metadata: { end_time: 1.5 },
        results: [word('S2', 'そうですね', 1.1, 1.4), eos()],
    });
    await waitUntil(() => relayLines.some(text => text.includes('本人: そうですね')));

    // 録音終了後は 409
    await request('POST', `${path}/finish`);
    assert.equal((await request('PUT', `${path}/self-speaker`, JSON.stringify({ speakerKey: 'Self' }), 'application/json')).code, 409);
});

test('passes subcategory and target to onHead for 警告 and 失言 before message arrives', () => {
    const parser = new JsonArrayStreamParser();
    const json = JSON.stringify([
        { line: 1, category: '警告', subcategory: 'デリカシー不足', heard: '', target: 'メイク濃くない？', message: '外見への指摘は控えめに。', topic: '' },
        { line: 2, category: '失言', subcategory: '暴言', heard: '', target: 'バカじゃないの', message: '相手を傷つける言い方です。', topic: '' },
    ]);
    const events = [];
    for (let i = 0; i < json.length; i += 4) {
        for (const item of parser.feed(json.slice(i, i + 4), head => events.push(['head', head]))) {
            events.push(['item', `${item.category}:${item.subcategory}:${item.target}`]);
        }
    }
    assert.deepEqual(events, [
        ['head', { index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', heard: '', target: 'メイク濃くない？' }],
        ['item', '警告:デリカシー不足:メイク濃くない？'],
        ['head', { index: 1, line: 2, category: '失言', subcategory: '暴言', heard: '', target: 'バカじゃないの' }],
        ['item', '失言:暴言:バカじゃないの'],
    ]);
});

test('shows pending cards for 警告, 失言, and legacy 敬語, while skipping duplicates, 引き直し, and partial warnings', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    let callCount = 0;
    let partialDone = false;
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recent, summary, onItem, options = {}) {
            if (options.partial) {
                options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った？' });
                onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '体型への指摘は控えめに。' });
                partialDone = true;
                return [];
            }
            callCount++;
            if (callCount === 1) {
                const items = [
                    { line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？', message: '外見への指摘は避けた方が無難です。' },
                    { line: 1, category: '失言', subcategory: '暴言', target: '消えろ', message: '攻撃的な表現は控えましょう。' },
                    { line: 1, category: '敬語', target: '参られた', message: '「いらっしゃった」が適切です。' },
                    { line: 1, category: '引き直し', target: 't1', message: '古い話題を参照。' },
                ];
                for (const [index, item] of items.entries()) {
                    options.onHead?.({ index, line: item.line, category: item.category, subcategory: item.subcategory, target: item.target });
                    await pause(5);
                    onItem({ ...item, index });
                }
                return items;
            }
            // 既出ターゲットの再指摘は先出しもしない
            options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？' });
            onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？', message: '重複。' });
            return [];
        },
    };
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => cards.push(card),
        onAnswer() {},
    });
    await relay.start();
    relay.onPartial('S1', '太った？って聞いてきた');
    await waitUntil(() => partialDone);
    relay.onLine('本人', '今日なんかメイク濃くない？消えろ、参られた');
    await waitUntil(() => cards.filter(c => !c.pending).length === 3);
    relay.onLine('本人', 'メイク濃くない？って言ったけど');
    await waitUntil(() => callCount === 2);
    await pause(20);
    await relay.stop();

    assert.deepEqual(cards, [
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？', message: '', pending: true },
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？', message: '外見への指摘は避けた方が無難です。', pending: false },
        { id: 'c2', category: '失言', subcategory: '暴言', target: '消えろ', message: '', pending: true },
        { id: 'c2', category: '失言', subcategory: '暴言', target: '消えろ', message: '攻撃的な表現は控えましょう。', pending: false },
        { id: 'c3', category: '警告', subcategory: '敬語', target: '参られた', message: '', pending: true },
        { id: 'c3', category: '警告', subcategory: '敬語', target: '参られた', message: '「いらっしゃった」が適切です。', pending: false },
    ]);
});

test('judges confirmed lines in parallel without queue blocking while preserving history order', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const calls = [];
    let releaseFirst;
    const firstBlocked = new Promise(resolve => { releaseFirst = resolve; });
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recentLines, summary, onItem, options = {}) {
            calls.push({ text, recentLines: [...recentLines] });
            if (text.includes('カフェ')) {
                await firstBlocked;
                return [];
            }
            options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？' });
            await pause(5);
            onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？', message: '外見への否定的な指摘は控えめに。' });
            return [];
        },
    };
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => cards.push(card),
        onAnswer() {},
    });
    await relay.start();
    relay.onLine('S1', 'このカフェ雰囲気いいね');
    await waitUntil(() => calls.length === 1);
    relay.onLine('本人', '今日なんかメイク濃くない？');
    // 先行する S1 の判定完了を待たずに本人の警告カードが出る
    await waitUntil(() => cards.some(c => !c.pending && c.target === 'メイク濃くない？'));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].recentLines, ['S1: このカフェ雰囲気いいね']);
    releaseFirst();
    await relay.stop();
    assert.deepEqual(relay.history, [
        'S1: このカフェ雰囲気いいね',
        '本人: 今日なんかメイク濃くない？',
    ]);
});

test('keeps other parallel batches completing when one batch fails permanently', async t => {
    t.mock.method(console, 'log', () => {});
    const errorLogs = [];
    t.mock.method(console, 'error', (...args) => errorLogs.push(args.join(' ')));
    let releaseSecond;
    const secondBlocked = new Promise(resolve => { releaseSecond = resolve; });
    const calls = [];
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text) {
            calls.push(text);
            if (text.includes('失敗する発話')) {
                throw Object.assign(new Error('invalid model'), { status: 403 });
            }
            await secondBlocked;
            return [];
        },
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel });
    await relay.start();
    relay.onLine('S1', '成功する発話');
    await waitUntil(() => calls.length === 1);
    relay.onLine('本人', '失敗する発話');
    await waitUntil(() => errorLogs.some(msg => msg.includes('Gemini送信保留')));
    releaseSecond();
    await waitUntil(() => relay.history.includes('S1: 成功する発話'));
    await assert.rejects(relay.stop(), /1件の発話が未送信です/);
    assert.deepEqual(relay.history, ['S1: 成功する発話']);
    assert.equal(relay.pending.length, 1);
    assert.equal(relay.pending[0].text, '失敗する発話');
});

test('judges デリカシー不足 on partial user speech and deduplicates across partials and final line', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const calls = [];
    let partialCount = 0;
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recent, summary, onItem, options = {}) {
            calls.push({ text, partial: Boolean(options.partial) });
            if (options.partial) {
                partialCount++;
                const excerpt = partialCount === 1 ? 'メイク濃' : 'メイク濃くない？';
                options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: excerpt });
                await pause(5);
                onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: excerpt, message: '外見への否定的な指摘は避けた方が無難です。' });
                return [];
            }
            options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？' });
            await pause(5);
            onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃くない？', message: '外見への指摘は控えめに。' });
            return [];
        },
    };
    const relay = new Relay({
        apiKey: 'test-key',
        selfIdentified: true,
        liveChannel,
        onCard: card => cards.push(card),
        onAnswer() {},
    });
    await relay.start();
    relay.onPartial('本人', '今日なんかメイク濃');
    await waitUntil(() => cards.some(c => !c.pending));
    // 同じ発言で既にデリカシー不足が出た後は、2回目の途中判定を走らせない
    await pause(420);
    relay.onPartial('本人', '今日なんかメイク濃くない？');
    await pause(20);
    relay.onLine('本人', '今日なんかメイク濃くない？');
    await waitUntil(() => calls.some(c => !c.partial));
    await pause(20);
    await relay.stop();

    assert.equal(calls.filter(c => c.partial).length, 1);
    assert.deepEqual(cards, [
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃', message: '', pending: true },
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: 'メイク濃', message: '外見への否定的な指摘は避けた方が無難です。', pending: false },
    ]);
});

test('ignores 失言 and non-delicacy 警告 during partial user speech', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    let partialDone = false;
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recent, summary, onItem, options = {}) {
            if (options.partial) {
                const items = [
                    { index: 0, line: 1, category: '失言', subcategory: '暴言', target: '消えろ', message: '暴言です。' },
                    { index: 1, line: 1, category: '警告', subcategory: '敬語', target: '参られた', message: '敬語です。' },
                    { index: 2, line: 1, category: '警告', subcategory: '自慢', target: '年収', message: '自慢です。' },
                ];
                for (const item of items) {
                    options.onHead?.(item);
                    onItem(item);
                }
                partialDone = true;
            }
            return [];
        },
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onCard: card => cards.push(card), onAnswer() {} });
    await relay.start();
    relay.onPartial('本人', '消えろ参られた年収高い');
    await waitUntil(() => partialDone);
    await pause(20);
    await relay.stop();
    assert.deepEqual(cards, []);
});

test('does not supersede an in-flight partial delicacy judgment when another speaker finishes a line', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    let releasePartial;
    const gate = new Promise(resolve => { releasePartial = resolve; });
    let partialStarted = false;
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recent, summary, onItem, options = {}) {
            if (options.partial) {
                partialStarted = true;
                await gate;
                options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った？' });
                await pause(5);
                onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '体型への指摘は控えめに。' });
            }
            return [];
        },
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onCard: card => cards.push(card), onAnswer() {} });
    await relay.start();
    relay.onPartial('本人', 'あれ前よりちょっと太った');
    await waitUntil(() => partialStarted);
    // 相手の発言が確定しても、本人の先行判定は潰されない
    relay.onLine('S1', 'メニューどれにしようかな');
    releasePartial();
    await waitUntil(() => cards.some(c => !c.pending));
    await relay.stop();
    assert.deepEqual(cards, [
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '', pending: true },
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '体型への指摘は控えめに。', pending: false },
    ]);
});

test('allows final line to emit デリカシー不足 when an incomplete partial pending card was removed', async t => {
    t.mock.method(console, 'log', () => {});
    const cards = [];
    const liveChannel = {
        async connect() {},
        close() {},
        async ask(text, recent, summary, onItem, options = {}) {
            if (options.partial) {
                // target だけ出して message を出さずに終わる（保留中カードが取り消される）
                options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った' });
                return [];
            }
            options.onHead?.({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った？' });
            await pause(5);
            onItem({ index: 0, line: 1, category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '体型への指摘は控えめに。' });
            return [];
        },
    };
    const relay = new Relay({ apiKey: 'test-key', selfIdentified: true, liveChannel, onCard: card => cards.push(card), onAnswer() {} });
    await relay.start();
    relay.onPartial('本人', 'あれ前よりちょっと太った');
    await waitUntil(() => cards.some(c => c.removed));
    relay.onLine('本人', 'あれ、前よりちょっと太った？');
    await waitUntil(() => cards.some(c => !c.pending && !c.removed));
    await relay.stop();
    assert.deepEqual(cards, [
        { id: 'c1', category: '警告', subcategory: 'デリカシー不足', target: '太った', message: '', pending: true },
        { id: 'c1', removed: true },
        { id: 'c2', category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '', pending: true },
        { id: 'c2', category: '警告', subcategory: 'デリカシー不足', target: '太った？', message: '体型への指摘は控えめに。', pending: false },
    ]);
});

test('allSpeakers (demo mode) judges every speaker as both self and other even when the voice is registered', () => {
    const normal = new Relay({ apiKey: 'test-key', selfIdentified: true });
    assert.equal(normal.speakersIdentified, true);
    assert.equal(speakerRole('S1', normal.speakersIdentified), 'other');
    const demo = new Relay({ apiKey: 'test-key', selfIdentified: true, allSpeakers: true });
    assert.equal(demo.speakersIdentified, false);
    assert.equal(speakerRole('S1', demo.speakersIdentified), 'any');
    assert.equal(speakerRole('本人', demo.speakersIdentified), 'any');
    demo.remapSelfSpeakers(new Set(['S2']));
    assert.equal(demo.speakersIdentified, false);
});
