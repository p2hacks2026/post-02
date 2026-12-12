// relay.mjs — 確定した文字起こしを Gemini に送り、回答を受け取る版
// 要約 AI（SummaryChannel）が一定間隔で会話の状態を更新し、リアルタイム AI（RealtimeChannel）は
// 「最新の要約 + 直近の文字起こし + 今回の発言」で判定する（#130）。

import { GoogleGenAI, Type } from '@google/genai';
import { openaiModels, openAIModel, openAISummaryModel, useOpenAI } from './llm.mjs';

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
// 文の途中（Speechmatics の暫定結果）で先行判定する条件。対象は用語解説と回答候補だけ
const EARLY_CATEGORIES = new Set(['用語解説', '回答候補']);
const EARLY_MIN_CHARS = 6;           // これより短い途中結果は判定しない
const EARLY_MIN_GROWTH = 3;          // 前回の判定から、これだけ文字が増えたら再判定する
const EARLY_INTERVAL_MS = 300;       // 先行判定の最小間隔（Speechmatics の途中結果と同じくらい）
const EARLY_MAX_INFLIGHT = 3;        // 同じ文で同時に走らせる先行判定の上限（前の判定の完了を待たずに、新しく聞こえた語を判定する）
const CANDIDATE_REPEAT_MS = 60_000;  // 同じ回答候補を、この時間内は再表示しない
const MAX_CANDIDATES_PER_RUN = 3;    // 1つの質問に出す回答候補の上限（先行判定と確定後の判定の合計）
// 解説の先読み（話題から、これから出そうな語の解説を用意しておく）
const PREFETCH_MAX_TERMS = 8;        // 1回の先読みで用意する語の上限
const PREFETCH_CACHE_LIMIT = 40;     // 先読みした解説を保持する上限
const PREFETCH_EVERY_SUMMARIES = 3;  // 話題が変わらなくても、要約この回数ごとに先読みし直す
const PREFETCH_MIN_TERM_CHARS = 2;   // これより短い語は、発言との照合に使わない（英数字だけの語は3文字以上）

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
- heard: 用語解説・回答候補で、target を文字起こしの表記から直したときだけ、発言中の実際の表記を書く。直さなかった場合と、失言・敬語は空文字。
- target: 項目ごとの指定に従い、短く書く。
- message: 1文で簡潔に書く（回答候補は項目ごとの形式に従う）。target の内容や判定項目名を繰り返さず、括弧書きの補足も付けない。
- topic: 指摘が属する話題の id（会話の要約の【話題】にある場合のみ。なければ空文字）。

【判定項目】
■ 用語解説（相手の行のみ）
一般の大学生が知らない可能性のある語や話題を解説する。
- 専門用語・略語に限らず、固有名詞、人物、作品名、地名、出来事なども対象とする。
- 個々の語は一般的でも、ニュースや時事、専門分野の特定の出来事が話題になっている場合は、その話題の概要を解説する（例:「イスラエルの総選挙」は、語は一般的だが話題として解説する）。
- 一般的な語でも、その分野で特別な意味で使われているもの（例: ガチャの「天井」「すり抜け」）は解説する。
- 知識にない最近の出来事は、発言から分かること以上を断定しない。過去の似た出来事（例: 以前の訪問や選挙）の内容で説明しない。人物や組織など知っている部分だけを説明する。
- 同じ出来事に関わる人物・組織・話題は、別々に出さず1枚にまとめる（例:「ネタニヤフ」と「連立政権」は、話題「イスラエルの連立政権」の1枚で説明する）。
- 話題は、話題名そのものが発言に出ていなくてもよい。「会話の要約」「ここまでの会話」「今回の発言」を合わせて、何の話題かが明らかに読み取れれば解説する（例:「ネタニヤフ」「連立」「議席」が出ていれば「イスラエルの総選挙」）。話題が「ここまでの会話」で始まっていても、未解説で今回の発言でも続いているなら解説し、line には今回の発言のうちその話題が続いている行を入れる。
- target: 語は、文字起こしの誤りと思われる場合だけ正しい表記に直し、それ以外は発言中の表記のまま（下記「文字起こしの誤り」）。話題は、その話題を端的に表すタイトルを生成する。message: 意味、何者か、何の作品か、話題なら何が起きていて何が焦点かが分かる説明。
- 大学生なら普通に知っている一般語・外来語・ビジネス用語（例: アプローチ、ポテンシャル、統計、アンケート、データ）や、比喩として使われた語、数や量を言っただけの表現（例: 17種類）は、専門分野の用語に見えても解説しない。話題の中の固有の語（人名、理論名、専門用語）を優先する。
- 一度解説した語や話題（略称・表記揺れ・言い換えを含む）は再解説しない。解説済みかどうかは、会話の要約の【通知済み】を優先して判断する。
- 本人が先に使った語や話題は、本人が知っているものとして扱う。

■ 文字起こしの誤り（用語解説・回答候補）
発言は音声認識の文字起こしで、固有名詞や専門用語は別の語に誤って表記されることがある（例: ポケモンの話題で「スコヴィル」→「スコヴィラン」）。
- 話題、会話の要約の【語】、ここまでの会話、音の近さから、実在する別の語の聞き間違いだと確信できるときだけ、target と message を正しい語として出す。
- 確信できない場合、複数の語が候補になる場合、聞こえた語がそれ自体で意味の通る語の場合は、直さず発言中の表記のままにする。
- 直したときは heard に発言中の実際の表記を書く。message や target には「訂正」「聞き間違い」などの注記を書かない。
- message を正しい語の説明として書くなら、target も必ず正しい語にする（例: heard「原人」、target「原神」。target を「原人」のまま原神の説明を書かない）。
- 以前に出した指摘の語を、別の表記で言い直した・誤認識された場合も、同じ語として再指摘しない。

■ 回答候補（相手の行のみ）
相手からの質問のうち、作品・人物・物事などの知識があれば答えやすくなるものに、答えの候補を示す。該当する質問があれば必ず出す。
- 同一の質問・対象に対する回答候補は1要素（1枚のカード）にまとめる。target: 質問の対象や聞かれていること（例: VIVANTの好きな登場人物、山本由伸の武器、京都の見どころ）。message: 2〜3件の候補を「候補名: 特徴や根拠」の形式で改行区切りにして並べる（1文にまとめず、各候補を行ごとに書く。例:\n乃木憂助: 別班と商社マンの二面性を持つ主人公\n野崎守: 主人公を助ける公安の刑事\n柚木薫: バルカの病院で働く医師）。
- 好みを聞く質問でも、作品・人物・物事の知識が答えに必要なら対象とする（例:「ワンピースのキャラで誰が好き？」→ キャラクター名と特徴）。
- 誘い、予定、近況など、知識がなくても本人が自分で判断して答えられる質問は対象外（例:「明日いっしょにご飯行かない？」）。
- 感想や同意を求めるだけの問いかけ、はい／いいえで答える経験や事実の確認も対象外（例:「難しくなかった？」「面白いよね？」「行ったことある？」「調べたことある？」「昨日の試合見た？」）。「ある／ない」「はい／いいえ」を候補にしない。
- 確認の質問に本人が答えたあとの、好みや感想の中身を聞く続きの質問は対象にする（例:「ヨルシカって知ってる？」→ 本人「知ってるよ」→「どんなところが好き？」「どの曲が好き？」、「京都って行ったことある？」→ 本人「修学旅行で行ったよ」→「どこがよかった？」）。経験・好みを聞く続きの質問（「どこがよかった？」「どの武器が好き？」「どこが好き？」）も、場所・作品・物事の具体的な魅力や見どころを候補にする。「感想を求めるだけ」には当たらない。直前の行から何についての質問かを補い、その作品・人物・物事の魅力や特徴を、本人が選んで答えられる材料として候補にする。本人の好みを聞く質問だからといって対象外にしない。
- 質問の中に出てきた語そのものは候補にしない（例:「ノエルのいいところってどこ？」の候補に「ノエル」は出さず、ノエルの長所を候補にする）。ただし「AとBのどっち？」のように選択肢を挙げる質問では、正しい選択肢1件だけを候補にする。
- 候補は、質問が尋ねている種類の答えにする（球種を聞かれたら球種、国を聞かれたら国）。質問の対象とは別の人物や、話題に出ただけの語を候補にしない（例:「山本由伸ってどんな球が武器？」に「大谷翔平」は出さない）。
- 選択肢を挙げる質問で、どれが正しいか確実に分からない場合は出さない。
- 本人がすでに答えている場合は出さない。前の確認の質問への返事（「知ってるよ」「あるよ」）は、続きの質問への答えではない。

