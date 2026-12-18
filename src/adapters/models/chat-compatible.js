import { makeReviewRequest, parseReviewText } from './gemini/review.js';
import { MODELS } from './gemini/config.js';
import { primaryAssessment } from './gemini/providers.js';
import { assessmentTask } from '../../domain/point-comparison.js';

export const STAGES = ['decision', 'review', 'carbon'];
export const STAGE_NAMES = { decision: '快判', review: '独立复核', carbon: '终审' };
export const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
export const OPENROUTER_PRESET = Object.freeze({
  name: 'OpenRouter',
  base: OPENROUTER_BASE,
  models: Object.freeze({
    decision: 'google/gemini-2.5-flash',
    review: 'google/gemini-2.5-pro',
    carbon: 'google/gemini-2.5-pro',
  }),
});
export const OPENROUTER_SUGGESTED_MODELS = Object.freeze([
  'google/gemini-2.5-flash',
  'google/gemini-2.5-pro',
  'openai/gpt-4.1-mini',
  'openai/gpt-4.1',
  'openai/gpt-4o',
  'anthropic/claude-sonnet-4',
  'qwen/qwen2.5-vl-72b-instruct',
]);
export const DEEPSEEK_BASE = 'https://api.deepseek.com/v1';
export const DEEPSEEK_PRESET = Object.freeze({
  name: 'DeepSeek',
  base: DEEPSEEK_BASE,
  models: Object.freeze({
    decision: 'deepseek-flash',
    review: 'deepseek-flash',
    carbon: 'deepseek-flash',
  }),
});
export const DEEPSEEK_SUGGESTED_MODELS = Object.freeze([
  'deepseek-flash',
  'deepseek-v4-pro',
  'deepseek-chat',
  'deepseek-reasoner',
]);

export function normalizeBase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('请填写完整的 HTTPS API 基础地址');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname.includes('*')
  )
    throw new Error('API 基础地址须为 HTTPS，且只能包含主机、端口和路径');
  const base = url.href.replace(/\/+$/, '');
  if (base.endsWith('/chat/completions'))
    throw new Error('请填写基础地址，去掉末尾的 /chat/completions');
  return base;
}

export function isOpenRouterBase(base) {
  try {
    return new URL(normalizeBase(base)).hostname === 'openrouter.ai';
  } catch {
    return false;
  }
}

export function isDeepSeekBase(base) {
  try {
    return new URL(normalizeBase(base)).hostname === 'api.deepseek.com';
  } catch {
    return false;
  }
}

export function isDeepSeekVisionModel(model) {
  return /^deepseek-(?:flash|v4-flash-vision(?:-[\w.-]+)?)(?:-[\w.-]+)?$/i.test(
    String(model || '').trim(),
  );
}

export function isDeepSeekTextOnlyModel(model) {
  return /^deepseek-(?:v4-pro|chat|reasoner)(?:-[\w.-]+)?$/i.test(String(model || '').trim());
}

export function stripUnsupportedChatParams(body, errorMessage) {
  const next = { ...body };
  let changed = false;
  if (
    Object.hasOwn(next, 'response_format') &&
    /response_format|json_object|structured\s+output/i.test(errorMessage)
  ) {
    delete next.response_format;
    changed = true;
  }
  if (
    (Object.hasOwn(next, 'reasoning_effort') || Object.hasOwn(next, 'thinking')) &&
    /reasoning_effort|thinking/i.test(errorMessage)
  ) {
    delete next.reasoning_effort;
    delete next.thinking;
    changed = true;
  }
  return changed ? next : null;
}

export function validateProfile({ name, base, models }) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100)
    throw new Error('请填写供应商名称（最多 100 字）');
  const selected = {};
  for (const stage of STAGES) {
    const id = models?.[stage]?.trim();
    if (!id || id.length > 200 || /\s/.test(id))
      throw new Error('请填写有效的' + STAGE_NAMES[stage] + '模型 ID');
    selected[stage] = id;
  }
  return { name: name.trim(), base: normalizeBase(base), models: selected };
}

