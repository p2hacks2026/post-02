// 台本（「話者: 発言」の行）を、話す速さに合わせた途中結果（partial）と確定（final）として Relay に流し、
// 語が文字起こしに現れてからカードが出るまでの遅れを測る。Speechmatics は使わない。AI は .env の設定（LLM_PROVIDER）を使う。
//   node backend/tools/replay.mjs <台本.txt> [--repeat 回数] [--cps 1秒あたりの文字数] [--final-delay 秒] [--gap 秒] [--json 出力.jsonl]
// 遅れ = カードが出た時刻 − その語（target か、直す前の表記 heard）を含む途中結果が最初に届いた時刻
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Relay } from '../relay.mjs';

try {
    process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url)));
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

const args = process.argv.slice(2);
const option = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index < 0 ? fallback : args.splice(index, 2)[1];
};
const repeat = Number(option('repeat', 1));
const cps = Number(option('cps', 8));                  // 日本語の会話でおよそ 7〜8 文字/秒
const partialMs = Number(option('partial-ms', 300));   // Speechmatics の途中結果の間隔
const finalDelay = Number(option('final-delay', 1.5)); // 文末から確定が届くまで（max_delay は 2 秒）
const gap = Number(option('gap', 1.5));                // 次の発言までの間
const jsonOut = option('json', '');
const file = args[0];
if (!file) throw new Error('使い方: node backend/tools/replay.mjs <台本.txt> [--repeat 回数]');

