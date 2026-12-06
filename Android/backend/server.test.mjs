import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { BYTES_PER_SECOND, summarize, wav } from './analysis.mjs';
import { createBackend } from './server.mjs';

async function startServer(t, options) {
    const server = createBackend(options).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const root = `http://127.0.0.1:${server.address().port}`;
    return async (method, path, body) => {
        const headers = body && { 'Content-Type': 'application/octet-stream' };
        const response = await fetch(root + path, { method, headers, body });
        return { code: response.status, data: await response.json() };
    };
}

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
