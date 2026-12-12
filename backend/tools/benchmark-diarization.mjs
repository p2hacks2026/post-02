// Speechmatics の話者識別・話者分離パラメータを同じ録音音声で定量比較するベンチマークツール
//   node backend/tools/benchmark-diarization.mjs --enroll self.wav --audio conv.wav [--truth truth.txt]
//   node backend/tools/benchmark-diarization.mjs --profile-in profile.json --audio conv.wav --sensitivity 0.5,0.6,0.7,0.8
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BYTES_PER_SECOND, SAMPLE_RATE } from '../analysis.mjs';
import { openSpeechmatics, SELF_LABEL } from '../speechmatics.mjs';

const CHUNK_BYTES = BYTES_PER_SECOND / 4; // 0.25秒分 (8,000 bytes)
const FFMPEG_HINT = 'ffmpeg -i input.m4a -ar 16000 -ac 1 -f wav output.wav';

/**
 * RIFF/WAVE バッファから 16kHz / 16bit PCM / モノラルの raw PCM を取り出す。
 * @param {Buffer} buffer
 * @returns {Buffer}
 */
export function parseWav(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
        throw new Error(`WAV ファイルが不正です。変換例: ${FFMPEG_HINT}`);
    }
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error(`RIFF/WAVE 形式ではありません。変換例: ${FFMPEG_HINT}`);
    }
    let offset = 12;
    let fmt = null;
    let data = null;
    while (offset + 8 <= buffer.length) {
        const id = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        const start = offset + 8;
        const end = start + size;
        if (end > buffer.length) break;
        if (id === 'fmt ') {
            if (size < 16) throw new Error(`WAV fmt チャンクが不正です。変換例: ${FFMPEG_HINT}`);
            fmt = {
                audioFormat: buffer.readUInt16LE(start),
                channels: buffer.readUInt16LE(start + 2),
                sampleRate: buffer.readUInt32LE(start + 4),
                bitsPerSample: buffer.readUInt16LE(start + 14),
            };
        } else if (id === 'data') {
            data = buffer.subarray(start, end);
        }
        offset = end + (size % 2);
    }
    if (!fmt || !data) {
        throw new Error(`WAV の fmt/data チャンクが見つかりません。変換例: ${FFMPEG_HINT}`);
    }
    if (fmt.audioFormat !== 1 || fmt.channels !== 1 || fmt.sampleRate !== SAMPLE_RATE || fmt.bitsPerSample !== 16) {
        throw new Error(
            `音声形式が未対応です (format=${fmt.audioFormat}, ch=${fmt.channels}, rate=${fmt.sampleRate}, bits=${fmt.bitsPerSample})。` +
            ` 16kHz/16bit/mono PCM で用意してください。変換例: ${FFMPEG_HINT}`,
        );
    }
    return data;
}

/**
 * 正解話者区間ファイル（JSON配列 または `開始秒-終了秒 話者名` テキスト）を解析する。
 * @param {string} text
 * @returns {{ start: number, end: number, speaker: string }[]}
 */
export function parseTruth(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed)) throw new Error('正解 JSON は配列である必要があります。');
        return parsed.map((entry, index) => {
            const start = Number(entry?.start);
            const end = Number(entry?.end);
            const speaker = String(entry?.speaker ?? '').trim();
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !speaker) {
                throw new Error(`正解 JSON の ${index + 1} 件目が不正です。`);
            }
            return { start, end, speaker };
        });
    }
    const entries = [];
    for (const [index, rawLine] of trimmed.split(/\r?\n/).entries()) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^(\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)\s+(.+)$/.exec(line);
        if (!match) {
            throw new Error(`正解テキスト ${index + 1} 行目の形式が不正です: "${line}" (例: 0.0-4.5 Self)`);
        }
        const start = Number(match[1]);
        const end = Number(match[2]);
        const speaker = match[3].trim();
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !speaker) {
            throw new Error(`正解テキスト ${index + 1} 行目の時間または話者が不正です: "${line}"`);
        }
        entries.push({ start, end, speaker });
    }
    return entries;
}

/**
 * 2部グラフの重み最大1対1割当（バックトラック、小規模話者数向け）で他者分離精度を求める。
 */