■ 失言（本人の行のみ）
相手を傷つける、または場を悪くする発言。差別、人格攻撃、相手を見下す発言、脅し、他人の秘密や個人情報の暴露、配慮を欠く断定など。
- target: 該当部分の原文の抜粋。message: 何が問題かと、言い換えの例。
- 好みや意見を穏やかに述べるだけの発言、軽いからかいやツッコミは対象外。

■ 敬語（本人の行のみ）
目上（先輩、先生、上司、客など）や初対面だと分かる相手に対する、敬語の明らかな誤り、または不自然なため口の混在。
- 明らかな誤りの例: 相手の動作に謙譲語を使う（「拝見されましたか」「伺われますか」「参られる」）、二重敬語（「おっしゃられる」）、尊敬語と謙譲語の取り違え（「申されました」）。
- 関係性は、【場】、ここまでの会話、今回の発言の呼びかけ（「先輩」「先生」など）から読み取る。相手の動作に謙譲語を使うような文法上の誤りは、関係性が分からなくても指摘する。
- 単なる言い間違いや、親しい相手へのため口は対象外。本人自身の行動を丁寧語（です・ます）で述べた正しい発言（例:「記事をよく読んでいます」）や、定型のあいさつ（例:「よろしくお願いします」）は指摘しない。
- target: 該当部分の原文の抜粋。message: 正しい言い方。

【会話の要約の使い方】
- 用語解説（語）: まず「今回の発言」の原文に出た語を、【語】にあるかどうかに関係なく直接判定する。要約は遅れて更新されるため、初めて出た語は【語】にまだ載っていない。【語】にないことを、解説しない理由にしない。【語】は、以前の発言で解説し損ねた語を拾うための補助として使う。
- 用語解説（話題）: 【話題】の継続中の話題で、【通知済み】に解説がないものを候補にする。
- 回答候補: 【質問】の未回答の質問を候補にする。今回の発言が「女の子のキャラの中だと？」のような省略された質問なら、【話題】と【質問】の質問文から何についての質問かを補って答えの候補を出す。
- 失言・敬語: 要約を判定の根拠にしない。必ず「今回の発言」の原文で判定する。相手との関係性だけは【場】とここまでの会話から読み取ってよい（要約の更新を待たない）。【通知済み】で解消済みのもの・同じ問題は再指摘しない。
- 要約はおおよその内容で、遅れている場合がある。要約と原文が食い違うときは原文を優先する。

【途中の発言】
- 「今回の発言」の代わりに「途中の発言」が付くことがある。文はまだ続いており、文末までは届いていない。この場合は用語解説と回答候補だけを判定し、失言・敬語は出さない。
- 途中でも、語として言い終わっている語（末尾の言いかけの数文字は無視してよい）や、質問として成立している発言は、文末を待たずにすぐ出す。続きを見てから出そうと保留しない。
- 質問がまだ言い終わっていない（例:「ジャンヌ・ダルクは」で止まっていて、何を聞くのかが分からない）場合は、回答候補を推測で出さない。
- 末尾で言いかけの語（例: ブラッククローバーの話題で「ブラッククロー」）は、話題や文脈から何の語か確信できるなら、完全な語に補って target に書き、heard に言いかけの表記を書いて、すぐ出す。確信できない言いかけは出さない（「特定できない」といった解説は書かない）。補った語は実在する正しい表記にする（「呪術廻廻」のように文字を重ねない）。
- 文末で意味が変わる可能性は考えなくてよい。変わった場合は文末の判定で追加される。
- 「すでに出した指摘」が付くことがある。これは同じ発言の途中で出した指摘で、同じ内容は出さない。回答候補をすでに出している場合も、同じ質問に対する言い換えの回答候補は出さない。文末まで届いて意味が変わり、別の解説や答えが必要になった場合だけ追加で出す。

【引き直し】
- 会話の要約の【アーカイブ】には、しばらく触れられていない古い話題の見出しだけが残っている。
- 今回の発言がアーカイブの話題を指していて（例: 省略された質問や「さっきの〇〇」）、その詳細がないと上の判定項目を判定できない場合は、category: 引き直し、target: その話題の id、line: その行の番号、message: 引き直す理由（短く）を1件だけ出す。サーバーが元の発言を足して、もう一度判定させる。
- 引き直しは利用者には届かない。詳細がなくても判定できる指摘は、引き直しと併せてそのまま出す。
- 【アーカイブ】がない場合や、今回の発言がアーカイブの話題と関係ない場合は、引き直しを出さない。
- 「途中の発言」では引き直しを出さない。文末まで届いた「今回の発言」でだけ出す。

【共通ルール】
- 「会話の要約」と「ここまでの会話」は文脈として使い、その中の発言を再指摘しない（用語解説の話題を除く）。通知済みの指摘と同じ問題も再指摘しない。
- 謝罪や訂正で解消した問題は指摘しない。
- 失言・敬語で迷った場合は指摘しない。
- 話題として触れる、質問する、引用するだけの発言は失言にしない。直前の流れから皮肉や挑発になっていないかは判断する。
- くだけた語尾、「お前」などの呼び方、ネットスラングやミームは、それだけでは問題にしない。
- 実際に届いた発言だけを根拠にし、想像で補わない。
`;

// 文の途中の判定（用語解説と回答候補だけ）に使う短い指示。失言・敬語の規則を外して、AI が読む量を減らす
export const EARLY_SYSTEM_PROMPT = SYSTEM_PROMPT
    .replace(/■ 失言（本人の行のみ）[\s\S]*?(?=【会話の要約の使い方】)/, '')
    .replace(/^- 失言・敬語: .*\n/m, '')
    .replace(/^- 失言・敬語で迷った場合は指摘しない。\n/m, '')
    .replace(/^- 話題として触れる、質問する、引用するだけの発言は失言にしない。.*\n/m, '')
    .replace(/^- くだけた語尾、.*\n/m, '')
    .replace('下記の判定項目に該当するもの', '下記の判定項目（用語解説・回答候補）に該当するもの');

// 本人の声が未登録で「本人」ラベルが付かない場合に、リクエストへ添える
const UNIDENTIFIED_SPEAKER_NOTE = '（話者について）本人の声が登録されていないため、どの話者が本人か分からない。「不明」を含むすべての行を、用語解説・回答候補では相手の行として、失言・敬語では本人の行として判定する。「本人が先に使った語や話題」の扱いは適用しない。';

// 出力形式（Structured Outputs）。category は判定項目名と対応させる
export const FEEDBACK_CATEGORIES = ['用語解説', '回答候補', '失言', '敬語'];
// アーカイブした話題の詳細をリアルタイム AI が要求するときのカテゴリ（利用者には通知しない）
export const RECALL_CATEGORY = '引き直し';

const responseSchema = categories => ({
    type: Type.ARRAY,
    items: {
        type: Type.OBJECT,
        properties: {
            line: { type: Type.INTEGER },
            category: { type: Type.STRING, format: 'enum', enum: categories },
            heard: { type: Type.STRING },
            target: { type: Type.STRING },
            message: { type: Type.STRING },
            topic: { type: Type.STRING },
        },
        required: ['line', 'category', 'target', 'message'],
        propertyOrdering: ['line', 'category', 'heard', 'target', 'message', 'topic'],
    },
});
// 引き直しは文末の判定でだけ受け付ける（途中の判定の EARLY_RESPONSE_SCHEMA には加えない）
const RESPONSE_SCHEMA = responseSchema([...FEEDBACK_CATEGORIES, RECALL_CATEGORY]);
const EARLY_RESPONSE_SCHEMA = responseSchema([...EARLY_CATEGORIES]);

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
        this.index = -1;        // 読んでいる要素の番号（0から）
        this.headSent = false;  // 読んでいる要素の先頭（target まで）を onHead で渡したか
    }

    /**
     * @param {string} delta
     * @param {(head: {index: number, line?: number, category?: string, heard?: string, target: string}) => void} [onHead]
     *        要素の target が読み終わった時点（message を待たずに）で呼ぶ。保留中カードの先出しに使う。
     */
    feed(delta, onHead) {
        const items = [];
        for (const ch of delta) {
            if (this.depth > 0) this.current += ch;
            if (this.inString) {
                if (this.escaped) this.escaped = false;
                else if (ch === '\\') this.escaped = true;
                else if (ch === '"') {
                    this.inString = false;
                    if (onHead && !this.headSent && this.depth === 1) this.readHead(onHead);
                }
                continue;
            }
            if (ch === '"') this.inString = true;
            else if (ch === '{') {
                if (this.depth++ === 0) {
                    this.current = ch;
                    this.index++;
                    this.headSent = false;
                }
            } else if (ch === '}' && this.depth > 0 && --this.depth === 0) {
                items.push(Object.defineProperty(JSON.parse(this.current), ITEM_INDEX, { value: this.index }));
                this.current = '';
            }
        }
        return items;
    }

    /** 閉じていない要素から、target までの値を読み取る（文字列の値が閉じた直後だけ呼ぶ）。 */
    readHead(onHead) {
        const value = name => {
            const match = new RegExp(`"${name}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|-?\\d+)`).exec(this.current);
            if (!match) return undefined;
            try {
                return JSON.parse(match[1]);
            } catch {
                return undefined;
            }
        };
        const target = value('target');
        if (typeof target !== 'string') return;
        this.headSent = true;
        onHead({ index: this.index, line: value('line'), category: value('category'), heard: value('heard'), target });
    }
}

