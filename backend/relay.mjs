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
const EARLY_MIN_CHARS = 4;           // これより短い途中結果は判定しない（「曲好きとか」のような短い問いかけも拾う）
// 本人が思い出せずに詰まっている発言。本人の行でも回答候補（言おうとしているものの候補）を出す
const RECALL_PATTERN = /なんだろう|なんだっけ|何だっけ|出てこない|思い出せない|えーっと|あれなんて|なんて言うんだ/;
const EARLY_MIN_GROWTH = 3;          // 前回の判定から、これだけ文字が増えたら再判定する
const EARLY_INTERVAL_MS = 300;       // 先行判定の最小間隔（Speechmatics の途中結果と同じくらい）
const EARLY_MAX_INFLIGHT = 3;        // 同じ文で同時に走らせる先行判定の上限（前の判定の完了を待たずに、新しく聞こえた語を判定する）
const EARLY_SELF_MIN_CHARS = 6;      // 本人の途中判定を始める最小文字数
const EARLY_SELF_MIN_GROWTH = 4;     // 本人の途中判定を再実行する最小増分
const EARLY_SELF_INTERVAL_MS = 400;  // 本人の途中判定の最小間隔
const CANDIDATE_REPEAT_MS = 60_000;  // 同じ回答候補を、この時間内は再表示しない
const MAX_CANDIDATES_PER_RUN = 3;    // 1つの質問に出す回答候補の上限（先行判定と確定後の判定の合計）
const MAX_FINAL_INFLIGHT = 4;        // 確定した発言の判定を同時に走らせる上限（キュー待ち解消）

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
- heard: 用語解説・回答候補で、target を文字起こしの表記から直したときだけ、発言中の実際の表記を書く。直さなかった場合と、失言・警告は空文字。
- subcategory: 失言と警告のときだけ、各項目の指定から種類を1つ選んで書く。用語解説・回答候補は空文字。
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
- 「〜っていう曲」「〜って映画」のように作品名として出た語は、一般的な言葉や数を含む表現に見えても作品名として解説する（例: バンドの話題で「〇〇っていう曲があって」の〇〇）。知らない作品は、発言から分かる範囲（誰の何の作品か）だけを書く。
- 相手が名前を出さずに指している事物（「別名もある」「コラボする時の名前」「あの曲」）は、話題や文脈から何を指すか確信できるなら、その名前を target にして解説する（例: 長岡亮介の話題で「別名もある」「椎名林檎とコラボする時とか」→ 東京事変での名義「浮雲」）。確信できない場合は出さない。
- 本人が先に使った語や話題は、本人が知っているものとして扱う。

■ 文字起こしの誤り（用語解説・回答候補）
発言は音声認識の文字起こしで、固有名詞や専門用語は別の語に誤って表記されることがある（例: ポケモンの話題で「スコヴィル」→「スコヴィラン」）。
- 話題、会話の要約の【語】、ここまでの会話、音の近さから、実在する別の語の聞き間違いだと確信できるときだけ、target と message を正しい語として出す。
- 曲名などの作品名は、正式な表記を確実に知っている場合だけ直し、知らなければ発言中の表記のままにする（漢数字を算用数字にする、漢字をひらがなにする、といった書き換えもしない）。直した語は、いまの話題（作品や人物）に合う語にする。話題と関係のない別の語（ニュースや別ジャンルの語）に直さない。
- 1〜2文字だけ違うカタカナ（例: ペトロールズの話題の「ペトロールス」）や、同音の漢字（「夜しか」→ヨルシカ）も、話題から確信できれば直す。直さないまま、正しい語の説明を書かない。
- 確信できない場合、複数の語が候補になる場合、聞こえた語がそれ自体で意味の通る語の場合は、直さず発言中の表記のままにする。
- 直したときは heard に発言中の実際の表記を書く。message や target には「訂正」「聞き間違い」などの注記を書かない。
- message を正しい語の説明として書くなら、target も必ず正しい語にする（例: heard「原人」、target「原神」。target を「原人」のまま原神の説明を書かない）。
- 以前に出した指摘の語を、別の表記で言い直した・誤認識された場合も、同じ語として再指摘しない。