function bestOneToOneMatch(truthSpeakers, predictedLabels, matrix) {
    if (!truthSpeakers.length) return 0;
    const used = new Set();
    let best = 0;
    function search(index, sum) {
        if (index === truthSpeakers.length) {
            if (sum > best) best = sum;
            return;
        }
        const truthSpeaker = truthSpeakers[index];
        // 未割当も許容（予測話者が少ない場合）
        search(index + 1, sum);
        for (const label of predictedLabels) {
            if (used.has(label)) continue;
            used.add(label);
            search(index + 1, sum + (matrix.get(truthSpeaker)?.get(label) ?? 0));
            used.delete(label);
        }
    }
    search(0, 0);
    return best;
}

/**
 * 単語タイムスタンプ列と正解話者区間から話者識別・分離指標を集計する。
 * @param {{ speaker: string, start: number, end: number }[]} words
 * @param {{ start: number, end: number, speaker: string }[]} truth
 * @param {string} [selfLabel]
 */
export function evaluateDiarization(words, truth = [], selfLabel = SELF_LABEL) {
    const detectedSpeakers = {};
    let speakerSwitches = 0;
    let previousSpeaker = null;
    for (const word of words) {
        if (!word || typeof word.speaker !== 'string' || !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end <= word.start) {
            continue;
        }
        const duration = word.end - word.start;
        detectedSpeakers[word.speaker] = (detectedSpeakers[word.speaker] ?? 0) + duration;
        if (previousSpeaker !== null && previousSpeaker !== word.speaker) speakerSwitches++;
        previousSpeaker = word.speaker;
    }

    if (!truth.length) {
        return {
            evaluated: false,
            speakerSwitches,
            detectedSpeakers,
        };
    }

    let trueSelfSeconds = 0;
    let predSelfSeconds = 0;
    let tpSelf = 0;
    let falseNegativeSeconds = 0;
    let falsePositiveSeconds = 0;
    let otherTotalSeconds = 0;
    const otherTruthSpeakers = new Set();
    const otherPredLabels = new Set();
    const otherMatrix = new Map();

    for (const word of words) {
        if (!word || typeof word.speaker !== 'string' || !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end <= word.start) {
            continue;
        }
        const isPredSelf = word.speaker === selfLabel;
        for (const seg of truth) {
            const overlap = Math.min(word.end, seg.end) - Math.max(word.start, seg.start);
            if (overlap <= 0) continue;
            const isTrueSelf = seg.speaker === selfLabel;
            if (isTrueSelf) {
                trueSelfSeconds += overlap;
                if (isPredSelf) tpSelf += overlap;
                else falseNegativeSeconds += overlap;
            } else {
                otherTotalSeconds += overlap;
                otherTruthSpeakers.add(seg.speaker);
                if (isPredSelf) {
                    falsePositiveSeconds += overlap;
                } else {
                    otherPredLabels.add(word.speaker);
                    if (!otherMatrix.has(seg.speaker)) otherMatrix.set(seg.speaker, new Map());
                    const row = otherMatrix.get(seg.speaker);
                    row.set(word.speaker, (row.get(word.speaker) ?? 0) + overlap);
                }
            }
            if (isPredSelf) predSelfSeconds += overlap;
        }
    }

    const selfRecall = trueSelfSeconds > 0 ? tpSelf / trueSelfSeconds : null;
    const selfPrecision = predSelfSeconds > 0 ? tpSelf / predSelfSeconds : null;
    const selfF1 = selfRecall !== null && selfPrecision !== null && (selfRecall + selfPrecision) > 0
        ? (2 * selfRecall * selfPrecision) / (selfRecall + selfPrecision)
        : (selfRecall === 0 || selfPrecision === 0 ? 0 : null);
    const otherMatched = bestOneToOneMatch([...otherTruthSpeakers], [...otherPredLabels], otherMatrix);
    const otherSeparationAccuracy = otherTotalSeconds > 0 ? otherMatched / otherTotalSeconds : null;

    return {
        evaluated: true,
        selfRecall,
        selfPrecision,
        selfF1,
        falseNegativeSeconds,
        falsePositiveSeconds,
        otherSeparationAccuracy,
        speakerSwitches,
        detectedSpeakers,
    };
}