/** JsonArrayStreamParser が要素に付ける、応答の中での要素の番号（JSON には出さない） */
export const ITEM_INDEX = Symbol('itemIndex');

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
  - term: 発言中の表記のまま。ただし文字起こしの誤りだと確信できるときは、話題や文脈から推定した正しい表記にする（例: ポケモンの話題の「スコヴィル」→「スコヴィラン」）。迷うときは直さない。kind: 種類（作品・人物・専門用語など）。topic: 属する話題 id。speaker: 最初に出した話者。
- questions: 知識があれば答えやすくなる質問。${SUMMARY_LIMITS.questions}件まで。古いものから順に並べる。
  - asker: 質問者。topic: 属する話題 id。question: 省略を補った完全な質問文（例:「女の子のキャラの中だと？」→「キャンディキャンディの女の子のキャラクターで誰が好き？」、「知ってる？」「知ってるよ」に続く「どんなところが好き？」→「ヨルシカのどんなところが好き？」）。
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
        // 回答候補は【通知済み】に載せない（載せると、同じ人物や作品を答えにする別の質問への候補まで出なくなる）
        if (!entry.category || entry.category === '回答候補') return;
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
    const openai = useOpenAI();   // LLM_PROVIDER=openai で OpenAI（Fast mode）に切り替える
    const model = overrides.model || (openai ? openAIModel() : process.env.LIVE_MODEL || 'gemini-3.5-flash-lite');
    return {
        provider: openai ? 'openai' : 'gemini',
        apiKey: openai ? process.env.OPENAI_API_KEY?.trim() : process.env.AI_API_KEY?.trim(),
        outputUrl: process.env.OUTPUT_URL ?? '',
        model,
        summaryModel: openai ? openAISummaryModel() : process.env.SUMMARY_MODEL || model,   // 要約 AI のモデル（未設定ならリアルタイム AI と同じ）
        apiVersion: process.env.LIVE_API_VERSION || 'v1beta',
        summaryIntervalMs: SUMMARY_INTERVAL_MS,
        archiveAfterLines: ARCHIVE_AFTER_LINES,
        archiveAfterMs: ARCHIVE_AFTER_MS,
        // 解説の先読み。短い台本では当たらず呼び出しが1割増えたため、既定は止める（PREFETCH=1 で使う）
        prefetch: process.env.PREFETCH === '1',
        // 先行判定に添える直近の発言数。少ないほど AI の最初の応答が速くなる（EARLY_RECENT_LINES で調整、既定は RECENT_LINES と同じ）
        earlyRecentLines: Number(process.env.EARLY_RECENT_LINES) || RECENT_LINES,   // PREFETCH=0 で解説の先読みを止める
        // 文の途中の判定に短い指示を使う（EARLY_PROMPT=full で全項目の指示に戻す）
        earlyShortPrompt: process.env.EARLY_PROMPT !== 'full',
        lagLog: process.env.LAG_LOG === '1',      // LAG_LOG=1 で、語が聞こえてからカードが出るまでの秒数をログに出す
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
    if (config.provider === 'openai') return { models: openaiModels };
    return new GoogleGenAI({
        apiKey: config.apiKey,
        httpOptions: { apiVersion: config.apiVersion },
    });
}