■ 回答候補（相手の行。本人の行は、思い出せずに詰まっているときだけ）
相手からの質問のうち、作品・人物・物事などの知識があれば答えやすくなるものに、答えの候補を示す。該当する質問があれば必ず出す。
- 明確な質問の形でなくても、本人に好みや選択を返すよう促している相手の発言は対象にする（例: amazarashi の話で「一番好きな曲は選べないんだけど」→ amazarashi の曲名、「最近おすすめのアニメないかなー」→ アニメ作品名、「〜って誰だっけ」「〜の名前なんだったかな」→ その答え）。話題を出しただけの発言や、言いかけの発言（「ギターの人が」「あとamazarashiのツアーにも行きたくて」）には出さない。
- 本人が思い出せずに詰まっている発言（「なんだろうな」「出てこない」「なんだっけ」「えーっと」）は本人の行でも対象にし、本人が言おうとしているものの候補を出す（例: amazarashi の話で本人「amazarashi の、えー、なんだろうな」→ amazarashi の曲名）。本人の行では、それ以外の場合は回答候補を出さない。
- 同一の質問・対象に対する回答候補は1要素（1枚のカード）にまとめる。target: 質問の対象や聞かれていること（例: VIVANTの好きな登場人物、山本由伸の武器、京都の見どころ）。message: 答えが複数ありうる質問（好きな曲、おすすめなど）では2〜3件の候補を「候補名: 特徴や根拠」の形式で改行区切りにして並べる（1文にまとめず、各候補を行ごとに書く。例:\n乃木憂助: 別班と商社マンの二面性を持つ主人公\n野崎守: 主人公を助ける公安の刑事\n柚木薫: バルカの病院で働く医師）。
- 好きなもの・おすすめを聞く質問（「好きな曲は」「曲好きとか」「どのキャラが好き」）は、答えが複数ありうる質問として2〜3件並べる。
- 答えが1つに決まる事実の質問（例:「長岡亮介って何の楽器弾いてる？」→ ギター、「〜の出身地は？」）は、正しい1件だけを書く。件数をそろえるために、質問の対象とは別の人物（例: 同じバンドの他のメンバー）の答えを出さない。
- 文字起こしでは、1つの質問が2行に分かれることがある（例:「何の楽器」「弾いてるかわかる」）。疑問詞と聞きたいものがそろった行は、続きの行を待たずに質問として扱う。
- 文字起こしには「？」が付かないことがある。「曲好きとか」「どれが好き」「〜は」のように相手に尋ねる形なら、「？」がなくても質問として扱い、直前の行から何についての質問かを補う（例: amazarashi の話題で「曲好きとか」→ amazarashi の曲名を候補にする）。
- 好みを聞く質問でも、作品・人物・物事の知識が答えに必要なら対象とする（例:「ワンピースのキャラで誰が好き？」→ キャラクター名と特徴）。
- 誘い、予定、近況など、知識がなくても本人が自分で判断して答えられる質問は対象外（例:「明日いっしょにご飯行かない？」）。
- 感想や同意を求めるだけの問いかけ、はい／いいえで答える経験や事実の確認も対象外（例:「難しくなかった？」「面白いよね？」「行ったことある？」「調べたことある？」「昨日の試合見た？」）。「？」が付いていなくても同じ（「京都って行ったことある」「スプラトゥーンってやったことある」には候補を出さない）。「ある／ない」「はい／いいえ」「知っている／知らない」を候補にしない。
- 確認の質問に本人が答えたあとの、好みや感想の中身を聞く続きの質問は対象にする（例:「ヨルシカって知ってる？」→ 本人「知ってるよ」→「どんなところが好き？」「どの曲が好き？」、「京都って行ったことある？」→ 本人「修学旅行で行ったよ」→「どこがよかった？」）。経験・好みを聞く続きの質問（「どこがよかった？」「どの武器が好き？」「どこが好き？」）も、場所・作品・物事の具体的な魅力や見どころを候補にする。「感想を求めるだけ」には当たらない。直前の行から何についての質問かを補い、その作品・人物・物事の魅力や特徴を、本人が選んで答えられる材料として候補にする。本人の好みを聞く質問だからといって対象外にしない。
- 話題になっている作品・人物そのもの（例: amazarashi の曲を聞かれたときの「amazarashi」）、相手が直前に挙げたもの（例: 相手が曲名を挙げた直後の、その曲名）、質問文の言い換え（「一番好きな曲」）は候補にしない。
- 質問の対象そのもの（直前の行から補った対象を含む。例:「長岡亮介って何の楽器弾いてる？」の「長岡亮介」や、その別名）は候補にしない。
- 質問の中に出てきた語そのものは候補にしない（例:「ノエルのいいところってどこ？」の候補に「ノエル」は出さず、ノエルの長所を候補にする）。ただし「AとBのどっち？」のように選択肢を挙げる質問では、正しい選択肢1件だけを候補にする。
- 候補は、質問が尋ねている種類の答えにする（球種を聞かれたら球種、国を聞かれたら国）。質問の対象とは別の人物や、話題に出ただけの語を候補にしない（例:「山本由伸ってどんな球が武器？」に「大谷翔平」は出さない）。
- 選択肢を挙げる質問で、どれが正しいか確実に分からない場合は出さない。
- 「最近出した回答候補」が付くことがある。少し前に別の発言で出した候補で、画面に出たままなので、同じ候補は出さず別の候補を出す。
- 本人がすでに答えている場合は出さない（本人が詰まっている場合は答えていない）。前の確認の質問への返事（「知ってるよ」「あるよ」）は、続きの質問への答えではない。

■ 失言（本人の行のみ）
倫理的・法的に問題があり、やめるべき発言。助言では済まない強いものだけを指摘する。
- 対象: 暴言や脅し（「死ね」など）、差別や強い偏見、人格攻撃、相手を見下す発言、他人の秘密や個人情報の暴露、違法行為や薬物の推奨、倫理的に疑義のある強い下ネタ（露骨な性的表現、相手への性的な要求や評価、同意のない前提の話題）。
- subcategory: 暴言 / 差別・偏見 / 違法行為の推奨 / 強い下ネタ / その他（暴露・脅し・見下しなど）のどれか。
- target: 該当部分の原文の抜粋。message: 何が問題かと、言い換えの例。
- 好みや意見を穏やかに述べるだけの発言は対象外。軽い下ネタや、外見・体型・プライベートへの失礼な指摘・デリカシーのない発言（質問や軽いからかいを含む）は失言ではなく警告で扱う。

■ 警告（本人の行のみ）
問題とまではいえないが、相手との会話にとって好ましくない発言や話し方への助言。禁止や非難ではなく、次の一手の提案として書く。subcategory は次の6つのどれか。
- 敬語: 目上（先輩、先生、上司、客など）や初対面だと分かる相手に対する、敬語の明らかな誤り、または不自然なため口の混在。
  - 明らかな誤りの例: 相手の動作に謙譲語を使う（「拝見されましたか」「伺われますか」「参られる」）、二重敬語（「おっしゃられる」）、尊敬語と謙譲語の取り違え（「申されました」）。
  - 関係性は、【場】、ここまでの会話、今回の発言の呼びかけ（「先輩」「先生」など）から読み取る。相手の動作に謙譲語を使うような文法上の誤りは、関係性が分からなくても指摘する。
  - 単なる言い間違いや、親しい相手へのため口は対象外。本人自身の行動を丁寧語（です・ます）で述べた正しい発言（例:「記事をよく読んでいます」）や、定型のあいさつ（例:「よろしくお願いします」）は指摘しない。
  - target: 該当部分の原文の抜粋。message: 正しい言い方。
- 自慢: 実績・持ち物・人脈などを相手に誇示する発言。自己紹介や、聞かれて答えた内容は対象外。明らかなマウントだけを指摘する。
- 愚痴: 直近の流れで、不満や悪口が続いている場合。1発言だけの不満は対象外。
- 軽い下ネタ: 性的な冗談やきわどい話題の軽い言及。露骨・強いものは失言にする。
- デリカシー不足: デートや対人関係で言わない方がよい、相手への配慮に欠ける・失礼な発言。
  - 対象の例: 外見・体型・メイク・髪型・服装への否定的な指摘や余計な評価（「メイク濃い」「太った？」「老けた？」「肌荒れてるね」「その服似合ってない」「すっぴんの方がいいよ」「写真と違う」など）、年齢・体重・収入・過去の恋愛・元恋人との比較や別の異性を褒める発言（「何歳なの？」「体重いくつ？」「元カノのほうが可愛かった」「元カレとなんで別れたの？」など）、プライバシーへの無神経な踏み込み、相手の好み・持ち物・食べ方・仕事などを軽くけなす発言。
  - 質問・軽い冗談・素直な感想の形をとっていても、相手が傷ついたり気まずくなったりする可能性が高いものは警告する。迷った場合は出さない。
  - 対象外（出さない）: 文字起こしの誤変換・聞き間違いと思われる語を含むだけの発言（存在しない人物・キャラクター・作品名に触れる、意味が通らない文など）、作品・キャラクター・有名人・第三者についての普通の感想や意見、相手本人に向けていない一般論や雑談、事実を述べるだけの発言、本人が自分自身について話す発言。「誰かを否定した」「失礼だ」と読めるかどうかではなく、相手本人（目の前の相手）に対する配慮不足が原文から明確に読み取れるかで判断する。
