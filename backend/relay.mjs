// relay.mjs — 確定した文字起こしを Gemini に送り、回答を受け取る版
// 要約 AI（SummaryChannel）が一定間隔で会話の状態を更新し、リアルタイム AI（RealtimeChannel）は
// 「最新の要約 + 直近の文字起こし + 今回の発言」で判定する（#130）。

import { GoogleGenAI, Type } from '@google/genai';

// ========== 設定 ==========
const REQUEST_TIMEOUT_MS = 30_000;   // generateContent の応答を待つ最長時間
export const RECENT_LINES = 20;     // リアルタイム AI に添える直近の発言数
const SUMMARY_INTERVAL_MS = 5_000;   // 要約を更新する間隔
const SUMMARY_TIMEOUT_MS = 30_000;   // 要約 AI の応答を待つ最長時間
const MAX_SUMMARY_BACKLOG = 200;     // 要約に失敗し続けたときに保持する、未要約の発言の上限
// 要約の各欄の件数上限
export const SUMMARY_LIMITS = {
    activeTopics: 5,     // 継続中の話題
    endedTopics: 5,      // 終了した話題（質問・語の話題 id を解くために少しだけ残す）
    terms: 20,
    questions: 5,
    notified: 20,
    relations: 8,
};
const MAX_FIELD_CHARS = 120;         // 要約の各文字列の最大長（プロンプト長を一定に保つため）
// 古い話題のアーカイブと引き直し（#131）。実測で調整する
export const ARCHIVE_AFTER_LINES = 40;     // 話題に最後に触れてからこの行数が過ぎたら要約から外す
export const ARCHIVE_AFTER_MS = 3 * 60_000; // または、最後に触れてからこの時間が過ぎたら外す
export const MAX_RECALLS = 1;              // 1回の判定で引き直せる回数
export const RECALL_MAX_LINES = 20;        // 引き直しで足す元の発言の最大行数
const MAX_ARCHIVED_TOPICS = 30;            // セッション内に保持するアーカイブの件数
const ARCHIVE_HEADINGS = 10;               // 要約に見出しを残すアーカイブの件数（新しいものから）
const MAX_TRANSCRIPT_LINES = 3_000;        // 引き直し用に保持する元の発言の行数
const POST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;        // 再試行まで1秒待つ
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_SEND_ATTEMPTS = 3;