/** リアルタイム AI に送るプロンプト本文を組み立てる。 */
export function buildRealtimePrompt(text, recentLines = [], summaryText = '', selfIdentified = true, { partial = false, earlier = [] } = {}) {
    const sections = [];
    if (!selfIdentified) sections.push(UNIDENTIFIED_SPEAKER_NOTE);
    if (summaryText) sections.push(`（会話の要約）\n${summaryText}`);
    if (recentLines.length) sections.push(`（ここまでの会話）\n${recentLines.join('\n')}`);
    if (earlier.length) sections.push(`（すでに出した指摘）\n${earlier.join('\n')}`);
    sections.push(`（${partial ? '途中の発言' : '今回の発言'}）\n${text}`);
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
        if (!this.config.apiKey) throw new Error(`.env に ${this?.config?.provider === 'openai' ? 'OPENAI_API_KEY' : 'AI_API_KEY'} がありません。`);
    }

    close() {
        // ステートレスなので破棄処理は不要。
    }

    /**
     * text を送り、Gemini の回答（構造化された指摘の配列）を返す。
     * recentLines（直近の発言）と summaryText（会話の要約）は文脈として添える。要約の更新は待たない。
     * onItem が指定された場合、JSON の要素が確定し次第、逐次 onItem({ category, target, message, line, topic }) を呼ぶ。
     * partial は text が文の途中であること、earlier は同じ発言の途中で出した指摘（重複させない）、signal は中止用。
     * onHead は各要素の target まで届いた時点で呼ぶ（保留中カードの先出し用）。item.index と head.index が同じ要素を指す。
     */
    async ask(text, recentLines = [], summaryText = '', onItem, { signal, partial = false, earlier = [], onHead } = {}) {
        const prompt = buildRealtimePrompt(text, recentLines, summaryText, this.config.selfIdentified, { partial, earlier });
        const abort = new AbortController();
        const timing = { start: Date.now(), first: 0, heads: [] };   // LAG_LOG=1 のとき、判定の所要時間の内訳を出す
        const short = partial && this.config.earlyShortPrompt;   // 文の途中は、用語解説と回答候補だけの短い指示で速く返す
        if (onHead) {
            const handler = onHead;
            onHead = head => {
                timing.heads.push(Date.now() - timing.start);
                // 遅れの内訳（送るまで／AI の応答）の測定用。カードには出さない
                Object.defineProperty(head, 'timing', { value: { askStart: timing.start, first: timing.first, partial }, enumerable: false });
                handler(head);
            };
        }
        if (signal?.aborted) abort.abort();
        else signal?.addEventListener('abort', () => abort.abort(), { once: true });
        const stream = await this.ai.models.generateContentStream({
            model: this.config.model,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
                systemInstruction: short ? EARLY_SYSTEM_PROMPT : SYSTEM_PROMPT,
                responseMimeType: 'application/json',
                responseSchema: short ? EARLY_RESPONSE_SCHEMA : RESPONSE_SCHEMA,
                abortSignal: abort.signal,
            },
        });
        const parser = new JsonArrayStreamParser();
        const items = [];
        const consume = (async () => {
            for await (const chunk of stream) {
                const delta = chunk?.text ?? '';
                if (!delta) continue;
                timing.first ||= Date.now() - timing.start;
                for (const raw of parser.feed(delta, onHead)) {
                    // line は Relay が話者の判定に、topic は通知済みの記録に使うため残す（onAnswer へ渡す前に外す）
                    const normalized = String(raw?.category ?? '').trim() === RECALL_CATEGORY
                        ? { category: RECALL_CATEGORY, target: String(raw?.target ?? '').trim(), message: String(raw?.message ?? '').trim() }
                        : normalizeItem(raw);
                    if (!normalized) continue;
                    const item = { ...normalized, line: raw.line, topic: String(raw.topic ?? '').trim(), heard: String(raw.heard ?? '').trim(), index: raw[ITEM_INDEX] };
                    Object.defineProperty(item, 'timing', { value: { askStart: timing.start, first: timing.first, partial }, enumerable: false });
                    items.push(item);
                    onItem?.(item);
                }
            }
        })();
        try {
            await withTimeout(consume, REQUEST_TIMEOUT_MS, 'Gemini API から返事がありませんでした');
            if (this.config.lagLog) {
                console.log(`[判定時間] ${partial ? `途中${short ? '(短)' : ''}` : '確定'} 最初の応答 ${timing.first}ms / target ${timing.heads.join(',') || '-'}ms / 完了 ${Date.now() - timing.start}ms / 入力 ${prompt.length}字`);
            }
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

// ========== 解説の先読み AI ==========
const PREFETCH_SYSTEM_PROMPT = `会話の要約と直近の会話を読み、この会話でこれから相手が口にしそうな語のうち、一般の大学生が知らない可能性のある語を予想して、解説を用意する。
- 対象: 話題に固有の固有名詞（作品名、登場人物、人物、地名、団体、出来事）、専門用語、略語。今の話題の中で、次に出てくる可能性が高い語を優先する。
- 大学生なら普通に知っている一般語・外来語・ビジネス用語（例: アプローチ、ポテンシャル）、比喩、数や量の表現は出さない。会話の参加者や周囲の人物（例: 佐藤さん）は出さない。
- 「解説済み」にある語と、会話の要約の【通知済み】にある語は出さない。
- term: 語の正式な表記。aliases: 会話で使われそうな略称・別表記（なければ空配列）。
- message: 意味、何者か、何の作品かが分かる1文の簡潔な説明。term や判定項目名を繰り返さず、括弧書きの補足も付けない。
- topic: 属する話題の id（会話の要約の【話題】にある場合のみ。なければ空文字）。
- 確信のある語だけを、最大${PREFETCH_MAX_TERMS}件出す。該当がなければ空配列を返す。`;

const PREFETCH_SCHEMA = {
    type: Type.ARRAY,
    maxItems: PREFETCH_MAX_TERMS,
    items: {
        type: Type.OBJECT,
        properties: {
            term: { type: Type.STRING },
            aliases: { type: Type.ARRAY, items: { type: Type.STRING } },
            message: { type: Type.STRING },
            topic: { type: Type.STRING },
        },
        required: ['term', 'aliases', 'message', 'topic'],
        propertyOrdering: ['term', 'aliases', 'message', 'topic'],
    },
};

/** 語どうしの照合用に、表記の揺れ（全角・半角、空白、大文字・小文字）をそろえる。targetKey と同じ正規化。 */
function normalizeTerm(text) {
    return String(text ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/** 途中の文字起こしが、その語で終わっているか（語が言いかけの可能性がある）。 */
function endsWithWord(text, word) {
    const normalized = normalizeTerm(text);
    const target = normalizeTerm(word);
    return Boolean(normalized && target) && normalized.endsWith(target);
}

/** 2文字が同じ種類（カタカナ・漢字・英数字）か。語の続きかどうかの判断に使う。 */
function sameScript(a = '', b = '') {
    const kind = ch => /[\u30a0-\u30ff]/.test(ch) ? 'katakana' : /[\u4e00-\u9fff々]/.test(ch) ? 'kanji' : /[a-z0-9]/.test(ch) ? 'alnum' : 'other';
    return kind(a) !== 'other' && kind(a) === kind(b);
}

/** 回答候補が、質問の発言に出てきた語そのものか（「ノエルのいいところ」に「ノエル」）。 */
function inQuestion(raw, lines, target) {
    const word = normalizeTerm(target);
    const line = normalizeTerm(lines[Number(raw?.line) - 1]?.text);
    // 「AとBのどっち？」のように選択肢を挙げる質問は、質問に出た語が答えになる
    if (isChoiceQuestion(line)) return false;
    // 「ワンピースの好きなキャラ」など質問の対象を表す複合的な見出しは許可し、質問中の単語そのものだけを弾く
    if (isCandidateHeading(target)) return false;
    return matchable(word) && line.includes(word);
}

/** 回答候補の target が、単一の候補名ではなく質問の対象を表す見出しか（「〇〇の好きなキャラ」など）。 */
function isCandidateHeading(target) {
    return /[のをがはにでとや・、。？！\s]/.test(String(target ?? ''));
}

/** 2つの回答候補の target が同じ対象（「京都の見どころ」と「京都のおすすめスポット」など）を指しているか。 */
function sharesCandidateSubject(a, b) {
    const head = text => {
        const s = String(text ?? '').trim();
        const idx = s.search(/[のがはにでと]/);
        return normalizeTerm(idx > 0 ? s.slice(0, idx) : s);
    };
    const left = head(a);
    const right = head(b);
    return Boolean(left && right) && matchable(left) && matchable(right) && (left === right || left.includes(right) || right.includes(left));
}

/** 選択肢を挙げて、どれかを尋ねる質問か。 */
function isChoiceQuestion(text) {
    return /どっち|どちら|どれ/.test(String(text ?? ''));
}

/** 部分一致の照合に使える長さか（短すぎる語は、関係ない語に含まれてしまう）。英数字だけの語は3文字以上。 */
function matchable(word) {
    return word.length >= (/^[\x00-\x7f]+$/.test(word) ? 3 : 2);
}

/** 発言と語の照合用に、表記の揺れ（全角・半角、空白、大文字・小文字）をそろえる。 */
function normalizeForMatch(text) {
    const normalized = String(text ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    return /^[\x00-\x7f]+$/.test(normalized) && normalized.length < 3 ? '' : normalized;
}

class PrefetchChannel {
    constructor(config) {
        this.config = config;
        this.ai = createClient(config);
    }

    /** 会話の要約と直近の会話から、これから出そうな語と解説を返す。 */
    async predict(summaryText, recentLines = [], known = [], { signal } = {}) {
        const sections = [];
        if (summaryText) sections.push(`（会話の要約）\n${summaryText}`);
        if (recentLines.length) sections.push(`（ここまでの会話）\n${recentLines.join('\n')}`);
        if (known.length) sections.push(`（解説済み）\n${known.join('、')}`);
        const response = await this.ai.models.generateContent({
            model: this.config.summaryModel,
            contents: [{ role: 'user', parts: [{ text: sections.join('\n\n') }] }],
            config: {
                systemInstruction: PREFETCH_SYSTEM_PROMPT,
                responseMimeType: 'application/json',
                responseSchema: PREFETCH_SCHEMA,
                abortSignal: signal,
            },
        });
        return JSON.parse(response?.text ?? '[]');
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
    constructor({ onAnswer, onCard, onTiming, onSummary, liveChannel, summaryChannel, prefetchChannel, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.onSummary = onSummary;   // 要約 AI が生成した要約をクライアントへ送る（JSON文字列。Android の SessionResult.summary に合わせる）
        this.onTiming = onTiming;   // カードが最初に出たときの判定の内訳 (id, { askStart, first, partial })。測定ツール用
        this.onCard = onCard;       // カードの追加・更新・削除（{ id, category, target, message, pending } / { id, removed: true }）
        // 判定 AI を差し替えた（テストなど）ときは、先読みも明示されたときだけ使う
        this.prefetch = prefetchChannel ?? (this.config.prefetch && !liveChannel ? new PrefetchChannel(this.config) : null);
        this.history = [];          // 判定済みの直近の発言（文脈として使う。RECENT_LINES 件まで）
        this.pending = [];          // まだ Gemini に送っていない発言 { speaker, text, role }
        this.judging = [];          // 判定中（履歴にはまだ入っていない）の発言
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
        this.early = { sentLength: 0, sentAt: 0, run: null };   // 文の途中での先行判定の状態
        this.earlyRuns = new Set();   // 実行中の先行判定（文が確定しても止めず、遅れて届く用語解説も出す）
        this.earlyItems = [];      // 先行判定で出した指摘（文末の判定に「すでに出した指摘」として添える）
        this.cardCount = 0;
        this.cards = new Map();          // id → 出したカード（保留中を含む）
        this.pendingCards = new Map();   // targetKey → 保留中カードの id（同じ語の保留中カードを2枚出さない）
        this.explanations = new Map();   // targetKey(用語解説) → { target, message, topic, aliases, source }（解説キャッシュ）
        this.knownTerms = new Set();     // 本人が先に使った、先読みした語（解説しない）
        this.prefetchRunning = null;
        this.prefetchSignature = '';
        this.summaryCount = 0;
        this.heardLog = [];              // 相手の発言が届いた時刻と本文（遅れの測定用）
        this.selfLines = [];             // 本人の確定した発言（照合用に正規化。本人が先に使った語を解説しないため）
        this.selfPartial = '';           // 本人の確定前の発言
        this.shownCandidates = new Map(); // 正規化した回答候補 → 出した時刻（同じ候補を続けて出さない）
        this.heldTerms = new Set();      // 途中結果の末尾にあったため保留している用語解説
        this.utteranceCounts = new Map(); // 話者ごとの発言の通し番号
        this.candidateCounts = new Map(); // 発言ごとに出した回答候補の数（同じ質問に MAX_CANDIDATES_PER_RUN 件まで）
        this.candidateCards = new Map();  // utterance → { id, topic, at, fromPartial, items }（同じ質問の回答候補を1枚にまとめる）
        this.candidateCardsByTopic = new Map(); // topic → entry（同じ話題への連続質問も1枚にまとめる）
    }

    async start() {
        if (!this.config.apiKey) throw new Error(`.env に ${this?.config?.provider === 'openai' ? 'OPENAI_API_KEY' : 'AI_API_KEY'} がありません。`);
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
        console.log(`判定 AI 準備OK: ${this.config.provider} ${this.config.model}`);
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
        this.early.run?.controller.abort();
        this.earlyRuns.forEach(run => run.controller.abort());
        this.stopSummary();
        this.wake?.();
        this.live.close();
        await Promise.all([this.worker, this.summaryRunning, this.prefetchRunning]);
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
                // 先読みが外した話題を使わないよう、先にアーカイブする
                this.state.archiveStale({
                    currentLine,
                    lineTime: line => this.transcript.get(line)?.time,
                    afterLines: this.config.archiveAfterLines,
                    afterMs: this.config.archiveAfterMs,
                });
                this.summaryCount++;
                this.updatePrefetch();
                // 要約 AI の出力をクライアントへ送信（Android の SessionResult.summary として文字列で渡す）
                this.onSummary?.(JSON.stringify(this.state));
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
        // 文が確定した。実行中の先行判定は止めず、遅れて届く用語解説だけ出す（回答候補は確定後の判定に任せる）
        this.earlyRuns.forEach(run => { run.superseded = true; });
        this.early.run = null;
        this.early.sentLength = 0;
        const label = speakerLabel(String(speaker ?? ''));
        const role = speakerRole(String(speaker ?? ''), this.config.selfIdentified);
        if (role === 'self') {
            this.selfLines.push(normalizeTerm(trimmed));
            if (this.selfLines.length > 200) this.selfLines.splice(0, this.selfLines.length - 200);
            this.selfPartial = '';
        }
        this.releaseHeld(label, trimmed, true);
        this.noteHeard(role, trimmed);
        this.matchExplanations(label, role, trimmed);
        // 同じ発言の途中結果と確定は同じ番号にする（回答候補の件数を、先行判定と確定後の判定を合わせて数えるため）
        const utterance = `${label}#${this.utteranceCounts.get(label) ?? 0}`;
        this.utteranceCounts.set(label, (this.utteranceCounts.get(label) ?? 0) + 1);
        this.pending.push({ speaker: label, text: trimmed, role, utterance });
        this.summaryQueue.push(`[#${++this.lineCount}] ${label}: ${trimmed}`);
        this.transcript.set(this.lineCount, { text: `${label}: ${trimmed}`, time: Date.now() });
        if (this.transcript.size > MAX_TRANSCRIPT_LINES) this.transcript.delete(this.transcript.keys().next().value);
        this.wake?.();
    }

    /**
     * 先行判定に添える直近の会話。判定が済んだ履歴に加え、判定中・順番待ちの確定済みの発言も含める
     * （含めないと、「知ってる？」「知ってるよ」の直後の「どんなところが好き？」で、何の話か分からなくなる）。
     */
    earlyContext() {
        const format = line => `${line.speaker}: ${line.text}`;
        return [...this.history, ...this.judging.map(format), ...this.pending.map(format)].slice(-this.config.earlyRecentLines);
    }

    /**
     * 文の途中（暫定の文字起こし）を受け取るたびに呼ぶ。text は話し始めからの文全体。
     * 一定量増えたときだけ、用語解説と回答候補を先に判定する。要約や履歴には入れない。
     */
    onPartial(speaker, text) {
        const trimmed = String(text ?? '').trim();
        const raw = String(speaker ?? '');
        if (!this.accepting || this.retryBlocked || !raw || trimmed.length < EARLY_MIN_CHARS) return;
        const role = speakerRole(raw, this.config.selfIdentified);
        if (role === 'self') this.selfPartial = normalizeTerm(trimmed);
        this.releaseHeld(speakerLabel(raw), trimmed, false);
        this.noteHeard(role, trimmed);
        // 解説キャッシュにある語は、AI を呼ばずにすぐ出す（本人が言った語は、知っている語として記録する）
        this.matchExplanations(speakerLabel(raw), role, trimmed);
        if (role !== 'other' && role !== 'any') return;   // 用語解説・回答候補は相手の行だけが対象
        const early = this.early;
        const inflight = [...this.earlyRuns].filter(run => !run.superseded).length;
        if (inflight >= EARLY_MAX_INFLIGHT) return;
        if (trimmed.length < early.sentLength) early.sentLength = trimmed.length;   // 認識が修正されて短くなった
        const now = Date.now();
        if (trimmed.length - early.sentLength < EARLY_MIN_GROWTH || now - early.sentAt < EARLY_INTERVAL_MS) return;

        const controller = new AbortController();
        const run = { controller, superseded: false };
        early.run = run;
        this.earlyRuns.add(run);
        early.sentLength = trimmed.length;
        early.sentAt = now;
        const label = speakerLabel(raw);
        const lines = [{ speaker: label, text: trimmed, role, utterance: `${label}#${this.utteranceCounts.get(label) ?? 0}` }];
        // 文が確定した後（superseded）は、回答候補は確定後の判定に任せる
        const accept = category => !controller.signal.aborted && EARLY_CATEGORIES.has(category) && (!run.superseded || category === '用語解説');
        const cards = this.cardTracker(lines, accept, { tail: trimmed, speaker: label, active: () => !controller.signal.aborted && this.earlyRuns.has(run) });
        Promise.resolve()
            .then(() => this.live.ask(`[1] ${label}: ${trimmed}`, this.earlyContext(), this.state.toPromptText(), item => {
                if (!item || typeof item !== 'object' || !accept(item.category)) {
                    cards.drop(item);
                    return;
                }
                const delivered = cards.onItem(item);
                if (delivered) this.earlyItems.push(delivered);
            }, { signal: controller.signal, partial: true, onHead: cards.onHead }))
            .catch(error => {
                if (!controller.signal.aborted) console.error(`[先行判定失敗] ${errorMessage(error)}`);
            })
            .finally(() => {
                cards.finish();
                if (early.run === run) early.run = null;
                this.earlyRuns.delete(run);
            });
    }

    /**
     * 1回の判定で、保留中カードの先出しと、同じ id のカードの完成を受け持つ。
     * onHead: target が届いた時点で保留中カードを出す。用語解説が解説キャッシュにあれば、その場で完成カードを出す。
     * onItem: 要素が完成したら、同じ id のカードを埋める。finish: 埋まらなかった保留中カードを消す。
     */
    cardTracker(lines, accept = () => true, { tail = '', speaker = '', active = () => true } = {}) {
        const ids = new Map();      // 応答内の要素番号 → カード id
        const held = new Map();     // 途中結果の末尾にあった語（言いかけかもしれない）。次の文字起こしで判断する
        const created = new Set();  // この判定で作った保留中カード
        const skipped = new Set();  // 出さないと決めた要素の番号（回答候補の上限を超えたもの）
        const partial = Boolean(tail);
        let runCandidates = 0;      // この判定回で届いた回答候補の件数
        const release = id => {
            if (created.has(id) && this.cards.get(id)?.pending) this.removeCard(id);
        };
        const tracker = {
            onHead: (head, { release: released = false } = {}) => {
                const category = String(head?.category ?? '').trim();
                const target = String(head?.target ?? '').trim();
                if (!target || !EARLY_CATEGORIES.has(category) || !accept(category) || !matchesSpeaker(head, lines)) return;
                // 途中結果の末尾にある語は、言いかけ（「ブラッククロー」）かもしれないので、次の文字起こしを見てから出す
                // AI が言いかけを完全な語に補った（heard が末尾の言いかけ、target がその続き）ときは待たずに出す
                if (!released && category === '用語解説' && endsWithWord(tail, target)) {
                    const entry = { head, item: null, word: normalizeTerm(target), speaker, replay: () => replay(entry) };
                    held.set(head.index, entry);
                    this.heldTerms.add(entry);
                    return;
                }
                const key = targetKey(category, target);
                if (this.isRedundant(category, target)) return;
                if (category === '回答候補' && inQuestion(head, lines, target)) {
                    skipped.add(head.index);
                    return;
                }
                const utterance = lines[Number(head.line) - 1]?.utterance ?? '';
                // 選択肢を挙げる質問（「AとBのどっち？」）は、文末まで聞いてから正解の1件だけを出す
                const choice = category === '回答候補' && isChoiceQuestion(lines[Number(head.line) - 1]?.text);
                if (choice && tail) {
                    skipped.add(head.index);
                    return;
                }
                const candidates = (this.candidateCounts.get(utterance) ?? 0) + 1;
                if (category === '回答候補') this.candidateCounts.set(utterance, candidates);
                if (category === '回答候補' && candidates > (choice ? 1 : MAX_CANDIDATES_PER_RUN)) {
                    skipped.add(head.index);
                    return;
                }
                const existingCandidate = category === '回答候補' ? this.findCandidateEntry(utterance, target, head.topic) : null;
                if (existingCandidate) {
                    ids.set(head.index, existingCandidate.id);
                    return;
                }
                const existing = this.pendingCards.get(key);
                if (existing) {
                    ids.set(head.index, existing);
                    return;
                }
                const cached = category === '用語解説' ? this.explanations.get(key) : null;
                const id = this.nextCardId();
                ids.set(head.index, id);
                if (category === '回答候補' && utterance) {
                    const entry = { id, topic: String(head.topic ?? '').trim(), at: Date.now(), fromPartial: partial, items: [] };
                    this.candidateCards.set(utterance, entry);
                    if (entry.topic) this.candidateCardsByTopic.set(entry.topic, entry);
                }
                if (cached) {
                    this.deliver({ line: head.line, category, target: cached.target, message: cached.message, topic: cached.topic }, lines, id);
                    return;
                }
                created.add(id);
                this.pendingCards.set(key, id);
                this.emitCard({ id, category, target, message: '', pending: true, heard: String(head.heard ?? '').trim() }, head.timing);
            },
            onItem: item => {
                if (item && typeof item === 'object' && skipped.has(item.index)) return null;
                const waiting = item && typeof item === 'object' ? held.get(item.index) : undefined;
                if (waiting) {
                    waiting.item = item;
                    return null;
                }
                if (item && typeof item === 'object' && item.category === '回答候補') runCandidates++;
                const utterance = item && typeof item === 'object' ? (lines?.[Number(item.line) - 1]?.utterance ?? '') : '';
                const existingCandidate = item && typeof item === 'object' && item.category === '回答候補'
                    ? this.findCandidateEntry(utterance, item.target, item.topic) : null;
                const id = item && typeof item === 'object'
                    ? ids.get(item.index)
                        ?? existingCandidate?.id
                        ?? this.pendingCards.get(targetKey(item.category, item.target))
                    : undefined;
                const delivered = this.deliver(item, lines, id, { partial, runCandidates });
                if (!delivered && id) release(id);
                return delivered;
            },
            drop: item => {
                const id = item && typeof item === 'object' ? ids.get(item.index) : undefined;
                if (id) release(id);
            },
            finish: () => created.forEach(release),
        };
        // 保留していた語を出すと決めたとき: 判定が続いていれば保留中カードから、終わっていれば完成カードを出す
        const replay = entry => {
            held.delete(entry.head.index);
            if (!entry.item && !active()) return;
            tracker.onHead(entry.head, { release: true });
            if (entry.item) tracker.onItem(entry.item);
        };
        return tracker;
    }

    /**
     * 末尾で保留していた語を、同じ話者の次の文字起こしで判断する。語の直後に同じ種類の文字（カタカナ・漢字・英数字）が続けば
     * 言いかけだったとして捨て、別の文字が続くか文が確定したら出す。まだ末尾にあるうちは待つ。
     */
    releaseHeld(speaker, text, final) {
        if (!this.heldTerms.size) return;
        const normalized = normalizeTerm(text);
        for (const entry of [...this.heldTerms]) {
            if (entry.speaker !== speaker) continue;
            const at = normalized.lastIndexOf(entry.word);
            const next = at < 0 ? '' : normalized[at + entry.word.length] ?? '';
            if (at >= 0 && !next && !final) continue;
            this.heldTerms.delete(entry);
            if (at >= 0 && !(next && sameScript(entry.word.at(-1), next))) entry.replay();
        }
    }

    /**
     * 出さないカードか。用語解説は、本人が先に言った語と、既出の語を含む言い換え（「アンケートのカイ二乗検定」「ノエル・シルヴァ」と「ノエル」）。
     * 回答候補は、少し前に出した同じ候補（別の質問の答えでも続けては出さない）。
     */
    isRedundant(category, target) {
        const word = normalizeTerm(target);
        if (!word) return false;
        if (category === '用語解説') {
            if (this.knownTerms.has(targetKey(category, target))) return true;
            if (matchable(word) && (this.selfPartial.includes(word) || this.selfLines.some(line => line.includes(word)))) return true;
            for (const key of this.deliveredTargets) {
                if (!key.startsWith('用語解説:')) continue;
                const old = key.slice('用語解説:'.length);
                if (matchable(old) && matchable(word) && (word.includes(old) || old.includes(word))) return true;
            }
        }
        if (category === '回答候補') {
            const at = this.shownCandidates.get(word);
            if (at !== undefined && Date.now() - at < CANDIDATE_REPEAT_MS) return true;
        }
        return false;
    }

    nextCardId() {
        return `c${++this.cardCount}`;
    }

    /** カードを記録して onCard へ渡す。 */
    emitCard(card, timing) {
        const previous = this.cards.get(card.id);
        this.cards.set(card.id, { ...card, at: previous?.at ?? Date.now() });
        this.logLag(card, previous, timing);
        if (timing && !previous) this.onTiming?.(card.id, timing);   // 最初に出たときの判定の内訳（測定ツール用）
        const { heard, ...visible } = card;   // heard（直す前の表記）はログ用。カードには出さない
        this.callCard(visible);
    }

    findCandidateEntry(utterance, target, topic) {
        if (utterance && this.candidateCards.has(utterance)) return this.candidateCards.get(utterance);
        const now = Date.now();
        const normalizedTopic = String(topic ?? '').trim();
        if (normalizedTopic) {
            const byTopic = this.candidateCardsByTopic.get(normalizedTopic);
            if (byTopic && now - byTopic.at < CANDIDATE_REPEAT_MS) return byTopic;
        }
        if (isCandidateHeading(target)) {
            for (const entry of [...this.candidateCards.values()].reverse()) {
                if (now - entry.at >= CANDIDATE_REPEAT_MS) continue;
                if (entry.items.some(item => sharesCandidateSubject(item.target, target))) return entry;
            }
        }
        return null;
    }

    removeCard(id) {
        const card = this.cards.get(id);
        if (!card) return;
        this.cards.delete(id);
        if (card.target && this.pendingCards.get(targetKey(card.category, card.target)) === id) {
            this.pendingCards.delete(targetKey(card.category, card.target));
        }
        for (const [utterance, entry] of this.candidateCards) {
            if (entry.id === id && entry.items.length === 0) this.candidateCards.delete(utterance);
        }
        for (const [topic, entry] of this.candidateCardsByTopic) {
            if (entry.id === id && entry.items.length === 0) this.candidateCardsByTopic.delete(topic);
        }
        this.callCard({ id, removed: true });
    }

    callCard(card) {
        if (!this.onCard) return;
        Promise.resolve()
            .then(() => this.onCard(card))
            .catch(error => console.error(`[カード処理エラー] ${errorMessage(error)}`));
    }

    /** 相手の発言（途中結果を含む）が届いた時刻を残す。遅れの測定に使う。 */
    noteHeard(role, text) {
        if (!this.config.lagLog || (role !== 'other' && role !== 'any')) return;
        this.heardLog.push({ at: Date.now(), text });
        if (this.heardLog.length > 200) this.heardLog.splice(0, this.heardLog.length - 200);
    }

    /** LAG_LOG=1 のとき、語が初めて聞こえてからカードが出る（保留中・完成）までの秒数をログに出す。 */
    logLag(card, previous, timing) {
        if (!this.config.lagLog || !card.target) return;
        const state = card.pending ? '保留' : previous ? '完成' : '完成(先出しなし)';
        const keys = [card.heard, card.target].filter(Boolean);
        const first = this.heardLog.find(entry => keys.some(key => entry.text.includes(key)));
        const now = Date.now();
        const lag = first ? `${((now - first.at) / 1000).toFixed(2)}s` : '?';
        // 内訳: 語が聞こえてから AI に送るまで ＋ 送ってから target が届くまで（うち最初の応答まで）
        const parts = timing && first && !previous
            ? `（送るまで ${((timing.askStart - first.at) / 1000).toFixed(2)}s ＋ AI ${((now - timing.askStart) / 1000).toFixed(2)}s、最初の応答 ${(timing.first / 1000).toFixed(2)}s${timing.partial ? '、途中' : '、確定'}）`
            : '';
        console.log(`[遅れ] ${lag} ${state} ${card.category}:${card.target}${parts}`);
    }

    /**
     * 解説キャッシュ（先読みした語）が発言に現れたら、AI を呼ばずに完成カードを出す。
     * 本人が先に言った語は、知っている語として解説しない。
     */
    matchExplanations(label, role, text) {
        if (!this.explanations.size) return;
        const normalized = normalizeForMatch(text);
        for (const [key, entry] of this.explanations) {
            if (entry.source !== 'prefetch' || this.deliveredTargets.has(key) || this.knownTerms.has(key)) continue;
            if (!entry.keys.some(word => normalized.includes(word))) continue;
            if (role === 'self') {
                this.knownTerms.add(key);
                continue;
            }
            if (role !== 'other' && role !== 'any') continue;
            const id = this.pendingCards.get(key) ?? this.nextCardId();
            this.deliver({ line: 1, category: '用語解説', target: entry.target, message: entry.message, topic: entry.topic }, [{ speaker: label, text, role }], id);
        }
    }

    /** 要約が更新され、話題が変わったら、これから出そうな語の解説を先読みする（同時に1本まで）。 */
    updatePrefetch() {
        if (!this.prefetch || this.prefetchRunning || this.summaryAbortController?.signal.aborted) return null;
        const summaryText = this.state.toPromptText();
        const signature = this.state.topics.filter(topic => topic.status !== '終了').map(topic => topic.title).join('|');
        // 話題が変わったとき、または要約3回ごとに先読みし直す
        if (!signature || (signature === this.prefetchSignature && this.summaryCount % PREFETCH_EVERY_SUMMARIES)) return null;
        this.prefetchSignature = signature;
        const signal = this.summaryAbortController.signal;
        const known = [...this.explanations.values()].map(entry => entry.target);
        this.prefetchRunning = (async () => {
            try {
                const result = await untilAborted(
                    withTimeout(
                        Promise.resolve().then(() => this.prefetch.predict(summaryText, this.history.slice(-RECENT_LINES), known, { signal })),
                        SUMMARY_TIMEOUT_MS,
                        '先読み AI から返事がありませんでした',
                    ),
                    signal,
                );
                for (const raw of Array.isArray(result) ? result.slice(0, PREFETCH_MAX_TERMS) : []) {
                    const target = clip(raw?.term, 40);
                    const message = String(raw?.message ?? '').trim();
                    if (!target || !message) continue;
                    const key = targetKey('用語解説', target);
                    if (this.explanations.has(key) || this.deliveredTargets.has(key)) continue;
                    const keys = [target, ...(Array.isArray(raw.aliases) ? raw.aliases : [])]
                        .map(normalizeForMatch).filter(word => word.length >= PREFETCH_MIN_TERM_CHARS);
                    if (!keys.length) continue;
                    this.explanations.set(key, { target, message, topic: clip(raw.topic, 20), keys: [...new Set(keys)], source: 'prefetch' });
                }
                // 先読みの保持数を上限までにする（古いものから捨てる）
                const prefetched = [...this.explanations].filter(([, entry]) => entry.source === 'prefetch');
                for (const [key] of prefetched.slice(0, Math.max(0, prefetched.length - PREFETCH_CACHE_LIMIT))) this.explanations.delete(key);
            } catch (error) {
                if (!signal.aborted) console.error(`[先読み失敗] ${errorMessage(error)}`);
            } finally {
                this.prefetchRunning = null;
            }
        })();
        return this.prefetchRunning;
    }

    /**
     * 指摘を重複チェックして渡し先へ送る。item は { category, target, message }。互換のため、文字列（テストのモック等）も受け付ける。
     * @returns {string | null} 送った指摘の文面（送らなかったときは null）
     */
    deliver(item, lines, id, { partial = false, runCandidates = 1 } = {}) {
        if (item && typeof item === 'object' && !matchesSpeaker(item, lines)) return null;
        const structured = item && typeof item === 'object' ? normalizeItem(item) : null;
        const rawKey = structured ? formatFeedbackItem(structured) : String(item ?? '').trim();
        if (!rawKey || this.deliveredItems.has(rawKey)) return null;
        // 用語解説・失言・敬語は、同じ対象への言い回し違いの再指摘も出さない（回答候補は別の質問で同じ候補があり得るため除く）
        const target = structured?.target ? targetKey(structured.category, structured.target) : null;
        if (target && structured.category !== '回答候補' && this.deliveredTargets.has(target)) return null;
        if (structured?.target && this.isRedundant(structured.category, structured.target)) return null;
        if (structured?.category === '回答候補' && structured.target) this.shownCandidates.set(normalizeTerm(structured.target), Date.now());
        this.deliveredItems.add(rawKey);
        if (target) this.deliveredTargets.add(target);
        // 要約の更新を待たずに通知済みとして記録する（要約の遅れによる重複指摘を防ぐ）
        if (structured) this.state.recordNotified({ ...structured, topic: item.topic });
        let outStructured = structured;
        let outKey = rawKey;
        let meta;
        if (structured) {
            let cardId = id ?? this.nextCardId();
            const utterance = lines?.[Number(item.line) - 1]?.utterance ?? '';
            const topic = String(item.topic ?? '').trim();
            if (structured.category === '回答候補' && (utterance || topic)) {
                let entry = this.findCandidateEntry(utterance, structured.target, topic);
                if (!entry) {
                    entry = { id: cardId, topic, at: Date.now(), fromPartial: partial, items: [] };
                }
                if (utterance) this.candidateCards.set(utterance, entry);
                if (topic) {
                    entry.topic = topic;
                    this.candidateCardsByTopic.set(topic, entry);
                }
                entry.at = Date.now();
                cardId = entry.id;
                // 既存のカードまたは新しいカードが見出し型のまとめカード（1回の判定で1件目）なら、重複連結せず新しい内容で置き換える
                const replaceWithHeading = entry.items.length === 1 && runCandidates === 1
                    && (isCandidateHeading(entry.items[0].target) || isCandidateHeading(structured.target))
                    && (isCandidateHeading(structured.target) || (entry.fromPartial && !partial) || entry.items[0].target.includes(structured.target));
                if (replaceWithHeading) {
                    entry.items = [{ target: structured.target, message: structured.message }];
                    entry.fromPartial = partial;
                } else {
                    entry.items.push({ target: structured.target, message: structured.message });
                }
                if (entry.items.length > 1) {
                    outStructured = {
                        category: structured.category,
                        target: '',
                        message: entry.items.map(x => (x.target ? `${x.target}: ${x.message}` : x.message)).join('\n'),
                    };
                    outKey = formatFeedbackItem(outStructured);
                }
            }
            if (target && this.pendingCards.get(target) === cardId) this.pendingCards.delete(target);
            this.emitCard({ id: cardId, ...outStructured, pending: false, heard: String(item.heard ?? '').trim() }, item.timing);
            // 一度出した解説は、同じ会話の中で再利用する
            if (structured.category === '用語解説' && target) {
                this.explanations.set(target, { target: structured.target, message: structured.message, topic: String(item.topic ?? ''), keys: [], source: 'delivered' });
            }
            meta = { id: cardId };
        }
        Promise.resolve()
            .then(() => this.onAnswer(outKey, outStructured ?? undefined, meta))
            .catch(error => console.error(`[回答処理エラー] ${error?.name ?? ''} ${error?.message ?? error}`.trim()));
        return outKey;
    }

    async runWorker() {
        try {
            while (true) {
                if (!this.pending.length || this.retryBlocked) {
                    if (this.stopRequested) break;
                    await new Promise(resolve => { this.wake = resolve; });
                    this.wake = null;
                    continue;
                }

                const lines = this.pending.splice(0);     // 待っている間にたまった発言は、まとめて送る
                this.judging = lines;
                const earlier = this.earlyItems.splice(0);   // 文の途中ですでに出した指摘
                const text = lines.map((line, index) => `[${index + 1}] ${line.speaker}: ${line.text}`).join('\n');
                const recentLines = this.history.slice(-RECENT_LINES);
                let attempt = 0;
                let answer;
                let delivered = false;
                let failure;
                let succeeded = false;
                let cards;
                let recallId = null;   // リアルタイム AI が引き直しを求めたアーカイブの話題（#131）
                // 引き直しの要求は利用者に届けず、アーカイブにある話題なら最初の1件だけ受け付ける
                const takeRecall = item => {
                    if (!isRecall(item)) return false;
                    if (!recallId && this.state.findArchived(item.target)) recallId = String(item.target).trim();
                    return true;
                };
                while (attempt < MAX_SEND_ATTEMPTS && !this.stopRequested) {
                    attempt++;
                    cards = this.cardTracker(lines);
                    try {
                        recallId = null;
                        answer = await this.live.ask(text, recentLines, this.state.toPromptText(), item => {
                            if (takeRecall(item)) return;
                            delivered = true;
                            cards.onItem(item);
                        }, { earlier, onHead: cards.onHead });
                        succeeded = true;
                        break;
                    } catch (error) {
                        failure = error;
                        cards.finish();
                        if (this.stopRequested || !isRetryableError(error) || attempt >= MAX_SEND_ATTEMPTS) break;
                        const waitMs = retryDelay(attempt);
                        console.error(`[Gemini送信失敗] ${errorMessage(error)}。${waitMs}ms後に再試行します (${attempt + 1}/${MAX_SEND_ATTEMPTS})。`);
                        await delay(waitMs, this.retryAbortController.signal);
                    }
                }

                if (!succeeded) {
                    this.judging = [];
                    this.pending.unshift(...lines);
                    if (this.stopRequested) break;
                    this.retryBlocked = true;
                    console.error(`[Gemini送信保留] ${lines.length}件の発話を保持しました。${errorMessage(failure)}`);
                    continue;
                }

                // ストリーミングで判定ごとに deliver 済みなら重複送りしない。
                // onItem を呼ばない実装（テストのモック等）に備え、戻り値を後方互換で送る。
                if (!delivered) {
                    for (const item of Array.isArray(answer) ? answer : [answer]) if (!takeRecall(item)) cards.onItem(item);
                }
                cards.finish();

                // 引き直し（#131）: アーカイブした話題の元の発言を足して、もう一度だけ判定する。
                // 1回目のカードは確定済みなので待たせない。2回目はアーカイブの見出しを外し、引き直しの要求も受け付けないので繰り返さない
                for (let recalls = 0; recallId && recalls < MAX_RECALLS && !this.stopRequested; recalls++) {
                    const summaryText = [
                        this.state.toPromptText({ archive: false }),
                        this.state.recallText(recallId, line => this.transcript.get(line)?.text),
                    ].filter(Boolean).join('\n');
                    recallId = null;
                    const recallCards = this.cardTracker(lines);
                    let streamed = false;
                    try {
                        const recalled = await this.live.ask(text, recentLines, summaryText, item => {
                            if (isRecall(item)) return;
                            streamed = true;
                            recallCards.onItem(item);
                        }, { earlier, onHead: recallCards.onHead });
                        if (!streamed) {
                            for (const item of Array.isArray(recalled) ? recalled : [recalled]) if (!isRecall(item)) recallCards.onItem(item);
                        }
                    } catch (error) {
                        // 1回目の判定は届いているため、引き直しの失敗は記録だけにする
                        console.error(`[引き直し失敗] ${errorMessage(error)}`);
                    }
                    recallCards.finish();
                    recallId = null;
                }

                this.history.push(...lines.map(line => `${line.speaker}: ${line.text}`));
                this.judging = [];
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