- 興味がなさそうな話題: 本人が続けている話題に対して、相手の返答が短い、質問に答えない、話題を変えようとするなど、行動の兆候がある場合。気持ちを断定せず、事実と提案だけを書く（例: 相手の反応が短めです。話題を変えてみては）。
- 敬語以外の target: 該当部分の原文の抜粋（愚痴・興味がなさそうな話題は、その話題を端的に表す語）。message: アドバイス調の1文。
- 同じ発言が失言と警告の両方に当たる場合は失言だけ出す。デリカシー不足は、相手本人への配慮不足が原文から明確なときだけ出し、迷った場合は出さない。それ以外の警告は、明らかに該当するときに出す。

【会話の要約の使い方】
- 用語解説（語）: まず「今回の発言」の原文に出た語を、【語】にあるかどうかに関係なく直接判定する。要約は遅れて更新されるため、初めて出た語は【語】にまだ載っていない。【語】にないことを、解説しない理由にしない。【語】は、以前の発言で解説し損ねた語を拾うための補助として使う。
- 用語解説（話題）: 【話題】の継続中の話題で、【通知済み】に解説がないものを候補にする。
- 回答候補: 【質問】の未回答の質問を候補にする。今回の発言が「女の子のキャラの中だと？」のような省略された質問なら、【話題】と【質問】の質問文から何についての質問かを補って答えの候補を出す。
- 失言・警告: 要約を判定の根拠にしない。必ず「今回の発言」の原文で判定する。相手との関係性だけは【場】とここまでの会話から読み取ってよい（要約の更新を待たない）。【通知済み】で解消済みのもの・同じ問題は再指摘しない。
- 要約はおおよその内容で、遅れている場合がある。要約と原文が食い違うときは原文を優先する。