const script = readFileSync(file, 'utf8').split(/\r?\n/)
    .map(line => /^\s*([^#:：]+)[:：]\s*(.+)$/.exec(line))
    .filter(Boolean)
    .map(([, speaker, text]) => ({ speaker: speaker.trim(), text: text.trim() }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pct = (values, p) => values.length ? values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)] : NaN;
const summary = values => {
    const sorted = [...values].sort((a, b) => a - b);
    const within = sorted.filter(value => value <= 1).length;
    return `${sorted.length}件 中央値 ${pct(sorted, 0.5).toFixed(2)}s p90 ${pct(sorted, 0.9).toFixed(2)}s 1秒以内 ${(100 * within / (sorted.length || 1)).toFixed(0)}%`;
};

const candidateShown = []; // 回答候補: 質問の文末が途中結果に届いてから、最初の候補が出るまで
const firstShown = [];   // 保留中を含め、カードが最初に画面に出るまで
const completed = [];    // 本文が埋まるまで
const waits = [];        // 内訳: 語が届いてから AI に送るまで
const aiTimes = [];      // 内訳: 送ってからカードが出るまで
const firstTokens = [];  // 内訳: 送ってから AI の最初の応答まで
for (let run = 1; run <= repeat; run++) {
    const heard = [];    // { at, text }
    const cards = new Map();
    const timings = new Map();   // カード id → 最初に出したときの判定の内訳
    const log = (type, data) => jsonOut && appendFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), run, type, ...data }) + '\n');
    const relay = new Relay({
        selfIdentified: script.some(line => line.speaker === '本人'),
        onAnswer: () => {},
        onTiming: (id, timing) => timings.set(id, timing),
        onCard: card => {
            const now = Date.now();
            if (card.removed) {
                console.log(`  - 取り消し ${cards.get(card.id)?.target ?? card.id}`);
                log('removed', { id: card.id });
                return;
            }
            const entry = cards.get(card.id) ?? { first: now, target: card.target, category: card.category };
            cards.set(card.id, entry);
            if (!card.pending) entry.done = now;
            entry.target = card.target;
            log('card', { ...card });
            console.log(`  ${card.pending ? '…' : '★'} ${card.category}${card.subcategory ? `（${card.subcategory}）` : ''}：${card.target ?? ''}${card.pending ? '' : ` — ${card.message}`}`);
        },
    });
    await relay.start();
    console.log(`\n=== ${file} ${run}/${repeat}`);
    for (const { speaker, text } of script) {
        console.log(`${speaker}: ${text}`);
        const started = Date.now();
        for (let length = 0; length < text.length;) {
            length = Math.min(text.length, Math.max(length + 1, Math.round((Date.now() - started) / 1000 * cps)));
            const partial = text.slice(0, length);
            heard.push({ at: Date.now(), text: partial, speaker, end: length === text.length });
            log('partial', { speaker, text: partial });
            relay.onPartial(speaker, partial);
            if (length < text.length) await sleep(partialMs);
        }
        await sleep(finalDelay * 1000);
        log('line', { speaker, text });
        relay.onLine(speaker, text);
        await sleep(gap * 1000);
    }
    while (relay.pending.length && !relay.retryBlocked) await sleep(200);
    await sleep(3000);   // 遅れて届くカードを待つ
    await relay.stop().catch(error => console.error(error.message));

    for (const [id, card] of cards) {
        // AI が誤変換を直したカードは、聞こえた表記（heard）で文字起こしを探す
        const key = normalize(timings.get(id)?.heard || card.target || '');
        const isSelfWarning = card.category === '警告' || card.category === '失言';
        const targetLogs = heard.filter(entry => (isSelfWarning ? entry.speaker === '本人' : entry.speaker !== '本人'));
        // 回答候補は、答えの語が会話の前の方に出ていることがあるので、質問の行（判定に使った本文）が届いた時刻から測る
        const first = card.category === '回答候補'
            ? null
            : (targetLogs.find(entry => key && normalize(entry.text).includes(key))
                ?? (isSelfWarning ? targetLogs.filter(entry => entry.end && entry.at <= card.first).at(-1) : null));
        if (!first) {
            if (card.category === '回答候補') {
                // 質問の行（判定に使った本文）が届いた時刻から測る。分からなければ、カードより前の最後の文末から
                const lineText = normalize(timings.get(id)?.lineText ?? '');
                const end = (lineText && heard.find(entry => normalize(entry.text) === lineText))
                    || heard.filter(entry => entry.end && entry.at <= card.first).at(-1);
                if (end && !candidateShown.some(value => value.end === end)) {
                    candidateShown.push({ end, lag: (card.first - end.at) / 1000 });
                    console.log(`  ${((card.first - end.at) / 1000).toFixed(2).padStart(6)}s 表示（質問の行が届いてから） 回答候補：${card.target}`);
                }
                continue;
            }
            console.log(`  ?  ${card.category}：${card.target}（文字起こしに見つからない: 表記の訂正など）`);
            continue;
        }
        const shown = (card.first - first.at) / 1000;
        firstShown.push(shown);
        const timing = timings.get(id);
        let parts = '';
        if (timing) {
            const wait = (timing.askStart - first.at) / 1000;
            const ai = (card.first - timing.askStart) / 1000;
            waits.push(wait);
            aiTimes.push(ai);
            firstTokens.push(timing.first / 1000);
            parts = `（送るまで ${wait.toFixed(2)}s ＋ AI ${ai.toFixed(2)}s、${timing.partial ? '途中' : '確定'}）`;
        }
        if (card.done) completed.push((card.done - first.at) / 1000);
        console.log(`  ${shown.toFixed(2).padStart(6)}s 表示 / ${card.done ? `${((card.done - first.at) / 1000).toFixed(2)}s 完成` : '未完成'}  ${card.category}：${card.target}${parts}`);
    }
}

function normalize(text) {
    return String(text).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

console.log(`\n表示（保留中を含む）: ${summary(firstShown)}`);
console.log(`完成: ${summary(completed)}`);
const median = values => pct([...values].sort((a, b) => a - b), 0.5).toFixed(2);
console.log(`内訳（表示の中央値）: 送るまで ${median(waits)}s ＋ AI ${median(aiTimes)}s（うち最初の応答 ${median(firstTokens)}s）`);
console.log(`回答候補（質問の行が届いてから最初の1件）: ${summary(candidateShown.map(value => value.lag))}`);