function loadPcmFile(filePath) {
    const raw = readFileSync(filePath);
    return extname(filePath).toLowerCase() === '.pcm' ? raw : parseWav(raw);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runSpeechmaticsPcm(apiKey, pcm, options, pace) {
    const words = [];
    const warnings = [];
    let finishedResolve;
    let finishedReject;
    const done = new Promise((resolve, reject) => {
        finishedResolve = resolve;
        finishedReject = reject;
    });

    const stream = openSpeechmatics(apiKey, {
        partial() {},
        final(segments) {
            words.push(...segments);
        },
        warning(message) {
            warnings.push(message);
        },
        complete(voiceProfile) {
            finishedResolve({ words, voiceProfile, warnings });
        },
        error(message) {
            finishedReject(new Error(message));
        },
    }, WebSocket, options);

    for (let offset = 0; offset < pcm.length; offset += CHUNK_BYTES) {
        const chunk = pcm.subarray(offset, Math.min(offset + CHUNK_BYTES, pcm.length));
        stream.send(chunk);
        if (pace > 0) await sleep((chunk.length / BYTES_PER_SECOND) * 1000 * pace);
    }
    stream.finish();
    return done;
}

function parseCliArgs(argv) {
    const args = [...argv];
    if (args.includes('--help') || args.includes('-h')) return { help: true };
    const takeAll = name => {
        const values = [];
        for (let i = 0; i < args.length;) {
            if (args[i] === `--${name}`) {
                values.push(args[i + 1]);
                args.splice(i, 2);
            } else {
                i++;
            }
        }
        return values;
    };
    const takeOne = (name, fallback = '') => takeAll(name).at(-1) ?? fallback;
    const takeFlag = name => {
        const index = args.indexOf(`--${name}`);
        if (index < 0) return false;
        args.splice(index, 1);
        return true;
    };
    return {
        help: false,
        enrolls: takeAll('enroll'),
        profileIn: takeOne('profile-in'),
        profileOut: takeOne('profile-out'),
        audio: takeOne('audio'),
        truth: takeOne('truth'),
        sensitivities: takeOne('sensitivity', '0.5,0.6,0.7,0.8').split(',').map(Number),
        maxDelays: takeOne('max-delay', '2').split(',').map(Number),
        preferCurrents: takeOne('prefer-current', 'true').split(',').map(v => v.trim() === 'true'),
        enrollSensitivity: Number(takeOne('enroll-sensitivity', '0.3')),
        enrollMaxDelay: Number(takeOne('enroll-max-delay', '4')),
        pace: Number(takeOne('pace', '0.2')),
        showTranscript: takeFlag('show-transcript'),
        jsonOut: takeOne('json'),
    };
}

function printHelp() {
    console.log(`使い方:
  node backend/tools/benchmark-diarization.mjs [オプション]

オプション:
  --enroll <wav/pcm>          自分の声の登録用音声（複数回指定可）
  --profile-in <json>         保存済み speaker_identifiers JSON を読み込む
  --profile-out <json>        取得した speaker_identifiers JSON を保存する
  --audio <wav/pcm>           評価対象の会話音声（16kHz / 16bit / mono）
  --truth <txt/json>          正解話者区間（例: "0.0-4.5 Self"）
  --sensitivity <list>        試行する speaker_sensitivity（既定: 0.5,0.6,0.7,0.8）
  --max-delay <list>          試行する max_delay（既定: 2）
  --prefer-current <list>     試行する prefer_current_speaker（既定: true）
  --enroll-sensitivity <num>  登録時の speaker_sensitivity（既定: 0.3）
  --enroll-max-delay <num>    登録時の max_delay（既定: 4）
  --pace <num>                音声送信速度倍率（既定: 0.2 = 5倍速）
  --show-transcript           各条件の文字起こし結果を表示する
  --json <out.jsonl>          結果を JSONL ファイルへ追記する`);
}

function pct(value) {
    return value === null || value === undefined ? '-' : `${(value * 100).toFixed(1)}%`;
}

function sec(value) {
    return value === null || value === undefined ? '-' : `${value.toFixed(1)}s`;
}

async function main() {
    try {
        process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url)));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }

    const apiKey = process.env.SPEECHMATICS_API_KEY?.trim();
    if (!apiKey) throw new Error('SPEECHMATICS_API_KEY が未設定です。');

    let identifiers = [];
    if (opts.profileIn) {
        const parsed = JSON.parse(readFileSync(opts.profileIn, 'utf8'));
        identifiers = Array.isArray(parsed) ? parsed : (parsed.voiceProfile ?? []);
        console.log(`プロフィール読込: ${opts.profileIn} (${identifiers.length}件)`);
    }

    for (const enrollPath of opts.enrolls) {
        const pcm = loadPcmFile(enrollPath);
        console.log(`声登録中: ${enrollPath} (${(pcm.length / BYTES_PER_SECOND).toFixed(1)}秒)...`);
        const { voiceProfile } = await runSpeechmaticsPcm(apiKey, pcm, {
            enroll: true,
            speakerSensitivity: opts.enrollSensitivity,
            maxDelay: opts.enrollMaxDelay,
        }, opts.pace);
        identifiers = [...new Set([...identifiers, ...(voiceProfile ?? [])])];
        console.log(`  取得した識別子: ${voiceProfile?.length ?? 0}件 (累計 ${identifiers.length}件)`);
    }

    if (opts.profileOut && identifiers.length) {
        writeFileSync(opts.profileOut, JSON.stringify({ voiceProfile: identifiers }, null, 2));
        console.log(`プロフィール保存: ${opts.profileOut}`);
    }

    if (!opts.audio) {
        if (!opts.enrolls.length && !opts.profileIn) printHelp();
        return;
    }

    const audioPcm = loadPcmFile(opts.audio);
    const truth = opts.truth ? parseTruth(readFileSync(opts.truth, 'utf8')) : [];
    console.log(`\n評価音声: ${opts.audio} (${(audioPcm.length / BYTES_PER_SECOND).toFixed(1)}秒), 正解区間: ${truth.length}件, 登録ID数: ${identifiers.length}件`);

    const rows = [];
    for (const sensitivity of opts.sensitivities) {
        for (const maxDelay of opts.maxDelays) {
            for (const preferCurrent of opts.preferCurrents) {
                console.log(`\n--- sensitivity=${sensitivity}, max_delay=${maxDelay}, prefer_current=${preferCurrent} ---`);
                const { words, warnings } = await runSpeechmaticsPcm(apiKey, audioPcm, {
                    identifiers: identifiers.length ? identifiers : undefined,
                    speakerSensitivity: sensitivity,
                    maxDelay,
                    preferCurrentSpeaker: preferCurrent,
                }, opts.pace);
                const metrics = evaluateDiarization(words, truth);
                const row = { sensitivity, maxDelay, preferCurrent, warnings: warnings.length, ...metrics };
                rows.push(row);

                const speakerSummary = Object.entries(metrics.detectedSpeakers)
                    .map(([label, seconds]) => `${label}:${seconds.toFixed(1)}s`)
                    .join(', ');
                console.log(`話者内訳: ${speakerSummary || 'なし'} | 切替回数: ${metrics.speakerSwitches} | 警告: ${warnings.length}`);
                if (metrics.evaluated) {
                    console.log(
                        `Self Recall=${pct(metrics.selfRecall)} Precision=${pct(metrics.selfPrecision)} F1=${pct(metrics.selfF1)} | ` +
                        `FN=${sec(metrics.falseNegativeSeconds)} FP=${sec(metrics.falsePositiveSeconds)} | 他者分離=${pct(metrics.otherSeparationAccuracy)}`,
                    );
                }
                if (opts.showTranscript) {
                    for (const word of words) {
                        console.log(`  [${word.start.toFixed(2)}-${word.end.toFixed(2)}] ${word.speaker}: ${word.text}`);
                    }
                }
                if (opts.jsonOut) {
                    appendFileSync(opts.jsonOut, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
                }
            }
        }
    }

    if (rows.length > 1) {
        console.log('\n=== 比較サマリー ===');
        for (const row of rows) {
            const evalText = row.evaluated
                ? `Recall=${pct(row.selfRecall)} Prec=${pct(row.selfPrecision)} F1=${pct(row.selfF1)} Other=${pct(row.otherSeparationAccuracy)}`
                : Object.entries(row.detectedSpeakers).map(([k, v]) => `${k}:${v.toFixed(1)}s`).join(' ');
            console.log(`sens=${row.sensitivity} delay=${row.maxDelay} prefer=${row.preferCurrent} | ${evalText} | switches=${row.speakerSwitches}`);
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(error?.message ?? error);
        process.exitCode = 1;
    });
}