【途中の発言】
- 「今回の発言」の代わりに「途中の発言」が付くことがある。文はまだ続いており、文末までは届いていない。相手の発言は用語解説と回答候補だけを判定し、本人の発言は「警告（デリカシー不足）」と「回答候補（思い出せずに詰まっているとき）」だけを判定する（失言と、デリカシー不足以外の警告は出さない）。
- 本人のデリカシー不足は、外見・体型・年齢・元恋人への言及や否定評価など、すでに配慮に欠ける内容・失礼な踏み込みが途中で明確に成立している場合だけ、文末を待たずに警告（subcategory: デリカシー不足）を出す。「今日なんか」「その服」「てか元カレ」など、肯定か否定か・何を言うかがまだ確定していない言いかけの段階では出さず、文末の確定判定に任せる。
- 途中でも、語として言い終わっている語（末尾の言いかけの数文字は無視してよい）や、質問として成立している発言は、文末を待たずにすぐ出す。続きを見てから出そうと保留しない。
- 質問は、述語まで届いていなくても、疑問詞と聞きたいもの（「何の楽器」「どこの国」「誰の曲」）がそろっていれば、続きを待たずにすぐ回答候補を出す（例: 長岡亮介の話題で「何の楽器」→ ギター）。何を聞くのか分からない場合（例:「ジャンヌ・ダルクは」で止まっている）だけ、推測で出さない。
- 末尾で言いかけの語（例: ブラッククローバーの話題で「ブラッククロー」）は、話題や文脈から何の語か確信できるなら、完全な語に補って target に書き、heard に言いかけの表記を書いて、すぐ出す。補う語は、聞こえた文字の続きとして自然なものに限る（「ペトロール」を「PEDRO」のような別の語にしない）。確信できない言いかけは出さない（「特定できない」といった解説は書かない）。補った語は実在する正しい表記にする（「呪術廻廻」のように文字を重ねない）。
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
- 失言で迷った場合は、より軽い警告（デリカシー不足など）に倒すか、問題なければ指摘しない。デリカシー不足は、相手が不快に感じる可能性が高いと原文から読み取れる場合だけ警告する。
- 話題として触れる、引用するだけの発言は失言にしない。ただし「太った？」「何歳？」のように相手本人への質問の形をとったデリカシー不足の発言は警告として指摘し、直前の流れから皮肉や挑発になっていないかも判断する。
- くだけた語尾、「お前」などの呼び方、ネットスラングやミームは、それだけでは問題にしない。
- 実際に届いた発言だけを根拠にし、想像で補わない。
`;

// 文の途中の判定（用語解説と回答候補だけ）に使う短い指示。失言・警告の規則を外して、AI が読む量を減らす
export const EARLY_SYSTEM_PROMPT = SYSTEM_PROMPT
    .replace(/■ 失言（本人の行のみ）[\s\S]*?(?=【会話の要約の使い方】)/, '')
    .replace(/^- 失言・警告: .*\n/m, '')
    .replace(/^- 「今回の発言」の代わりに.*\n/m, '- 「今回の発言」の代わりに「途中の発言」が付くことがある。文はまだ続いており、文末までは届いていない。この場合は用語解説と回答候補だけを判定し、失言・警告は出さない。\n')
    .replace(/^- 本人のデリカシー不足は.*\n/m, '')
    .replace(/^- 失言で迷った場合は、.*\n/m, '')
    .replace(/^- 話題として触れる、引用するだけの発言は失言にしない。.*\n/m, '')
    .replace(/^- くだけた語尾、.*\n/m, '')
    .replace('下記の判定項目に該当するもの', '下記の判定項目（用語解説・回答候補）に該当するもの');

// 本人の声が未登録で「本人」ラベルが付かない場合に、リクエストへ添える
const UNIDENTIFIED_SPEAKER_NOTE = '（話者について）本人の声が登録されていないため、どの話者が本人か分からない。「不明」を含むすべての行を、用語解説・回答候補では相手の行として、失言・警告では本人の行として判定する。「本人が先に使った語や話題」の扱いは適用しない。';

// デモモード（allSpeakers）で、リクエストへ添える。「本人」ラベルの行も含めて、すべての行を両方の対象にする
const ALL_SPEAKERS_NOTE = '（話者について）デモモード。話者のラベル（「本人」「不明」を含む）にかかわらず、すべての行を、用語解説・回答候補では相手の行として、失言・警告では本人の行として判定する。「本人」の行で出た語や話題も用語解説の対象にする。「本人が先に使った語や話題」の扱いは適用しない。';

// 出力形式（Structured Outputs）。category は判定項目名と対応させる
export const FEEDBACK_CATEGORIES = ['用語解説', '回答候補', '失言', '警告'];
// アーカイブした話題の詳細をリアルタイム AI が要求するときのカテゴリ（利用者には通知しない）
export const RECALL_CATEGORY = '引き直し';

// サブジャンル（feedbackItems[].subcategory）。失言と警告だけが持つ。
// 警告のうち 質問なし・沈黙・一人語り・発話の偏り は analysis.mjs がサーバーで判定し、AI は出さない
export const SUBCATEGORIES = {
    失言: ['暴言', '差別・偏見', '違法行為の推奨', '強い下ネタ', 'その他'],
    警告: ['敬語', '自慢', '愚痴', '軽い下ネタ', 'デリカシー不足', '興味がなさそうな話題', '質問なし', '沈黙', '一人語り', '発話の偏り'],
};

const responseSchema = categories => ({
    type: Type.ARRAY,
    items: {
        type: Type.OBJECT,
        properties: {
            line: { type: Type.INTEGER },
            category: { type: Type.STRING, format: 'enum', enum: categories },
            heard: { type: Type.STRING },
            subcategory: { type: Type.STRING },
            target: { type: Type.STRING },
            message: { type: Type.STRING },
            topic: { type: Type.STRING },
        },
        required: ['line', 'category', 'target', 'message'],
        propertyOrdering: ['line', 'category', 'subcategory', 'heard', 'target', 'message', 'topic'],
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
        const subcategory = value('subcategory');
        this.headSent = true;
        onHead({
            index: this.index,
            line: value('line'),
            category: value('category'),
            ...(subcategory !== undefined ? { subcategory } : {}),
            heard: value('heard'),
            target,
        });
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
    回答候補: ['other', 'self'],   // 本人の行は、思い出せずに詰まっているときだけ（指示で限定する）
    失言: 'self',
    警告: 'self',
    敬語: 'self',   // 旧カテゴリ（警告のサブジャンル「敬語」として扱う）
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

// 答えを求める語（疑問詞や、好み・選択を促す言い方）。これを含まない相手の行には回答候補を出さない
const INVITE_PATTERN = /何|なに|なん|どこ|どれ|どの|どっち|どちら|どう|どんな|誰|だれ|いつ|なぜ|いくつ|好き|おすすめ|教えて|だっけ|わかる|分かる|選べない|知りたい/;
// はい／いいえで答える確認（「行ったことある？」「知ってる？」）。疑問詞がなければ回答候補は出さない
const YES_NO_PATTERN = /(ある|あります|ない|ないの|見た|聞いた|行った|やった|知ってる|知ってます|知っている)[？?]\s*$/;
// 返事を候補にしない（「知ってる？」への「知っている」など）
const REPLY_TARGET_PATTERN = /^(知ってる|知っている|知ってます|知らない|ある|あります|ない|ないです|はい|いいえ|うん|行った|行ってない|やった|やってない)$/;

/**
 * 回答候補を出してよい行か。相手の行は、疑問詞や好み・選択を促す言い方を含むときだけ
 * （話題を出しただけの「ギターの人が」や、はい／いいえの確認「京都って行ったことある」には出さない）。
 * 本人の行は、思い出せずに詰まっているときだけ。
 */
function invitesAnswer(line) {
    const text = String(line?.text ?? '');
    if (line?.role === 'self') return RECALL_PATTERN.test(text);
    const asks = INVITE_PATTERN.test(text) || (/[？?]/.test(text) && !YES_NO_PATTERN.test(text));
    if (line?.role === 'any') return asks || RECALL_PATTERN.test(text);
    return asks;
}

/** 指摘の line が今回の発言を指し、その行の話者が判定項目の対象と一致するか。 */
function matchesSpeaker(raw, lines) {
    const line = lines[Number(raw?.line) - 1];
    if (!Number.isInteger(Number(raw?.line)) || !line) return false;
    const category = String(raw?.category ?? '').trim();
    if (category === '回答候補') {
        if (REPLY_TARGET_PATTERN.test(normalizeTerm(raw?.target).replace(/[。、！？!?]/g, ''))) return false;
        if (!invitesAnswer(line)) return false;
    }
    if (line.role === 'any') return true;
    // 本人の行の回答候補は、思い出せずに詰まっている発言のときだけ
    if (category === '回答候補' && line.role === 'self') return RECALL_PATTERN.test(String(line.text ?? ''));
    return [CATEGORY_SPEAKER[category]].flat().includes(line.role);
}

function isRecall(item) {
    return Boolean(item) && typeof item === 'object' && String(item.category ?? '').trim() === RECALL_CATEGORY;
}

function normalizeItem(raw) {
    let category = String(raw?.category ?? '').trim();
    let subcategory = String(raw?.subcategory ?? '').trim();
    if (category === '敬語') [category, subcategory] = ['警告', '敬語'];   // 旧カテゴリは警告のサブジャンルに読み替える
    if (!(SUBCATEGORIES[category] ?? []).includes(subcategory)) subcategory = '';
    const target = String(raw?.target ?? '').trim();
    const message = String(raw?.message ?? '').trim();
    if (!category || !message) return null;
    return { category, ...(subcategory ? { subcategory } : {}), ...(target ? { target } : {}), message };
}

// ========== 会話の要約（会話の状態） ==========
const TOPIC_STATUSES = ['継続中', '終了'];
const QUESTION_STATUSES = ['未回答', '本人が回答済み'];
const RESOLVABLE_CATEGORIES = new Set(['失言', '警告']);

const SUMMARY_SYSTEM_PROMPT = `会話の文字起こしを読み、会話の状態を構造化して更新する。
入力は「前回の要約」（JSON）と「新しい発言」。新しい発言の各行は「[#行番号] 話者: 発言」の形式。話者「本人」が利用者、「不明」は話者を特定できなかった行で、それ以外は会話の相手。
前回の要約を土台に、新しい発言で変わった部分だけを反映した、更新後の要約全体を返す。前回の内容で変わらないものはそのまま残す。
前回の要約の archived は、しばらく触れられずに要約から外した古い話題（サーバーが管理する）。新しい発言でその話題が再び出た場合だけ、同じ id で topics に戻す。それ以外は出力に含めない。

【出力】
- title: 会話全体を表す短いタイトル。日本語で15字以内、体言止め（例:「函館の夜景と週末の予定」）。会話の中心が変わったら付け直す。
- overview: 会話全体の要約。人が読む文章として、日本語で100字程度にまとめる。前回の overview を土台に新しい発言の内容を加えて書き直し、要約から外した話題も含めて会話の始めから今までを対象にする。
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
- resolved: 前回の要約の notified のうち、失言・警告で、新しい発言の謝罪や訂正で解消したものの target。なければ空配列。

【ルール】
- 実際に届いた発言だけを根拠にし、想像で補わない。
- notified と archived は記録用で、出力には含めない（サーバーが管理する）。
`;

const SUMMARY_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        title: { type: Type.STRING },
        overview: { type: Type.STRING },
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
    required: ['title', 'overview', 'scene', 'topics', 'terms', 'questions', 'resolved'],
    propertyOrdering: ['title', 'overview', 'scene', 'topics', 'terms', 'questions', 'resolved'],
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
        this.title = '';      // 会話全体の短いタイトル。クライアントの会話履歴に表示する
        this.overview = '';   // 会話全体の要約（人が読む日本語100字程度）。クライアントの「要約」欄に表示する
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
        this.title = clip(summary.title, 30) || this.title;
        this.overview = clip(summary.overview, 200) || this.overview;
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
    recordNotified({ category, subcategory, target, topic }) {
        const entry = { category: clip(category, 20), ...(subcategory ? { subcategory: clip(subcategory, 20) } : {}), target: clip(target, 60), topic: clip(topic, 20) };
        // 回答候補は【通知済み】に載せない（載せると、同じ人物や作品を答えにする別の質問への候補まで出なくなる）
        if (!entry.category || entry.category === '回答候補') return;
        if (RESOLVABLE_CATEGORIES.has(entry.category)) entry.resolved = false;
        this.notified.push(entry);
        if (this.notified.length > SUMMARY_LIMITS.notified) this.notified.splice(0, this.notified.length - SUMMARY_LIMITS.notified);
    }

    /** 要約 AI に渡す前回の要約（notified は解消の判定に必要な未解消の失言・警告だけ） */
    toSummaryInput() {
        return {
            title: this.title,
            overview: this.overview,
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
            sections.push(`【通知済み】 ※同じ問題・同じ流れへの再指摘はしないこと\n${this.notified.map(item => `- ${item.category}${item.subcategory ? `（${item.subcategory}）` : ''}: ${item.target}${item.topic ? `（話題 ${item.topic}）` : ''}${item.resolved ? '（解消済み）' : ''}`).join('\n')}`);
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
        // 先行判定に添える直近の発言数。少ないほど AI の最初の応答が速くなる（EARLY_RECENT_LINES で調整、既定は RECENT_LINES と同じ）
        earlyRecentLines: Number(process.env.EARLY_RECENT_LINES) || RECENT_LINES,
        // 文の途中の判定に短い指示を使う（EARLY_PROMPT=short）。測定では速くならず、用語解説・回答候補が約15％減ったため、既定は全項目の指示
        earlyShortPrompt: process.env.EARLY_PROMPT === 'short',
        lagLog: process.env.LAG_LOG === '1',      // LAG_LOG=1 で、語が聞こえてからカードが出るまでの秒数をログに出す
        selfIdentified: false,   // 本人の声が登録され、発言に「本人」ラベルが付くか
        allSpeakers: false,      // デモモード。声の登録にかかわらず、全員の発言を本人・相手の両方として判定する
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
export function buildRealtimePrompt(text, recentLines = [], summaryText = '', selfIdentified = true, { partial = false, earlier = [], recentCandidates = [], allSpeakers = false } = {}) {
    const sections = [];
    if (allSpeakers) sections.push(ALL_SPEAKERS_NOTE);
    else if (!selfIdentified) sections.push(UNIDENTIFIED_SPEAKER_NOTE);
    if (summaryText) sections.push(`（会話の要約）\n${summaryText}`);
    if (recentLines.length) sections.push(`（ここまでの会話）\n${recentLines.join('\n')}`);
    if (earlier.length) sections.push(`（すでに出した指摘）\n${earlier.join('\n')}`);
    if (recentCandidates.length) sections.push(`（最近出した回答候補）\n${recentCandidates.join('、')}`);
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
    async ask(text, recentLines = [], summaryText = '', onItem, { signal, partial = false, earlier = [], recentCandidates = [], onHead } = {}) {
        const prompt = buildRealtimePrompt(text, recentLines, summaryText, this.speakersIdentified, { partial, earlier, recentCandidates, allSpeakers: this.config.allSpeakers });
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

/** 語どうしの照合用に、表記の揺れ（全角・半角、空白、大文字・小文字）をそろえる。targetKey と同じ正規化。 */
function normalizeTerm(text) {
    return String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/(.)々/gu, '$1$1').toLowerCase();   // 「次々」と「次次」を同じ語にする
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
     * selfIdentified は本人の声が登録済みかを示す。allSpeakers を true にすると声の登録にかかわらず全話者を判定する（デモモード）。liveChannel / summaryChannel はテスト用の差し替え口。
     */
    constructor({ onAnswer, onCard, onTiming, onSummary, liveChannel, summaryChannel, ...overrides } = {}) {
        this.config = readConfig(overrides);
        this.onAnswer = onAnswer ?? (answer => sendToApi(answer, this.config.outputUrl));
        this.onSummary = onSummary;   // 要約 AI が生成した会話全体の要約（日本語100字程度の文章）をクライアントへ送る（Android の SessionResult.summary）
        this.onTiming = onTiming;   // カードが最初に出たときの判定の内訳 (id, { askStart, first, partial })。測定ツール用
        this.onCard = onCard;       // カードの追加・更新・削除（{ id, category, target, message, pending } / { id, removed: true }）
        this.history = [];          // 判定済みの直近の発言（文脈として使う。RECENT_LINES 件まで）
        this.historyEntries = [];   // 話者切替時の再構築用（{ rawSpeaker, text }、RECENT_LINES 件まで）
        this.pending = [];          // まだ Gemini に送っていない発言 { speaker, text, role }
        this.activeBatches = [];    // 判定中のバッチ { lines, done, failed, promise }（完了順に関わらず履歴の順序を保つ）
        this.live = liveChannel ?? new RealtimeChannel(this.config);
        this.summary = summaryChannel ?? new SummaryChannel(this.config);
        this.state = new ConversationState();   // 会話の要約。判定はこの時点の内容を使い、更新を待たない
        this.summaryQueue = [];     // まだ要約に反映していない発言（「[#行番号] 話者: 発言」）
        this.lineCount = 0;         // 受け取った発言の通し番号
        this.transcript = new Map(); // 行番号 → { text: 「話者: 発言」, time }。引き直し用で、セッション内のメモリにだけ置く
        this.summaryTimer = null;
        this.summaryRunning = null; // 実行中の要約（同時に1本まで）
        this.summaryAbortController = null;
        this.deliveredTargets = new Set();   // 用語解説・失言・警告で指摘済みの対象（言い回しを変えた再指摘を防ぐ）
        this.stopped = true;
        this.stopRequested = false;
        this.accepting = false;
        this.wake = null;
        this.worker = null;
        this.deliveredItems = new Set();   // 送信済みの検出（重複送信を防ぐ）
        this.earlyBySpeaker = new Map(); // 話者ラベル → { sentLength, sentAt, run }
        this.earlyRuns = new Set();   // 実行中の先行判定（文が確定しても止めず、遅れて届く用語解説・デリカシー不足も出す）
        this.earlyItems = [];      // 先行判定で出した指摘（文末の判定に「すでに出した指摘」として添える）
        this.utteranceWarnings = new Set(); // 同じ発言で重複警告を出さないための記録（utterance:category:subcategory）
        this.cardWarnKeys = new Map();      // 保留中カードの id → warnKey（取り消し時に解放するため）
        this.cardCount = 0;
        this.cards = new Map();          // id → 出したカード（保留中を含む）
        this.pendingCards = new Map();   // targetKey → 保留中カードの id（同じ語の保留中カードを2枚出さない）
        this.explanations = new Map();   // targetKey(用語解説) → { target, message, topic, aliases, source }（一度出した解説を同じ会話で再利用する）
        this.heardLog = [];              // 相手の発言が届いた時刻と本文（遅れの測定用）
        this.selfLines = [];             // 本人の確定した発言（照合用に正規化。本人が先に使った語を解説しないため）
        this.selfPartial = '';           // 本人の確定前の発言
        this.shownCandidates = new Map();
        this.shownCandidateNames = new Map();   // 表示どおりの回答候補 → 出した時刻（AI に伝える用） // 正規化した回答候補 → 出した時刻（同じ候補を続けて出さない）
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
        this.earlyBySpeaker.forEach(early => early.run?.controller.abort());
        this.earlyRuns.forEach(run => run.controller.abort());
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
                // 古くなった話題をアーカイブする
                this.state.archiveStale({
                    currentLine,
                    lineTime: line => this.transcript.get(line)?.time,
                    afterLines: this.config.archiveAfterLines,
                    afterMs: this.config.archiveAfterMs,
                });
                // 会話全体の要約（人が読む文章）をクライアントへ送信（Android の SessionResult.summary）
                if (this.state.overview || this.state.title) this.onSummary?.(this.state.overview, this.state.title);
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

    /** 本人を特定して話者ごとに判定を分けるか（デモモードでは常に分けない）。 */
    get speakersIdentified() {
        return this.config.selfIdentified && !this.config.allSpeakers;
    }

    /** 声の照合に失敗した場合などに、以降の発言で本人を特定できるかを切り替える。 */
    setSelfIdentified(value) {
        this.config.selfIdentified = Boolean(value);
    }

    /** 手動で「自分の声」を切り替えたときに、待機中・履歴・要約キュー・本人発言キャッシュの話者表記を差し替える。 */
    remapSelfSpeakers(selfLabels) {
        const set = selfLabels instanceof Set ? selfLabels : new Set(selfLabels ? [selfLabels] : []);
        this.config.selfIdentified = set.size > 0;
        const displayOf = raw => (set.has(raw) ? SELF_SPEAKER : speakerLabel(raw));
        const roleOf = raw => (set.size === 0 || this.config.allSpeakers ? 'any' : set.has(raw) ? 'self' : raw === UNKNOWN_SPEAKER ? 'unknown' : 'other');

        for (const item of this.pending) {
            const raw = item.rawSpeaker ?? item.speaker;
            item.speaker = displayOf(raw);
            item.role = roleOf(raw);
        }
        this.history = this.historyEntries.map(entry => `${displayOf(entry.rawSpeaker)}: ${entry.text}`);
        for (const entry of this.transcript.values()) {
            if (typeof entry?.rawSpeaker === 'string' && typeof entry?.content === 'string') {
                entry.text = `${displayOf(entry.rawSpeaker)}: ${entry.content}`;
            }
        }
        this.summaryQueue = this.summaryQueue.map(line => {
            const match = /^\[#(\d+)\]\s*/.exec(line);
            const entry = match && this.transcript.get(Number(match[1]));
            return entry ? `[#${match[1]}] ${entry.text}` : line;
        });
        this.selfLines = [];
        for (const entry of this.transcript.values()) {
            if (typeof entry?.rawSpeaker === 'string' && set.has(entry.rawSpeaker) && typeof entry?.content === 'string') {
                this.selfLines.push(normalizeTerm(entry.content));
            }
        }
        if (this.selfLines.length > 200) this.selfLines.splice(0, this.selfLines.length - 200);
        this.selfPartial = '';
    }

    /** 確定した文字起こしを受け取るたびに呼ぶ。 */
    onLine(speaker, text, rawSpeaker = speaker) {
        const trimmed = String(text ?? '').trim();
        if (!trimmed || !this.accepting) return;
        const raw = String(rawSpeaker ?? '');
        const label = speakerLabel(String(speaker ?? ''));
        // 文が確定した。同じ話者の実行中の先行判定は止めず、遅れて届く用語解説・デリカシー不足だけ出す（回答候補は確定後の判定に任せる）
        this.earlyRuns.forEach(run => { if (run.speaker === label) run.superseded = true; });
        this.earlyBySpeaker.delete(label);
        const role = speakerRole(String(speaker ?? ''), this.speakersIdentified);
        if (role === 'self') {
            this.selfLines.push(normalizeTerm(trimmed));
            if (this.selfLines.length > 200) this.selfLines.splice(0, this.selfLines.length - 200);
            this.selfPartial = '';
        }
        this.releaseHeld(label, trimmed, true);
        this.noteHeard(role, trimmed);
        // 同じ発言の途中結果と確定は同じ番号にする（回答候補の件数を、先行判定と確定後の判定を合わせて数えるため）
        const utterance = `${label}#${this.utteranceCounts.get(label) ?? 0}`;
        this.utteranceCounts.set(label, (this.utteranceCounts.get(label) ?? 0) + 1);
        this.pending.push({ speaker: label, rawSpeaker: raw, text: trimmed, role, utterance });
        this.summaryQueue.push(`[#${++this.lineCount}] ${label}: ${trimmed}`);
        this.transcript.set(this.lineCount, { text: `${label}: ${trimmed}`, rawSpeaker: raw, content: trimmed, time: Date.now() });
        if (this.transcript.size > MAX_TRANSCRIPT_LINES) this.transcript.delete(this.transcript.keys().next().value);
        this.wake?.();
    }

    get judging() {
        return this.activeBatches.flatMap(batch => batch.lines);
    }

    /**
     * 判定に添える直近の会話。判定が済んだ履歴に加え、判定中の発言（必要なら順番待ちも含む）を含める。
     */
    contextLines(limit, { includePending = false } = {}) {
        const format = line => `${line.speaker}: ${line.text}`;
        const active = this.activeBatches.filter(batch => !batch.failed).flatMap(batch => batch.lines.map(format));
        const pending = includePending ? this.pending.map(format) : [];
        return [...this.history, ...active, ...pending].slice(-limit);
    }

    /**
     * 先行判定に添える直近の会話。判定が済んだ履歴に加え、判定中・順番待ちの確定済みの発言も含める
     * （含めないと、「知ってる？」「知ってるよ」の直後の「どんなところが好き？」で、何の話か分からなくなる）。
     */
    earlyContext() {
        return this.contextLines(this.config.earlyRecentLines, { includePending: true });
    }

    takeEarlyItems(lines) {
        if (!this.earlyItems.length) return [];
        const utterances = new Set(lines.map(line => line.utterance).filter(Boolean));
        const matched = [];
        const remaining = [];
        for (const item of this.earlyItems) {
            if (typeof item === 'string') {
                matched.push(item);
            } else if (!item.utterance || utterances.has(item.utterance)) {
                matched.push(item.text);
            } else {
                remaining.push(item);
            }
        }
        this.earlyItems = remaining;
        return matched;
    }

    flushCompletedHistory() {
        while (this.activeBatches.length && (this.activeBatches[0].done || this.activeBatches[0].failed)) {
            const finished = this.activeBatches.shift();
            if (finished.done && !finished.failed) {
                this.history.push(...finished.lines.map(line => `${line.speaker}: ${line.text}`));
                this.historyEntries.push(...finished.lines.map(line => ({ rawSpeaker: line.rawSpeaker ?? line.speaker, text: line.text })));
            }
        }
        if (this.history.length > RECENT_LINES) this.history.splice(0, this.history.length - RECENT_LINES);
        if (this.historyEntries.length > RECENT_LINES) this.historyEntries.splice(0, this.historyEntries.length - RECENT_LINES);
    }

    /**
     * 文の途中（暫定の文字起こし）を受け取るたびに呼ぶ。text は話し始めからの文全体。
     * 一定量増えたときだけ、相手は用語解説・回答候補、本人はデリカシー不足（詰まっているときは回答候補）を先に判定する。要約や履歴には入れない。
     */
    onPartial(speaker, text) {
        const trimmed = String(text ?? '').trim();
        const raw = String(speaker ?? '');
        if (!this.accepting || this.retryBlocked || !raw || trimmed.length < EARLY_MIN_CHARS) return;
        const role = speakerRole(raw, this.speakersIdentified);
        if (role === 'self') this.selfPartial = normalizeTerm(trimmed);
        const label = speakerLabel(raw);
        this.releaseHeld(label, trimmed, false);
        this.noteHeard(role, trimmed);
        if (role !== 'other' && role !== 'any' && role !== 'self') return;
        const utterance = `${label}#${this.utteranceCounts.get(label) ?? 0}`;
        const isRecall = role === 'self' && RECALL_PATTERN.test(trimmed);
        const selfDelicacyOnly = role === 'self' && !isRecall;
        if (selfDelicacyOnly && this.utteranceWarnings.has(`${utterance}:警告:デリカシー不足`)) return;
        const minChars = selfDelicacyOnly ? EARLY_SELF_MIN_CHARS : EARLY_MIN_CHARS;
        const minGrowth = selfDelicacyOnly ? EARLY_SELF_MIN_GROWTH : EARLY_MIN_GROWTH;
        const intervalMs = selfDelicacyOnly ? EARLY_SELF_INTERVAL_MS : EARLY_INTERVAL_MS;
        if (trimmed.length < minChars) return;

        let early = this.earlyBySpeaker.get(label);
        if (!early) {
            early = { sentLength: 0, sentAt: 0, run: null };
            this.earlyBySpeaker.set(label, early);
        }
        const inflight = [...this.earlyRuns].filter(run => !run.superseded && run.speaker === label).length;
        if (inflight >= EARLY_MAX_INFLIGHT) return;
        if (trimmed.length < early.sentLength) early.sentLength = trimmed.length;   // 認識が修正されて短くなった
        const now = Date.now();
        if (trimmed.length - early.sentLength < minGrowth || now - early.sentAt < intervalMs) return;

        const controller = new AbortController();
        const run = { controller, superseded: false, speaker: label };
        early.run = run;
        this.earlyRuns.add(run);
        early.sentLength = trimmed.length;
        early.sentAt = now;
        const lines = [{ speaker: label, text: trimmed, role, utterance }];
        // 文が確定した後（superseded）は、回答候補は確定後の判定に任せる。警告はデリカシー不足のみ通す
        const accept = (category, subcategory = '') => {
            if (controller.signal.aborted) return false;
            if (category === '用語解説') return true;
            if (category === '回答候補') return !run.superseded;
            if (category === '警告' && subcategory === 'デリカシー不足') return true;
            return false;
        };
        const cards = this.cardTracker(lines, accept, { tail: trimmed, speaker: label, active: () => !controller.signal.aborted && this.earlyRuns.has(run) });
        Promise.resolve()
            .then(() => this.live.ask(`[1] ${label}: ${trimmed}`, this.earlyContext(), this.state.toPromptText(), item => {
                if (!item || typeof item !== 'object' || !accept(item.category, item.subcategory)) {
                    cards.drop(item);
                    return;
                }
                const delivered = cards.onItem(item);
                if (delivered) {
                    this.earlyItems.push({ utterance: lines[0].utterance, text: delivered });
                    if (this.earlyItems.length > 30) this.earlyItems.splice(0, this.earlyItems.length - 30);
                }
            }, { signal: controller.signal, partial: true, recentCandidates: this.recentCandidates(), onHead: cards.onHead }))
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
                let category = String(head?.category ?? '').trim();
                let subcategory = String(head?.subcategory ?? '').trim();
                if (category === '敬語') [category, subcategory] = ['警告', '敬語'];
                if (!(SUBCATEGORIES[category] ?? []).includes(subcategory)) subcategory = '';
                const target = String(head?.target ?? '').trim();
                if (!target || !FEEDBACK_CATEGORIES.includes(category) || !accept(category, subcategory) || !matchesSpeaker({ ...head, category }, lines)) return;
                // 途中結果の末尾にある語は、言いかけ（「ブラッククロー」）かもしれないので、次の文字起こしを見てから出す
                // AI が言いかけを完全な語に補った（heard が末尾の言いかけ、target がその続き）ときは待たずに出す
                if (!released && category === '用語解説' && endsWithWord(tail, target)) {
                    const entry = { head, item: null, word: normalizeTerm(target), speaker, replay: () => replay(entry) };
                    held.set(head.index, entry);
                    this.heldTerms.add(entry);
                    return;
                }
                const key = targetKey(category, target);
                if (category !== '回答候補' && this.deliveredTargets.has(key)) return;
                if (this.isRedundant(category, target)) return;
                if (category === '回答候補' && inQuestion(head, lines, target)) {
                    skipped.add(head.index);
                    return;
                }
                const utterance = lines[Number(head.line) - 1]?.utterance ?? '';
                const warnKey = utterance && (category === '警告' || category === '失言') ? `${utterance}:${category}:${subcategory}` : '';
                if (warnKey && this.utteranceWarnings.has(warnKey)) return;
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
                if (warnKey) {
                    this.utteranceWarnings.add(warnKey);
                    if (this.utteranceWarnings.size > 200) this.utteranceWarnings.delete(this.utteranceWarnings.values().next().value);
                    this.cardWarnKeys.set(id, warnKey);
                }
                this.emitCard({ id, category, ...(subcategory ? { subcategory } : {}), target, message: '', pending: true, heard: String(head.heard ?? '').trim() }, head.timing && { ...head.timing, lineText: lines[Number(head.line) - 1]?.text });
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

    /** 少し前に出した回答候補（同じ候補は再表示しないので、AI に別の候補を選ばせる）。 */
    recentCandidates() {
        const now = Date.now();
        for (const [name, at] of this.shownCandidateNames) if (now - at >= CANDIDATE_REPEAT_MS) this.shownCandidateNames.delete(name);
        return [...this.shownCandidateNames.keys()];
    }

    nextCardId() {
        return `c${++this.cardCount}`;
    }

    /** カードを記録して onCard へ渡す。 */
    emitCard(card, timing) {
        const previous = this.cards.get(card.id);
        this.cards.set(card.id, { ...card, at: previous?.at ?? Date.now() });
        this.logLag(card, previous, timing);
        if (timing && !previous) this.onTiming?.(card.id, { ...timing, heard: card.heard });   // 最初に出たときの判定の内訳（測定ツール用）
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
        const warnKey = this.cardWarnKeys.get(id);
        if (warnKey) {
            this.cardWarnKeys.delete(id);
            this.utteranceWarnings.delete(warnKey);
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

    /** 発言（途中結果を含む）が届いた時刻を残す。遅れの測定に使う。 */
    noteHeard(role, text) {
        if (!this.config.lagLog || role === 'unknown') return;
        this.heardLog.push({ at: Date.now(), role, text });
        if (this.heardLog.length > 200) this.heardLog.splice(0, this.heardLog.length - 200);
    }

    /** LAG_LOG=1 のとき、語が初めて聞こえてからカードが出る（保留中・完成）までの秒数をログに出す。 */
    logLag(card, previous, timing) {
        if (!this.config.lagLog || !card.target) return;
        const state = card.pending ? '保留' : previous ? '完成' : '完成(先出しなし)';
        const keys = [card.heard, card.target].filter(Boolean);
        const isSelfFeedback = card.category === '警告' || card.category === '失言';
        const logs = this.heardLog.filter(entry => entry.role === 'any' || (isSelfFeedback ? entry.role === 'self' : entry.role === 'other'));
        // 回答候補は、答えの語が会話の前の方に出ていることがあるので、質問の行（判定に使った本文）が届いた時刻から測る
        const question = card.category === '回答候補' && timing?.lineText ? normalizeTerm(timing.lineText) : '';
        const first = question
            ? logs.find(entry => normalizeTerm(entry.text) === question) ?? logs.find(entry => question.startsWith(normalizeTerm(entry.text)) && entry.text)
            : logs.find(entry => keys.some(key => entry.text.includes(key)))
                ?? (isSelfFeedback && timing?.lineText ? logs.find(entry => normalizeTerm(entry.text) === normalizeTerm(timing.lineText)) : undefined);
        const now = Date.now();
        const lag = first ? `${((now - first.at) / 1000).toFixed(2)}s` : '?';
        // 内訳: 語が聞こえてから AI に送るまで ＋ 送ってから target が届くまで（うち最初の応答まで）
        const parts = timing && first && !previous
            ? `（送るまで ${((timing.askStart - first.at) / 1000).toFixed(2)}s ＋ AI ${((now - timing.askStart) / 1000).toFixed(2)}s、最初の応答 ${(timing.first / 1000).toFixed(2)}s${timing.partial ? '、途中' : '、確定'}）`
            : '';
        console.log(`[遅れ] ${lag} ${state} ${card.category}:${card.target}${parts}`);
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
        // 用語解説・失言・警告は、同じ対象への言い回し違いの再指摘も出さない（回答候補は別の質問で同じ候補があり得るため除く）
        const target = structured?.target ? targetKey(structured.category, structured.target) : null;
        if (target && structured.category !== '回答候補' && this.deliveredTargets.has(target)) return null;
        if (structured?.target && this.isRedundant(structured.category, structured.target)) return null;
        const utterance = lines?.[Number(item?.line) - 1]?.utterance ?? '';
        const warnKey = structured && utterance && (structured.category === '警告' || structured.category === '失言')
            ? `${utterance}:${structured.category}:${structured.subcategory ?? ''}`
            : '';
        if (warnKey && this.utteranceWarnings.has(warnKey) && (!id || this.cardWarnKeys.get(id) !== warnKey)) return null;
        if (structured?.category === '回答候補') {
            if (structured.target) this.shownCandidates.set(normalizeTerm(structured.target), Date.now());
            const now = Date.now();
            const linesInMsg = structured.message.includes('\n')
                ? structured.message.split(/\r?\n/).map(line => line.split(/[:：]/, 1)[0].trim()).filter(Boolean)
                : [];
            const names = linesInMsg.length ? linesInMsg : (structured.target ? [structured.target] : []);
            for (const name of names) this.shownCandidateNames.set(name, now);
        }
        this.deliveredItems.add(rawKey);
        if (target) this.deliveredTargets.add(target);
        if (warnKey) {
            this.utteranceWarnings.add(warnKey);
            if (this.utteranceWarnings.size > 200) this.utteranceWarnings.delete(this.utteranceWarnings.values().next().value);
        }
        if (id) this.cardWarnKeys.delete(id);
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
            this.emitCard({ id: cardId, ...outStructured, pending: false, heard: String(item.heard ?? '').trim() }, item.timing && { ...item.timing, lineText: lines[Number(item.line) - 1]?.text });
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

    async judgeBatch(batch, recentLines, earlier) {
        const { lines } = batch;
        const text = lines.map((line, index) => `[${index + 1}] ${line.speaker}: ${line.text}`).join('\n');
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
        try {
            while (attempt < MAX_SEND_ATTEMPTS && !this.stopRequested) {
                attempt++;
                cards = this.cardTracker(lines);
                try {
                    recallId = null;
                    answer = await this.live.ask(text, recentLines, this.state.toPromptText(), item => {
                        if (takeRecall(item)) return;
                        delivered = true;
                        cards.onItem(item);
                    }, { earlier, recentCandidates: this.recentCandidates(), onHead: cards.onHead });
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
                batch.failed = true;
                this.pending.unshift(...lines);
                if (!this.stopRequested) {
                    this.retryBlocked = true;
                    console.error(`[Gemini送信保留] ${lines.length}件の発話を保持しました。${errorMessage(failure)}`);
                }
                return;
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

            batch.done = true;
        } finally {
            this.flushCompletedHistory();
            this.wake?.();
        }
    }

    async runWorker() {
        try {
            while (true) {
                const inflight = this.activeBatches.filter(batch => !batch.done && !batch.failed).length;
                const canDispatch = !this.stopRequested && this.pending.length > 0 && !this.retryBlocked && inflight < MAX_FINAL_INFLIGHT;
                if (!canDispatch) {
                    if (this.stopRequested && inflight === 0) break;
                    await new Promise(resolve => { this.wake = resolve; });
                    this.wake = null;
                    continue;
                }

                const lines = this.pending.splice(0);     // 待っている間にたまった発言は、まとめて送る
                const recentLines = this.contextLines(RECENT_LINES);
                const earlier = this.takeEarlyItems(lines);   // 文の途中ですでに出した指摘
                const batch = { lines, done: false, failed: false, promise: null };
                this.activeBatches.push(batch);
                batch.promise = this.judgeBatch(batch, recentLines, earlier);
            }
            await Promise.all(this.activeBatches.map(batch => batch.promise));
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