function chatApiError(status, payload, label, secrets = []) {
  const err = payload?.error;
  const code =
    typeof err?.code === 'string' || typeof err?.code === 'number' ? String(err.code) : '';
  const type = typeof err?.type === 'string' ? err.type : '';
  const providerName =
    typeof err?.metadata?.provider_name === 'string' ? err.metadata.provider_name : '';
  let message = typeof err?.message === 'string' ? err.message : '';
  for (const secret of secrets) {
    if (!secret) continue;
    message = message.replaceAll(secret, '[已隐藏密钥]');
    const trimmed = typeof secret === 'string' ? secret.trim() : '';
    if (trimmed) message = message.replaceAll(trimmed, '[已隐藏密钥]');
  }
  message = message
    .replace(
      /(?:AIza[\w-]+|AQ\.[\w.-]+|sk-or-v1-[\w-]+|sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/gi,
      '[已隐藏密钥]',
    )
    .replace(/https?:\/\/\S+/g, '[网址]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 600);
  const fallback = {
    400: '请求参数、图片输入或 JSON 格式不被接受',
    401: 'API Key 无效或未授权',
    402: '账户余额不足或需要充值',
    403: '权限或地区受限',
    404: '模型或接口不可用',
    429: '请求频率或配额受限',
  };
  const parts = [providerName, code !== String(status) ? code : '', type, message].filter(Boolean);
  return Object.assign(
    new Error(
      `${label}请求失败（HTTP ${status}）：${parts.join(' · ') || fallback[status] || '服务暂不可用'}`,
    ),
    { status },
  );
}

function extractMessageText(message) {
  const raw = message?.content;
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  const withoutThink = text.replace(/^\s*<think>[\s\S]*?<\/think>/i, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(withoutThink);
  const candidate = fenced ? fenced[1].trim() : withoutThink;
  if (!candidate.startsWith('{')) {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = candidate.slice(firstBrace, lastBrace + 1);
      try {
        JSON.parse(slice);
        return slice;
      } catch {}
    }
  }
  return candidate;
}

async function send(
  base,
  path,
  key,
  { body, signal, timeoutMs = 30000, fetcher = fetch, label = '供应商' } = {},
) {
  const token = key?.trim();
  if (!token) throw new Error('请在设置中填写此供应商的 API Key');
  const normalizedBase = normalizeBase(base);
  const openRouter = isOpenRouterBase(normalizedBase);
  const deadline = AbortSignal.timeout(timeoutMs);
  const response = await fetcher(normalizedBase + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      ...(openRouter && { 'X-Title': 'DeepThought' }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    credentials: 'omit',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    throw chatApiError(response.status, payload, label, [token]);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`${label}返回了非 JSON 响应，请检查基础地址`);
  }
  if (data?.error) {
    throw chatApiError(data.error.code || response.status || 200, data, label, [token]);
  }
  return data;
}

export async function listModels(base, key, fetcher) {
  const result = await send(base, '/models', key, { fetcher, label: '模型列表' });
  if (!Array.isArray(result?.data)) throw new Error('此接口没有返回模型列表，可手动输入模型 ID');
  const extractIds = (items) =>
    [
      ...new Set(
        items
          .map((item) => item?.id)
          .filter((id) => typeof id === 'string' && id.length && id.length <= 200),
      ),
    ].sort();
  if (isOpenRouterBase(base)) {
    const visionItems = result.data.filter(
      (item) =>
        item?.architecture?.input_modalities?.includes('image') ||
        /\bimage\b/i.test(String(item?.architecture?.modality || '')),
    );
    const visionIds = extractIds(visionItems);
    if (visionIds.length) return visionIds;
  }
  return extractIds(result.data);
}

export async function checkSingleChatModel({
  base,
  stage,
  model,
  name = '',
  key,
  fetcher = fetch,
}) {
  const prefix = name
    ? `${STAGE_NAMES[stage]} · ${name} · ${model}`
    : `${STAGE_NAMES[stage]} · ${model}`;
  try {
    const deepSeek = isDeepSeekBase(base);
    const body = {
      model,
      max_tokens: deepSeek ? 64 : 32,
      ...(deepSeek && isDeepSeekVisionModel(model) && { thinking: { type: 'disabled' } }),
      messages: [{ role: 'user', content: 'Reply OK.' }],
    };
    let data;
    try {
      data = await send(base, '/chat/completions', key, {
        fetcher,
        label: STAGE_NAMES[stage],
        body,
      });
    } catch (err) {
      const fallbackBody =
        err?.status === 400 && body.thinking ? stripUnsupportedChatParams(body, err.message) : null;
      if (!fallbackBody) throw err;
      data = await send(base, '/chat/completions', key, {
        fetcher,
        label: STAGE_NAMES[stage],
        body: fallbackBody,
      });
    }
    const message = data.choices?.[0]?.message;
    const reply = extractMessageText(message) || String(message?.reasoning_content || '').trim();
    if (!reply) throw new Error('未收到回复');
    return `${prefix}：文本连接成功`;
  } catch (error) {
    return `${prefix}：${error.message}`;
  }
}

export async function checkChatModels(profile, key, fetcher) {
  return Promise.all(
    STAGES.map((stage) =>
      checkSingleChatModel({
        base: profile.base,
        stage,
        model: profile.models[stage],
        key,
        fetcher,
      }),
    ),
  );
}

export function createChatStageProvider({ task, stage, base, model, fetcher = fetch }) {
  if (!STAGES.includes(stage)) throw new Error(`未知模型阶段：${stage}`);
  const normalizedBase = normalizeBase(base);
  const modelId = typeof model === 'string' ? model.trim() : '';
  if (!modelId || modelId.length > 200 || /\s/.test(modelId)) {
    throw new Error('请填写有效的' + STAGE_NAMES[stage] + '模型 ID');
  }
  return {
    id: modelId,
    async grade(image, settings, key, signal, precedents = []) {
      const started = performance.now();
      const finalReview = stage === 'carbon';
      const stagePrecedents = finalReview ? precedents : [];
      const request = makeReviewRequest(task, image, settings, {
        problemReview: finalReview,
        precedents: stagePrecedents,
        primary: stage === 'decision',
      });
      const system =
        request.systemInstruction.parts[0].text.replace(
          '你是Carbon最终终审员',
          '你是独立最终终审员',
        ) +
        '\n返回一个 JSON 对象。字段、类型与枚举必须符合以下定义：\n' +
        JSON.stringify(request.generationConfig.responseSchema);
      const deepSeek = isDeepSeekBase(normalizedBase);
      const deepSeekVision = deepSeek && isDeepSeekVisionModel(modelId);
      const body = {
        model: modelId,
        max_tokens: deepSeek ? (finalReview ? 16384 : 8192) : 4096,
        ...(deepSeekVision && { reasoning_effort: finalReview ? 'high' : 'low' }),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: request.contents[0].parts.map((part) =>
              part.inlineData
                ? {
                    type: 'image_url',
                    image_url: {
                      url: 'data:image/png;base64,' + part.inlineData.data,
                      ...(deepSeek && { detail: 'high' }),
                    },
                  }
                : { type: 'text', text: part.text },
            ),
          },
        ],
      };
      let data;
      try {
        data = await send(normalizedBase, '/chat/completions', key, {
          body,
          signal,
          fetcher,
          label: STAGE_NAMES[stage],
          timeoutMs: Math.max(MODELS[stage].timeoutMs, MODELS.review.timeoutMs),
        });
      } catch (err) {
        const fallbackBody =
          err?.status === 400 && !signal?.aborted
            ? stripUnsupportedChatParams(body, err.message)
            : null;
        if (!fallbackBody) throw err;
        data = await send(normalizedBase, '/chat/completions', key, {
          body: fallbackBody,
          signal,
          fetcher,
          label: STAGE_NAMES[stage],
          timeoutMs: Math.max(MODELS[stage].timeoutMs, MODELS.review.timeoutMs),
        });
      }
      const choice = data?.choices?.[0];
      const text = extractMessageText(choice?.message);
      if (choice?.finish_reason === 'length')
        throw new Error(STAGE_NAMES[stage] + '未完整返回评分结果（输出被长度截断）');
      if (choice?.finish_reason !== 'stop' || !text)
        throw new Error(STAGE_NAMES[stage] + '未完整返回评分结果');
      const result = parseReviewText(
        assessmentTask(task, settings),
        text,
        modelId,
        finalReview,
        data.usage || null,
        stagePrecedents,
      );
      // A generative primary supplies a self-assessment. Only readable and sufficient
      // evidence can produce a direct score, just as in independent review.
      if (stage === 'decision') return primaryAssessment(result, started);
      return { ...result, elapsedMs: Math.round(performance.now() - started) };
    },
  };
}

export function createChatProviders({ task, profile, fetcher = fetch }) {
  const { base, models } = validateProfile(profile);
  return Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      createChatStageProvider({ task, stage, base, model: models[stage], fetcher }),
    ]),
  );
}