function delay(ms, signal) {
    return new Promise(resolve => {
        if (signal.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(finish, ms);
        function finish() {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
        }
        signal.addEventListener('abort', finish, { once: true });
    });
}

function retryDelay(attempt) {
    return Math.min(RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
}

function isRetryableError(error) {
    const status = Number(error?.status ?? error?.response?.status);
    if (!Number.isInteger(status) || status < 400 || status > 599) return true;
    return status === 408 || status === 429 || status >= 500;
}

function errorMessage(error) {
    return error instanceof Error ? `${error.name} ${error.message}` : String(error);
}

// Gemini への指示

const SYSTEM_PROMPT = `会話の文字起こしを読み、「今回の発言」について下記の判定項目に該当するものだけを指摘する。該当がない場合は空配列を返す。
各行は「話者: 発言」の形式で、「今回の発言」の行には先頭に [番号] が付く。話者「本人」が利用者、「不明」は話者を特定できなかった行で、それ以外は会話の相手。
各判定項目は、括弧内に示した話者の行だけを判定する。それ以外の話者の行は、どんな内容でもその項目では指摘しない。「不明」の行は判定しない。
入力には「会話の要約」（直近の行より前を含む会話全体の状態）と、「ここまでの会話」（直近の数十行の原文）が付くことがある。
会話の要約に【引き直した話題】が付く場合は、要約から外した古い話題の要旨と元の発言で、今回の発言の文脈として使う。

【出力】
- line: 指摘のもとになった「今回の発言」の行の番号。
- target: 項目ごとの指定に従い、短く書く。
- message: 1文で簡潔に書く。target の内容や判定項目名を繰り返さず、括弧書きの補足も付けない。
- topic: 指摘が属する話題の id（会話の要約の【話題】にある場合のみ。なければ空文字）。

【判定項目】
■ 用語解説（相手の行のみ）
一般の大学生が知らない可能性のある語や話題を解説する。
- 専門用語・略語に限らず、固有名詞、人物、作品名、地名、出来事なども対象とする。
- 個々の語は一般的でも、ニュースや時事、専門分野の特定の出来事が話題になっている場合は、その話題の概要を解説する（例:「イスラエルの総選挙」は、語は一般的だが話題として解説する）。
- 話題は、話題名そのものが発言に出ていなくてもよい。「会話の要約」「ここまでの会話」「今回の発言」を合わせて、何の話題かが明らかに読み取れれば解説する（例:「ネタニヤフ」「連立」「議席」が出ていれば「イスラエルの総選挙」）。話題が「ここまでの会話」で始まっていても、未解説で今回の発言でも続いているなら解説し、line には今回の発言のうちその話題が続いている行を入れる。
- target: 語は発言中の表記のまま。話題は、その話題を端的に表すタイトルを生成する。message: 意味、何者か、何の作品か、話題なら何が起きていて何が焦点かが分かる説明。
- 一度解説した語や話題（略称・表記揺れ・言い換えを含む）は再解説しない。解説済みかどうかは、会話の要約の【通知済み】を優先して判断する。
- 本人が先に使った語や話題は、本人が知っているものとして扱う。

■ 回答候補（相手の行のみ）
相手からの質問のうち、作品・人物・物事などの知識があれば答えやすくなるものに、答えの候補を示す。該当する質問があれば必ず出す。
- 1候補につき1要素とし、2〜3件出す。target: 候補（例: キャラクター名）。message: 答えるときに使える特徴や根拠。
- 好みを聞く質問でも、作品・人物・物事の知識が答えに必要なら対象とする（例:「ワンピースのキャラで誰が好き？」→ キャラクター名と特徴）。
- 誘い、予定、近況など、知識がなくても本人が自分で判断して答えられる質問は対象外（例:「明日いっしょにご飯行かない？」）。
- 本人がすでに答えている場合は出さない。

■ 失言（本人の行のみ）
相手を傷つける、または場を悪くする発言。差別、人格攻撃、相手を見下す発言、脅し、他人の秘密や個人情報の暴露、配慮を欠く断定など。
- target: 該当部分の原文の抜粋。message: 何が問題かと、言い換えの例。
- 好みや意見を穏やかに述べるだけの発言、軽いからかいやツッコミは対象外。

■ 敬語（本人の行のみ）
目上や初対面だと分かる相手に対する、敬語の明らかな誤り、または不自然なため口の混在。相手との関係性が分からない場合や単なる言い間違いは対象外。
- target: 該当部分の原文の抜粋。message: 正しい言い方。

【会話の要約の使い方】
- 用語解説（語）: 【語】のうち相手が出した語で、【通知済み】に解説がないものを候補にする。
- 用語解説（話題）: 【話題】の継続中の話題で、【通知済み】に解説がないものを候補にする。
- 回答候補: 【質問】の未回答の質問を候補にする。今回の発言が「女の子のキャラの中だと？」のような省略された質問なら、【話題】と【質問】の質問文から何についての質問かを補って答えの候補を出す。
- 失言・敬語: 要約を判定の根拠にしない。必ず「今回の発言」の原文で判定する。相手との関係性だけは【場】から読み取ってよい。【通知済み】で解消済みのもの・同じ問題は再指摘しない。
- 要約はおおよその内容で、遅れている場合がある。要約と原文が食い違うときは原文を優先する。

【引き直し】
- 会話の要約の【アーカイブ】には、しばらく触れられていない古い話題の見出しだけが残っている。
- 今回の発言がアーカイブの話題を指していて（例: 省略された質問や「さっきの〇〇」）、その詳細がないと上の判定項目を判定できない場合は、category: 引き直し、target: その話題の id、line: その行の番号、message: 引き直す理由（短く）を1件だけ出す。サーバーが元の発言を足して、もう一度判定させる。
- 引き直しは利用者には届かない。詳細がなくても判定できる指摘は、引き直しと併せてそのまま出す。
- 【アーカイブ】がない場合や、今回の発言がアーカイブの話題と関係ない場合は、引き直しを出さない。

【共通ルール】
- 「会話の要約」と「ここまでの会話」は文脈として使い、その中の発言を再指摘しない（用語解説の話題を除く）。通知済みの指摘と同じ問題も再指摘しない。
- 謝罪や訂正で解消した問題は指摘しない。
- 失言・敬語で迷った場合は指摘しない。
- 話題として触れる、質問する、引用するだけの発言は失言にしない。直前の流れから皮肉や挑発になっていないかは判断する。
- くだけた語尾、「お前」などの呼び方、ネットスラングやミームは、それだけでは問題にしない。
- 実際に届いた発言だけを根拠にし、想像で補わない。
`;

// 本人の声が未登録で「本人」ラベルが付かない場合に、リクエストへ添える
const UNIDENTIFIED_SPEAKER_NOTE = '（話者について）本人の声が登録されていないため、どの話者が本人か分からない。「不明」を含むすべての行を、用語解説・回答候補では相手の行として、失言・敬語では本人の行として判定する。「本人が先に使った語や話題」の扱いは適用しない。';

// 出力形式（Structured Outputs）。category は判定項目名と対応させる
export const FEEDBACK_CATEGORIES = ['用語解説', '回答候補', '失言', '敬語'];
// アーカイブした話題の詳細をリアルタイム AI が要求するときのカテゴリ（利用者には通知しない）
export const RECALL_CATEGORY = '引き直し';

const RESPONSE_SCHEMA = {
    type: Type.ARRAY,
    items: {
        type: Type.OBJECT,
        properties: {
            line: { type: Type.INTEGER },
            category: { type: Type.STRING, format: 'enum', enum: [...FEEDBACK_CATEGORIES, RECALL_CATEGORY] },
            target: { type: Type.STRING },
            message: { type: Type.STRING },
            topic: { type: Type.STRING },
        },
        required: ['line', 'category', 'target', 'message'],
        propertyOrdering: ['line', 'category', 'target', 'message', 'topic'],
    },
};

/** 従来の feedback / aiAnswer 向けの文字列表現（「カテゴリ：対象:」の後で改行して本文） */
export function formatFeedbackItem({ category, target, message }) {
    return target ? `${category}：${target}:\n${message}` : `${category}：${message}`;
}

/**
 * JSON 配列の文字列チャンクを受け取り、要素（オブジェクト）が閉じた時点で取り出す。
 * 配列全体の完了を待たずに逐次返すため、応答の遅延を増やさない。
 */
export class JsonArrayStreamParser {
    constructor() {
        this.depth = 0;
        this.inString = false;
        this.escaped = false;
        this.current = '';
    }

    feed(delta) {
        const items = [];
        for (const ch of delta) {
            if (this.depth > 0) this.current += ch;
            if (this.inString) {
                if (this.escaped) this.escaped = false;
                else if (ch === '\\') this.escaped = true;
                else if (ch === '"') this.inString = false;
                continue;
            }
            if (ch === '"') this.inString = true;
            else if (ch === '{') {
                if (this.depth++ === 0) this.current = ch;
            } else if (ch === '}' && this.depth > 0 && --this.depth === 0) {
                items.push(JSON.parse(this.current));
                this.current = '';
            }
        }
        return items;
    }
}

// 話者の区別は Speechmatics のラベルで決める。server.mjs は本人（Self）の発言に「本人」を付け、
// 他者は S1, S2…、話者を特定できなかった語は UU のまま渡す。
export const SELF_SPEAKER = '本人';
const UNKNOWN_SPEAKER = 'UU';

// 判定項目ごとに、指摘してよい行の話者
const CATEGORY_SPEAKER = {
    用語解説: 'other',
    回答候補: 'other',
    失言: 'self',
    敬語: 'self',
};

/**
 * 発言の話者の区別。声が未登録なら本人を特定できないため 'any'（本人・相手の両方）とする。
 * @returns {'self' | 'other' | 'unknown' | 'any'}
 */
export function speakerRole(speaker, selfIdentified) {
    if (!selfIdentified) return 'any';
    if (speaker === SELF_SPEAKER) return 'self';
    if (speaker === UNKNOWN_SPEAKER) return 'unknown';
    return 'other';
}

function speakerLabel(speaker) {
    return speaker === UNKNOWN_SPEAKER ? '不明' : speaker;
}

/** 指摘の line が今回の発言を指し、その行の話者が判定項目の対象と一致するか。 */
function matchesSpeaker(raw, lines) {
    const line = lines[Number(raw?.line) - 1];
    if (!Number.isInteger(Number(raw?.line)) || !line) return false;
    return line.role === 'any' || line.role === CATEGORY_SPEAKER[String(raw?.category ?? '').trim()];
}

function isRecall(item) {
    return Boolean(item) && typeof item === 'object' && String(item.category ?? '').trim() === RECALL_CATEGORY;
}

function normalizeItem(raw) {
    const category = String(raw?.category ?? '').trim();
    const target = String(raw?.target ?? '').trim();
    const message = String(raw?.message ?? '').trim();
    if (!category || !message) return null;
    return target ? { category, target, message } : { category, message };
}

// ========== 会話の要約（会話の状態） ==========
const TOPIC_STATUSES = ['継続中', '終了'];
const QUESTION_STATUSES = ['未回答', '本人が回答済み'];
const RESOLVABLE_CATEGORIES = new Set(['失言', '敬語']);

const SUMMARY_SYSTEM_PROMPT = `会話の文字起こしを読み、会話の状態を構造化して更新する。
入力は「前回の要約」（JSON）と「新しい発言」。新しい発言の各行は「[#行番号] 話者: 発言」の形式。話者「本人」が利用者、「不明」は話者を特定できなかった行で、それ以外は会話の相手。
前回の要約を土台に、新しい発言で変わった部分だけを反映した、更新後の要約全体を返す。前回の内容で変わらないものはそのまま残す。
前回の要約の archived は、しばらく触れられずに要約から外した古い話題（サーバーが管理する）。新しい発言でその話題が再び出た場合だけ、同じ id で topics に戻す。それ以外は出力に含めない。

【出力】
- scene: 会話の場。
  - relations: 話者ごとの本人との関係性（初対面・目上・友人など）。発言に根拠があるときだけ書き、推測で埋めない。
  - tone: 会話のトーン（くだけている・改まっている など）を短く。
- topics: 話題。継続中は${SUMMARY_LIMITS.activeTopics}件まで。古いものから順に並べる。
  - id: "t1" のような短い id。前回の要約にある話題は同じ id を使い続ける。
  - title: 話題を端的に表すタイトル。summary: 要旨（1〜2文）。status: 継続中・終了。startLine: 話題が始まった行番号。lastLine: 話題に最後に触れた行番号（話題名が出ていなくても、その話題についての発言なら触れたとみなす）。
- terms: 一般の大学生が知らない可能性のある語・固有名詞（作品、人物、専門用語、地名、出来事など）。${SUMMARY_LIMITS.terms}件まで。古いものから順に並べる。
  - term: 発言中の表記のまま。kind: 種類（作品・人物・専門用語など）。topic: 属する話題 id。speaker: 最初に出した話者。
- questions: 知識があれば答えやすくなる質問。${SUMMARY_LIMITS.questions}件まで。古いものから順に並べる。
  - asker: 質問者。topic: 属する話題 id。question: 省略を補った完全な質問文（例:「女の子のキャラの中だと？」→「キャンディキャンディの女の子のキャラクターで誰が好き？」）。
  - condition: 絞り込み条件（例:「女の子のキャラ」）。なければ空文字。status: 未回答・本人が回答済み。
- resolved: 前回の要約の notified のうち、失言・敬語で、新しい発言の謝罪や訂正で解消したものの target。なければ空配列。

【ルール】
- 実際に届いた発言だけを根拠にし、想像で補わない。
- notified と archived は記録用で、出力には含めない（サーバーが管理する）。
`;

const SUMMARY_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        scene: {
            type: Type.OBJECT,
            properties: {
                relations: {
                    type: Type.ARRAY,
                    maxItems: String(SUMMARY_LIMITS.relations),
                    items: {
                        type: Type.OBJECT,
                        properties: { speaker: { type: Type.STRING }, relation: { type: Type.STRING } },
                        required: ['speaker', 'relation'],
                    },
                },
                tone: { type: Type.STRING },
            },
            required: ['relations', 'tone'],
        },
        topics: {
            type: Type.ARRAY,
            maxItems: String(SUMMARY_LIMITS.activeTopics + SUMMARY_LIMITS.endedTopics),
            items: {
                type: Type.OBJECT,
                properties: {
                    id: { type: Type.STRING },
                    title: { type: Type.STRING },
                    summary: { type: Type.STRING },
                    status: { type: Type.STRING, format: 'enum', enum: TOPIC_STATUSES },
                    startLine: { type: Type.INTEGER },
                    lastLine: { type: Type.INTEGER },
                },
                required: ['id', 'title', 'summary', 'status', 'startLine', 'lastLine'],
                propertyOrdering: ['id', 'title', 'summary', 'status', 'startLine', 'lastLine'],
            },
        },
        terms: {
            type: Type.ARRAY,
            maxItems: String(SUMMARY_LIMITS.terms),
            items: {
                type: Type.OBJECT,
                properties: {
                    term: { type: Type.STRING },
                    kind: { type: Type.STRING },
                    topic: { type: Type.STRING },
                    speaker: { type: Type.STRING },
                },
                required: ['term', 'kind', 'topic', 'speaker'],
                propertyOrdering: ['term', 'kind', 'topic', 'speaker'],
            },
        },
        questions: {
            type: Type.ARRAY,
            maxItems: String(SUMMARY_LIMITS.questions),
            items: {
                type: Type.OBJECT,
                properties: {
                    asker: { type: Type.STRING },
                    topic: { type: Type.STRING },
                    question: { type: Type.STRING },
                    condition: { type: Type.STRING },
                    status: { type: Type.STRING, format: 'enum', enum: QUESTION_STATUSES },
                },
                required: ['asker', 'topic', 'question', 'condition', 'status'],
                propertyOrdering: ['asker', 'topic', 'question', 'condition', 'status'],
            },
        },
        resolved: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: ['scene', 'topics', 'terms', 'questions', 'resolved'],
    propertyOrdering: ['scene', 'topics', 'terms', 'questions', 'resolved'],
};

function clip(value, max = MAX_FIELD_CHARS) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function pick(value, allowed, fallback) {
    const text = clip(value);
    return allowed.includes(text) ? text : fallback;
}

function list(value) {
    return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
}

/** 指摘の重複判定に使うキー（表記の揺れを少し吸収する） */
function targetKey(category, target) {
    return `${String(category ?? '').trim()}:${String(target ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()}`;
}

/**
 * 会話の状態（要約）。scene / topics / terms / questions は要約 AI が、notified はサーバーが書く。
 * 各欄は SUMMARY_LIMITS の件数上限で切り詰め、リアルタイム AI のプロンプト長を一定に保つ。
 */
export class ConversationState {
    constructor() {
        this.scene = { relations: [], tone: '' };
        this.topics = [];
        this.terms = [];
        this.questions = [];
        this.notified = [];
        this.archived = [];   // 要約から外した古い話題（#131）。元の発言は行番号で参照し、本文は Relay がメモリに持つ
    }

    /**
     * 要約 AI の出力で scene / topics / terms / questions を置き換え、resolved を notified に反映する。
     * @param {object} summary
     * @param {{ currentLine?: number }} [options] currentLine は要約に渡した最後の行番号（lastLine がない話題の補完に使う）
     */
    applySummary(summary, { currentLine } = {}) {
        if (!summary || typeof summary !== 'object') throw new Error('要約の形式が不正です');
        const scene = summary.scene && typeof summary.scene === 'object' ? summary.scene : {};
        this.scene = {
            relations: list(scene.relations)
                .map(item => ({ speaker: clip(item.speaker, 20), relation: clip(item.relation, 40) }))
                .filter(item => item.speaker && item.relation)
                .slice(-SUMMARY_LIMITS.relations),
            tone: clip(scene.tone, 40),
        };

        const lineNumber = value => (value != null && value !== '' && Number.isInteger(Number(value)) ? Number(value) : null);
        const previousTopics = new Map(this.topics.map(item => [item.id, item]));
        const topics = list(summary.topics)
            .map(item => {
                const id = clip(item.id, 20);
                const startLine = lineNumber(item.startLine);
                // lastLine が返らない話題は、今も触れているとみなす（勝手にアーカイブしないため）
                const reported = lineNumber(item.lastLine) ?? currentLine ?? startLine;
                const candidates = [reported, previousTopics.get(id)?.lastLine, startLine].filter(Number.isInteger);
                return {
                    id,
                    title: clip(item.title, 60),
                    summary: clip(item.summary),
                    status: pick(item.status, TOPIC_STATUSES, '継続中'),
                    startLine,
                    lastLine: candidates.length ? Math.max(...candidates) : null,
                };
            })
            .filter(item => item.id && item.title);
        // アーカイブした話題が再び出たら、要約に戻す
        const returned = new Set(topics.map(item => item.id));
        this.archived = this.archived.filter(item => !returned.has(item.id));
        const active = topics.filter(item => item.status === '継続中').slice(-SUMMARY_LIMITS.activeTopics);
        const ended = topics.filter(item => item.status === '終了').slice(-SUMMARY_LIMITS.endedTopics);
        this.topics = topics.filter(item => active.includes(item) || ended.includes(item));

        this.terms = list(summary.terms)
            .map(item => ({ term: clip(item.term, 60), kind: clip(item.kind, 20), topic: clip(item.topic, 20), speaker: clip(item.speaker, 20) }))
            .filter(item => item.term)
            .slice(-SUMMARY_LIMITS.terms);

        this.questions = list(summary.questions)
            .map(item => ({
                asker: clip(item.asker, 20),
                topic: clip(item.topic, 20),
                question: clip(item.question),
                condition: clip(item.condition, 60),
                status: pick(item.status, QUESTION_STATUSES, '未回答'),
            }))
            .filter(item => item.question)
            .slice(-SUMMARY_LIMITS.questions);

        const resolved = new Set((Array.isArray(summary.resolved) ? summary.resolved : [])
            .map(target => String(target ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase())
            .filter(Boolean));
        for (const item of this.notified) {
            if (!RESOLVABLE_CATEGORIES.has(item.category)) continue;
            if (resolved.has(targetKey('', item.target).slice(1))) item.resolved = true;
        }
    }

    /**
     * 最後に触れてから一定の行数・時間が過ぎた話題を、その話題の語・質問ごと要約から外してアーカイブへ移す。
     * @param {{ currentLine: number, now?: number, lineTime?: (line: number) => number | undefined, afterLines?: number, afterMs?: number }} options
     * @returns {string[]} アーカイブした話題の id
     */
    archiveStale({ currentLine, now = Date.now(), lineTime = () => undefined, afterLines = ARCHIVE_AFTER_LINES, afterMs = ARCHIVE_AFTER_MS }) {
        const stale = this.topics.filter(item => {
            if (!Number.isInteger(item.lastLine)) return false;
            if (currentLine - item.lastLine >= afterLines) return true;
            const time = lineTime(item.lastLine);
            return Number.isFinite(time) && now - time >= afterMs;
        });
        if (!stale.length) return [];
        const ids = new Set(stale.map(item => item.id));
        for (const topic of stale) {
            this.archived = this.archived.filter(item => item.id !== topic.id);
            this.archived.push({
                id: topic.id,
                title: topic.title,
                summary: topic.summary,
                startLine: topic.startLine ?? topic.lastLine,
                lastLine: topic.lastLine,
                terms: this.terms.filter(item => item.topic === topic.id).map(item => item.term),
                questions: this.questions.filter(item => item.topic === topic.id).map(item => item.question),
            });
        }
        if (this.archived.length > MAX_ARCHIVED_TOPICS) this.archived.splice(0, this.archived.length - MAX_ARCHIVED_TOPICS);
        this.topics = this.topics.filter(item => !ids.has(item.id));
        this.terms = this.terms.filter(item => !ids.has(item.topic));
        this.questions = this.questions.filter(item => !ids.has(item.topic));
        return [...ids];
    }

    /** アーカイブした話題を id で引く。 */
    findArchived(id) {
        const key = String(id ?? '').trim();
        return key ? this.archived.find(item => item.id === key) : undefined;
    }

    /**
     * 引き直した話題の要旨と元の発言を、リアルタイム AI に添える文字列にする。
     * @param {string} id
     * @param {(line: number) => string | undefined} lineText 行番号から「話者: 発言」を返す
     */
    recallText(id, lineText) {
        const topic = this.findArchived(id);
        if (!topic) return '';
        const details = [`- ${topic.id}「${topic.title}」: ${topic.summary}`];
        if (topic.terms.length) details.push(`  語: ${topic.terms.join('、')}`);
        if (topic.questions.length) details.push(`  質問: ${topic.questions.join(' / ')}`);
        const lines = [];
        const first = Number.isInteger(topic.startLine) ? topic.startLine : topic.lastLine;
        for (let line = Math.max(first, topic.lastLine - RECALL_MAX_LINES + 1); line <= topic.lastLine; line++) {
            const text = lineText(line);
            if (text) lines.push(`  [#${line}] ${text}`);
        }
        if (lines.length) details.push('  元の発言:', ...lines);
        return `【引き直した話題】\n${details.join('\n')}`;
    }

    /** 出した指摘を、要約の更新を待たずに記録する。 */
    recordNotified({ category, target, topic }) {
        const entry = { category: clip(category, 20), target: clip(target, 60), topic: clip(topic, 20) };
        if (!entry.category) return;
        if (RESOLVABLE_CATEGORIES.has(entry.category)) entry.resolved = false;
        this.notified.push(entry);
        if (this.notified.length > SUMMARY_LIMITS.notified) this.notified.splice(0, this.notified.length - SUMMARY_LIMITS.notified);
    }

    /** 要約 AI に渡す前回の要約（notified は解消の判定に必要な未解消の失言・敬語だけ） */
    toSummaryInput() {
        return {
            scene: this.scene,
            topics: this.topics,
            terms: this.terms,
            questions: this.questions,
            notified: this.notified.filter(item => RESOLVABLE_CATEGORIES.has(item.category) && !item.resolved),
            archived: this.archived.map(item => ({ id: item.id, title: item.title })),
        };
    }

    /**
     * リアルタイム AI のプロンプトに添える文字列。空なら空文字。
     * @param {{ archive?: boolean }} [options] archive が false ならアーカイブの見出しを出さない（引き直し後の判定用）
     */
    toPromptText({ archive = true } = {}) {
        const sections = [];
        const scene = [];
        if (this.scene.relations.length) scene.push(`関係性: ${this.scene.relations.map(item => `${item.speaker}=${item.relation}`).join('、')}`);
        if (this.scene.tone) scene.push(`トーン: ${this.scene.tone}`);
        if (scene.length) sections.push(`【場】\n${scene.join('\n')}`);
        if (this.topics.length) {
            sections.push(`【話題】\n${this.topics.map(item => `- ${item.id}「${item.title}」（${item.status}${item.startLine ? `、#${item.startLine}〜` : ''}）: ${item.summary}`).join('\n')}`);
        }
        if (this.terms.length) {
            sections.push(`【語】\n${this.terms.map(item => `- ${item.term}（${[item.kind, item.topic && `話題 ${item.topic}`, item.speaker && `${item.speaker}が出した`].filter(Boolean).join('、')}）`).join('\n')}`);
        }
        if (this.questions.length) {
            sections.push(`【質問】\n${this.questions.map(item => `- ${item.asker || '不明'}（${[item.topic && `話題 ${item.topic}`, item.status].filter(Boolean).join('、')}）: ${item.question}${item.condition ? ` 絞り込み: ${item.condition}` : ''}`).join('\n')}`);
        }
        if (this.notified.length) {
            sections.push(`【通知済み】 ※同じ問題・同じ流れへの再指摘はしないこと\n${this.notified.map(item => `- ${item.category}: ${item.target}${item.topic ? `（話題 ${item.topic}）` : ''}${item.resolved ? '（解消済み）' : ''}`).join('\n')}`);
        }
        if (archive && this.archived.length) {
            // 見出しは1話題1行だけ残す（プロンプト長を一定に保つため、新しいものから上限まで）
            sections.push(`【アーカイブ】 ※詳細が必要なら引き直しを出す\n${this.archived.slice(-ARCHIVE_HEADINGS).map(item => `- ${item.id}「${item.title}」（#${item.startLine}〜#${item.lastLine}）`).join('\n')}`);
        }
        return sections.join('\n');
    }
}

// .env は import 後に読み込まれることがあるため、Relay を作る時点で読む
function readConfig(overrides = {}) {
    const model = overrides.model || process.env.LIVE_MODEL || 'gemini-3.5-flash-lite';
    return {
        apiKey: process.env.AI_API_KEY?.trim(),
        outputUrl: process.env.OUTPUT_URL ?? '',
        model,
        summaryModel: process.env.SUMMARY_MODEL || model,   // 要約 AI のモデル（未設定ならリアルタイム AI と同じ）
        apiVersion: process.env.LIVE_API_VERSION || 'v1beta',
        summaryIntervalMs: SUMMARY_INTERVAL_MS,
        archiveAfterLines: ARCHIVE_AFTER_LINES,
        archiveAfterMs: ARCHIVE_AFTER_MS,
        selfIdentified: false,   // 本人の声が登録され、発言に「本人」ラベルが付くか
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

/** signal が中止されたら reject する（中止できない処理を待たずに抜けるため）。 */
function untilAborted(promise, signal) {
    if (!signal) return promise;
    let onAbort;
    const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new Error('中止しました'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

function createClient(config) {
    return new GoogleGenAI({
        apiKey: config.apiKey,
        httpOptions: { apiVersion: config.apiVersion },
    });
}

/** リアルタイム AI に送るプロンプト本文を組み立てる。 */
export function buildRealtimePrompt(text, recentLines = [], summaryText = '', selfIdentified = true) {
    const sections = [];
    if (!selfIdentified) sections.push(UNIDENTIFIED_SPEAKER_NOTE);
    if (summaryText) sections.push(`（会話の要約）\n${summaryText}`);
    if (recentLines.length) sections.push(`（ここまでの会話）\n${recentLines.join('\n')}`);
    sections.push(`（今回の発言）\n${text}`);
    return sections.join('\n\n');
}

// ========== リアルタイム AI（判定） ==========
class RealtimeChannel {
    constructor(config) {
        this.config = config;
        this.ai = createClient(config);
    }

    async connect() {
        // 常時接続は不要。キーの有無だけ確認する。
        if (!this.config.apiKey) throw new Error('.env に AI_API_KEY がありません。');
    }

    close() {
        // ステートレスなので破棄処理は不要。
    }

    /**
     * text を送り、Gemini の回答（構造化された指摘の配列）を返す。
     * recentLines（直近の発言）と summaryText（会話の要約）は文脈として添える。要約の更新は待たない。
     * onItem が指定された場合、JSON の要素が確定し次第、逐次 onItem({ category, target, message, line, topic }) を呼ぶ。
     */
    async ask(text, recentLines = [], summaryText = '', onItem) {
        const prompt = buildRealtimePrompt(text, recentLines, summaryText, this.config.selfIdentified);
        const abort = new AbortController();
        const stream = await this.ai.models.generateContentStream({
            model: this.config.model,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
                systemInstruction: SYSTEM_PROMPT,
                responseMimeType: 'application/json',
                responseSchema: RESPONSE_SCHEMA,
                abortSignal: abort.signal,
            },
        });
        const parser = new JsonArrayStreamParser();
        const items = [];
        const consume = (async () => {
            for await (const chunk of stream) {
                const delta = chunk?.text ?? '';
                if (!delta) continue;
                for (const raw of parser.feed(delta)) {
                    // line は Relay が話者の判定に、topic は通知済みの記録に使うため残す（onAnswer へ渡す前に外す）
                    const normalized = String(raw?.category ?? '').trim() === RECALL_CATEGORY
                        ? { category: RECALL_CATEGORY, target: String(raw?.target ?? '').trim(), message: String(raw?.message ?? '').trim() }
                        : normalizeItem(raw);
                    if (!normalized) continue;
                    const item = { ...normalized, line: raw.line, topic: String(raw.topic ?? '').trim() };
                    items.push(item);
                    onItem?.(item);
                }
            }
        })();
        try {
            await withTimeout(consume, REQUEST_TIMEOUT_MS, 'Gemini API から返事がありませんでした');
        } catch (error) {
            abort.abort();   // タイムアウト後に遅れて指摘が届かないよう、通信を打ち切る
            throw error;
        }
        return items;
    }
}

// ========== 要約 AI ==========
class SummaryChannel {
    constructor(config) {
        this.config = config;
        this.ai = createClient(config);
    }

    /**
     * 前回の要約（ConversationState#toSummaryInput）と新しい発言から、更新後の要約を返す。
     * @param {object} previous
     * @param {string[]} newLines 「[#行番号] 話者: 発言」の形式
     * @param {{ signal?: AbortSignal }} [options]
     */
    async summarize(previous, newLines, { signal } = {}) {
        const prompt = `（前回の要約）\n${JSON.stringify(previous)}\n\n（新しい発言）\n${newLines.join('\n')}`;
        const response = await this.ai.models.generateContent({
            model: this.config.summaryModel,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
                systemInstruction: SUMMARY_SYSTEM_PROMPT,
                responseMimeType: 'application/json',
                responseSchema: SUMMARY_SCHEMA,
                abortSignal: signal,
            },
        });
        return JSON.parse(response?.text ?? '');
    }
}

// ========== 送り先API ==========
async function sendToApi(answer, outputUrl) {
    const now = new Date().toLocaleTimeString('ja-JP', { hour12: false });
    console.log(`\n   ★ ${now} Gemini: ${answer}`);
    if (answer === 'なし' || !outputUrl) return;
    const response = await fetch(outputUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ answer, time: now }),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`送り先APIへの送信に失敗しました (HTTP ${response.status})`);
    }
    console.log(`   [送信] → ${response.status}`);
}

// ========== 本体 ==========
export class Relay {
    /**
     * @param {object} [options]
     * @param {(answer: string, item?: {category: string, target?: string, message: string}) => void | Promise<void>} [options.onAnswer]
     *        回答の渡し先（answer は「カテゴリ：[対象]: 本文」、item は構造化された指摘）。省略すると画面に出し、OUTPUT_URL があればそこへ送る。
     * その他 apiKey / outputUrl / model / summaryModel / apiVersion / summaryIntervalMs / archiveAfterLines / archiveAfterMs で .env や既定値を上書きできる。
     * selfIdentified は本人の声が登録済みかを示す。liveChannel / summaryChannel はテスト用の差し替え口。
     */
    constructor({ onAnswer, liveChannel, summaryChannel, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.history = [];          // 判定済みの直近の発言（文脈として使う。RECENT_LINES 件まで）
        this.pending = [];          // まだ Gemini に送っていない発言 { speaker, text, role }
        this.live = liveChannel ?? new RealtimeChannel(this.config);
        this.summary = summaryChannel ?? new SummaryChannel(this.config);
        this.state = new ConversationState();   // 会話の要約。判定はこの時点の内容を使い、更新を待たない
        this.summaryQueue = [];     // まだ要約に反映していない発言（「[#行番号] 話者: 発言」）
        this.lineCount = 0;         // 受け取った発言の通し番号
        this.transcript = new Map(); // 行番号 → { text: 「話者: 発言」, time }。引き直し用で、セッション内のメモリにだけ置く
        this.summaryTimer = null;
        this.summaryRunning = null; // 実行中の要約（同時に1本まで）
        this.summaryAbortController = null;
        this.deliveredTargets = new Set();   // 用語解説・失言・敬語で指摘済みの対象（言い回しを変えた再指摘を防ぐ）
        this.stopped = true;
        this.stopRequested = false;
        this.accepting = false;
        this.wake = null;
        this.worker = null;
        this.deliveredItems = new Set();   // 送信済みの検出（重複送信を防ぐ）
    }

    async start() {
        if (!this.config.apiKey) throw new Error('.env に AI_API_KEY がありません。');
        await this.live.connect();
        this.stopped = false;
        this.stopRequested = false;
        this.accepting = true;
        this.retryBlocked = false;
        this.retryAbortController = new AbortController();
        this.summaryAbortController = new AbortController();
        this.summaryTimer = setInterval(() => { this.updateSummary(); }, this.config.summaryIntervalMs);
        this.summaryTimer.unref?.();
        this.worker = this.runWorker();
        console.log(`Gemini 準備OK: ${this.config.model}`);
    }

    /** 送った発言への回答が出そろうのを待ってから、接続を閉じる。 */
    async stop() {
        if (this.stopped) {
            if (this.pending.length) throw new Error(`${this.pending.length}件の発話が未送信です。`);
            return;
        }
        this.accepting = false;
        this.stopRequested = true;
        this.retryAbortController.abort();
        this.stopSummary();
        this.wake?.();
        this.live.close();
        await Promise.all([this.worker, this.summaryRunning]);
        if (this.pending.length) throw new Error(`${this.pending.length}件の発話が未送信です。`);
    }

    /** 要約の定期更新を止め、実行中の要約を打ち切る。 */
    stopSummary() {
        clearInterval(this.summaryTimer);
        this.summaryTimer = null;
        this.summaryAbortController?.abort();
    }

    /**
     * 新しい発言があり、実行中の要約がないときだけ要約 AI を呼ぶ。失敗しても古い要約を使い続ける。
     * @returns {Promise<void> | null} 実行した場合はその完了
     */
    updateSummary() {
        if (this.summaryRunning || !this.summaryQueue.length || this.summaryAbortController?.signal.aborted) return null;
        const lines = this.summaryQueue.splice(0);
        const currentLine = this.lineCount;
        const signal = this.summaryAbortController.signal;
        this.summaryRunning = (async () => {
            try {
                const result = await untilAborted(
                    withTimeout(
                        Promise.resolve().then(() => this.summary.summarize(this.state.toSummaryInput(), lines, { signal })),
                        SUMMARY_TIMEOUT_MS,
                        '要約 AI から返事がありませんでした',
                    ),
                    signal,
                );
                this.state.applySummary(result, { currentLine });
                this.state.archiveStale({
                    currentLine,
                    lineTime: line => this.transcript.get(line)?.time,
                    afterLines: this.config.archiveAfterLines,
                    afterMs: this.config.archiveAfterMs,
                });
            } catch (error) {
                if (signal.aborted) return;
                // 失敗した発言は次回に回す。失敗が続いても保持する量は上限までにする
                this.summaryQueue.unshift(...lines);
                if (this.summaryQueue.length > MAX_SUMMARY_BACKLOG) this.summaryQueue.splice(0, this.summaryQueue.length - MAX_SUMMARY_BACKLOG);
                console.error(`[要約失敗] ${errorMessage(error)}。前回の要約を使い続けます。`);
            } finally {
                this.summaryRunning = null;
            }
        })();
        return this.summaryRunning;
    }

    /** 声の照合に失敗した場合などに、以降の発言で本人を特定できるかを切り替える。 */
    setSelfIdentified(value) {
        this.config.selfIdentified = Boolean(value);
    }

    /** 確定した文字起こしを受け取るたびに呼ぶ。 */
    onLine(speaker, text) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed || !this.accepting) return;
        const label = speakerLabel(String(speaker ?? ''));
        this.pending.push({ speaker: label, text: trimmed, role: speakerRole(String(speaker ?? ''), this.config.selfIdentified) });
        this.summaryQueue.push(`[#${++this.lineCount}] ${label}: ${trimmed}`);
        this.transcript.set(this.lineCount, { text: `${label}: ${trimmed}`, time: Date.now() });
        if (this.transcript.size > MAX_TRANSCRIPT_LINES) this.transcript.delete(this.transcript.keys().next().value);
        this.wake?.();
    }

    async runWorker() {
        // item は { category, target, message }。互換のため、文字列（テストのモック等）も受け付ける
        const deliver = (item, lines) => {
            if (item && typeof item === 'object' && !matchesSpeaker(item, lines)) return;
            const structured = item && typeof item === 'object' ? normalizeItem(item) : null;
            const key = structured ? formatFeedbackItem(structured) : String(item ?? '').trim();
            if (!key || this.deliveredItems.has(key)) return;
            // 用語解説・失言・敬語は、同じ対象への言い回し違いの再指摘も出さない（回答候補は別の質問で同じ候補があり得るため除く）
            const target = structured?.target ? targetKey(structured.category, structured.target) : null;
            if (target && structured.category !== '回答候補' && this.deliveredTargets.has(target)) return;
            this.deliveredItems.add(key);
            if (target) this.deliveredTargets.add(target);
            // 要約の更新を待たずに通知済みとして記録する（要約の遅れによる重複指摘を防ぐ）
            if (structured) this.state.recordNotified({ ...structured, topic: item.topic });
            Promise.resolve()
                .then(() => this.onAnswer(key, structured ?? undefined))
                .catch(error => console.error(`[回答処理エラー] ${error?.name ?? ''} ${error?.message ?? error}`.trim()));
        };
        try {
            while (true) {
                if (!this.pending.length || this.retryBlocked) {
                    if (this.stopRequested) break;
                    await new Promise(resolve => { this.wake = resolve; });
                    this.wake = null;
                    continue;
                }

                const lines = this.pending.splice(0);     // 待っている間にたまった発言は、まとめて送る
                const text = lines.map((line, index) => `[${index + 1}] ${line.speaker}: ${line.text}`).join('\n');
                const recentLines = this.history.slice(-RECENT_LINES);
                let attempt = 0;
                let answer;
                let delivered = false;
                let failure;
                let succeeded = false;
                let recallId = null;   // リアルタイム AI が引き直しを求めたアーカイブの話題
                // 引き直しの要求は利用者に届けず、アーカイブにある話題なら最初の1件だけ受け付ける
                const onItem = item => {
                    if (isRecall(item)) {
                        if (!recallId && this.state.findArchived(item.target)) recallId = String(item.target).trim();
                        return;
                    }
                    delivered = true;
                    deliver(item, lines);
                };
                while (attempt < MAX_SEND_ATTEMPTS && !this.stopRequested) {
                    attempt++;
                    try {
                        recallId = null;
                        answer = await this.live.ask(text, recentLines, this.state.toPromptText(), onItem);
                        succeeded = true;
                        break;
                    } catch (error) {
                        failure = error;
                        if (this.stopRequested || !isRetryableError(error) || attempt >= MAX_SEND_ATTEMPTS) break;
                        const waitMs = retryDelay(attempt);
                        console.error(`[Gemini送信失敗] ${errorMessage(error)}。${waitMs}ms後に再試行します (${attempt + 1}/${MAX_SEND_ATTEMPTS})。`);
                        await delay(waitMs, this.retryAbortController.signal);
                    }
                }

                if (!succeeded) {
                    this.pending.unshift(...lines);
                    if (this.stopRequested) break;
                    this.retryBlocked = true;
                    console.error(`[Gemini送信保留] ${lines.length}件の発話を保持しました。${errorMessage(failure)}`);
                    continue;
                }

                // ストリーミングで判定ごとに deliver 済みなら重複送りしない。
                // onItem を呼ばない実装（テストのモック等）に備え、戻り値を後方互換で送る。
                const deliverAnswer = (result, streamed) => {
                    if (streamed) return;
                    for (const item of Array.isArray(result) ? result : [result]) {
                        if (isRecall(item)) {
                            if (!recallId && this.state.findArchived(item.target)) recallId = String(item.target).trim();
                        } else deliver(item, lines);
                    }
                };
                deliverAnswer(answer, delivered);

                // 引き直し（#131）: アーカイブした話題の元の発言を足して、もう一度だけ判定する。
                // 2回目はアーカイブの見出しを外し、引き直しの要求も受け付けないので繰り返さない
                for (let recalls = 0; recallId && recalls < MAX_RECALLS && !this.stopRequested; recalls++) {
                    const summaryText = [
                        this.state.toPromptText({ archive: false }),
                        this.state.recallText(recallId, line => this.transcript.get(line)?.text),
                    ].filter(Boolean).join('\n');
                    recallId = null;
                    let streamed = false;
                    try {
                        const recalled = await this.live.ask(text, recentLines, summaryText, item => {
                            if (isRecall(item)) return;
                            streamed = true;
                            deliver(item, lines);
                        });
                        if (!streamed) {
                            for (const item of Array.isArray(recalled) ? recalled : [recalled]) if (!isRecall(item)) deliver(item, lines);
                        }
                    } catch (error) {
                        // 1回目の判定は届いているため、引き直しの失敗は記録だけにする
                        console.error(`[引き直し失敗] ${errorMessage(error)}`);
                    }
                    recallId = null;
                }

                this.history.push(...lines.map(line => `${line.speaker}: ${line.text}`));
                if (this.history.length > RECENT_LINES) this.history.splice(0, this.history.length - RECENT_LINES);
            }
        } finally {
            this.stopped = true;
            this.accepting = false;
            this.stopSummary();
            this.live.close();
        }
    }
}

/** 接続確認用: Gemini へ実際に generateContent を送って到達可否を返す。 */
export async function probeGemini(overrides = {}, timeoutMs = 10_000) {
    const config = readConfig(overrides);
    if (!config.apiKey) return { configured: false, ok: false, error: 'AI_API_KEY が未設定', model: config.model };
    const channel = new RealtimeChannel(config);
    try {
        await withTimeout(
            channel.ai.models.generateContent({
                model: config.model,
                contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
                config: { maxOutputTokens: 8 },
            }),
            timeoutMs,
            'Gemini API 応答タイムアウト（10秒）',
        );
        return { configured: true, ok: true, error: null, model: config.model };
    } catch (error) {
        return { configured: true, ok: false, error: error?.message ?? String(error), model: config.model };
    }
}


