// llm.mjs — Relay が使う Gemini SDK の2つの呼び出し(generateContent / generateContentStream)を OpenAI で代替する。
// LLM_PROVIDER=openai のときだけ使う（既定は gemini）。OpenAI の Fast mode（service_tier）とキャッシュされた入力トークンのログに対応する。
// .env は import 後に読み込まれることがあるため、使う時点で読む
export const useOpenAI = () => {
    const provider = (process.env.LLM_PROVIDER || 'gemini').trim().toLowerCase();
    if (!['gemini', 'openai'].includes(provider)) throw new Error(`LLM_PROVIDER は gemini / openai のどちらかです: ${provider}`);
    return provider === 'openai';
};
// 使用トークン（キャッシュされた入力トークンを含む）。LLM_LOG_USAGE=1 で1回ごとにログへ出す。usageSink.fn でも受け取れる
export const usageSink = { fn: null };
function reportUsage(usage, model) {
    if (!usage) return;
    const info = {
        model,
        prompt: usage.prompt_tokens,
        cached: usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0,
        completion: usage.completion_tokens,
        total: usage.total_tokens,
    };
    usageSink.fn?.(info);
    if (process.env.LLM_LOG_USAGE === '1') console.log(`[AI使用] ${model} 入力 ${info.prompt}（キャッシュ ${info.cached}）出力 ${info.completion}`);
}
export const openAIModel = () => process.env.OPENAI_MODEL?.trim() || 'gpt-6-luna';
export const openAISummaryModel = () => process.env.OPENAI_SUMMARY_MODEL?.trim() || openAIModel();

/** Gemini の responseSchema を OpenAI の strict な JSON Schema に変換する。 */
export function toJsonSchema(schema) {
    const type = String(schema.type).toLowerCase();
    if (type === 'object') {
        const properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, toJsonSchema(value)]));
        return { type, properties, required: Object.keys(properties), additionalProperties: false };
    }
    if (type === 'array') {
        return { type, items: toJsonSchema(schema.items), ...(schema.maxItems ? { maxItems: Number(schema.maxItems) } : {}) };
    }
    return schema.enum ? { type, enum: schema.enum } : { type };
}

async function request({ model, contents, config }, stream) {
    const key = process.env.OPENAI_API_KEY?.trim();
    const tier = (process.env.OPENAI_SERVICE_TIER || 'priority').trim().toLowerCase();
    const schema = config.responseSchema ? toJsonSchema(config.responseSchema) : null;   // 無ければ自由な文章で返す（接続確認）
    // OpenAI はルートに配列を置けないため {"items": [...]} で包み、受け取った後に外す
    const wrapped = schema?.type === 'array';
    const root = wrapped ? { type: 'object', properties: { items: schema }, required: ['items'], additionalProperties: false } : schema;
    const effort = process.env.OPENAI_REASONING_EFFORT || (model.startsWith('gpt-6') ? 'none' : '');
    const response = await fetch(`${process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        signal: config.abortSignal,
        body: JSON.stringify({
            model,
            stream,
            ...(stream ? { stream_options: { include_usage: true } } : {}),
            // OpenAI の Fast mode（旧 priority processing）。OPENAI_SERVICE_TIER=standard で通常処理に戻せる
            ...(tier !== 'standard' ? { service_tier: tier } : {}),
            ...(effort ? { reasoning_effort: effort } : {}),
            messages: [
                { role: 'system', content: config.systemInstruction },
                { role: 'user', content: contents[0].parts[0].text },
            ],
            ...(root ? { response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema: root } } } : {}),
        }),
    });
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        // status を付けると Relay 側が再試行の要否を判断できる
        throw Object.assign(new Error(`OpenAI HTTP ${response.status}: ${body.error?.message ?? ''}`), { status: response.status });
    }
    return { response, wrapped, model };
}

async function* deltas(response, model) {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const bytes of response.body) {
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') return;
            const event = JSON.parse(data);
            if (event.usage) reportUsage(event.usage, model);
            if (event.error) throw new Error(`OpenAI: ${event.error.message}`);
            const delta = event.choices?.[0]?.delta?.content;
            if (delta) yield delta;
        }
    }
    throw new Error('OpenAI の応答が途中で切れました');
}

/** {"items":[...]} の外側を取り除きながら、届いた分から流す。 */
async function* unwrap(source) {
    let head = '';
    let started = false;
    let held = '';   // 末尾の "}" を落とすために少し残す
    for await (const delta of source) {
        let text = delta;
        if (!started) {
            head += delta;
            const start = head.indexOf('[');
            if (start < 0) continue;
            started = true;
            text = head.slice(start);
        }
        held += text;
        if (held.length > 8) {
            yield { text: held.slice(0, -8) };
            held = held.slice(-8);
        }
    }
    yield { text: held.replace(/\}\s*$/, '') };
}

export const openaiModels = {
    async generateContentStream(params) {
        const { response, wrapped, model } = await request(params, true);
        if (wrapped) return unwrap(deltas(response, model));
        return (async function* () { for await (const text of deltas(response, model)) yield { text }; })();
    },
    async generateContent(params) {
        const { response, wrapped } = await request(params, false);
        const body = await response.json();
        reportUsage(body.usage, params.model);
        const message = body.choices?.[0]?.message;
        if (!message?.content) throw new Error(`OpenAI が回答しませんでした: ${message?.refusal ?? '空の応答'}`);
        return { text: wrapped ? JSON.stringify(JSON.parse(message.content).items ?? []) : message.content };
    },
};
