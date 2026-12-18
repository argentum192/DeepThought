import {
  MODELS,
  MODELS_BASE,
  isDecisionsModel,
  normalizeGoogleModelId,
  supportsThinkingLevel,
} from './gemini/config.js';
import { postJson } from './gemini/transport.js';
import { apiError } from './gemini/errors.js';
import {
  isDeepSeekBase,
  isDeepSeekVisionModel,
  isOpenRouterBase,
  normalizeBase,
  stripUnsupportedChatParams,
} from './chat-compatible.js';
import { normalizeReferenceFiles } from '../../domain/reference-files.js';

const SYSTEM_PROMPT = [
  '你是资深学科命题与阅卷组长。任务：根据教师提供的题目图片、生成要求或参考文件，撰写严谨、可直接用于自动化辅助阅卷的“标准答案与评分细则”。',
  '核心要求：',
  '1. 若提供了题目或作答原图，严禁盲从图内学生的手写作答，必须独立依据学科规范求解出真正正确的标准答案。',
  '2. 若教师提供了“生成要求”，必须严格遵守指定的评分口径、给分/扣分规则、格式要求或教材规范。',
  '3. 若教师上传了“参考文件”（如官方参考答案、评分标准、PDF、Word 文档或文本），请主动在参考文件中定位与目标题号及题干对应的内容，作为权威依据整理细则。',
  '4. rubric（评分细则）需写清：标准答案、总分及各得分点的分值拆解（各点分值之和等于题目满分）、常见等价写法与容错规定、明确扣分或直接判 0 分的条件，以及白卷判 0 分、字迹模糊或裁切影响得分时选 review 的原则。语言精炼直接。',
  '5. scoringPoints 列出 1 至 6 个核心得分点，每个含简短 label（<=12字）与清晰判据 instruction。',
  '6. 若图内或参考文件中有明确分值，填入 inferredMaxScore；未标明则与教师设定满分一致。只返回严格 JSON。',
].join('\n');

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    inferredMaxScore: { type: 'NUMBER' },
    standardAnswer: { type: 'STRING' },
    rubric: { type: 'STRING' },
    scoringPoints: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          label: { type: 'STRING' },
          instruction: { type: 'STRING' },
        },
        required: ['label', 'instruction'],
      },
    },
  },
  required: ['title', 'standardAnswer', 'rubric', 'scoringPoints'],
};

function parseDataUrl(image, label) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image || '');
  if (!m) throw new Error(`${label}格式无效`);
  return { mimeType: m[1], data: m[2] };
}

function extractChatText(message) {
  const raw = message?.content;
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (Array.isArray(raw)) {
    text = raw
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return text.replace(/^\s*<think>[\s\S]*?<\/think>/i, '').trim();
}

export function parseGeneratedRubric(rawText, fallbackMaxScore = 3) {
  let cleaned = String(rawText || '').trim();
  const fence = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\s*```$/i.exec(cleaned);
  if (fence) cleaned = fence[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('模型返回的评分细则 JSON 格式无效');
  }

  const rubric = String(parsed?.rubric || '').trim();
  const standardAnswer = String(parsed?.standardAnswer || '').trim();
  if (!rubric && !standardAnswer) {
    throw new Error('模型未生成有效的标准答案或评分细则');
  }

  const combinedRubric =
    rubric ||
    `标准答案：${standardAnswer}。按标准答案与步骤评分，清楚白卷判 0 分，关键字迹模糊或裁切影响得分选择 review。`;

  const rawScore = Number(parsed?.inferredMaxScore);
  const inferredMaxScore =
    Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 50
      ? Math.round(rawScore * 2) / 2
      : Number(fallbackMaxScore) || 3;

  const rawPoints = Array.isArray(parsed?.scoringPoints) ? parsed.scoringPoints : [];
  const scoringPoints = rawPoints
    .filter((p) => p && typeof p.label === 'string' && p.label.trim())
    .slice(0, 6)
    .map((p, idx) => ({
      id: `pt_${idx + 1}`,
      label: p.label.trim().slice(0, 24),
      instruction:
        typeof p.instruction === 'string' && p.instruction.trim()
          ? p.instruction.trim().slice(0, 160)
          : `按评分细则，“${p.label.trim()}”这一得分点是否得分？`,
    }));

  return {
    title: String(parsed?.title || '')
      .trim()
      .slice(0, 60),
    inferredMaxScore,
    standardAnswer: standardAnswer.slice(0, 1200),
    rubric: combinedRubric.slice(0, 4000),
    scoringPoints,
  };
}

function appendReferencePartsGoogle(parts, refs) {
  refs.forEach((ref, idx) => {
    const num = idx + 1;
    if (ref.kind === 'image') {
      parts.push({ text: `【教师参考文件 ${num}：${ref.name}（图片）】` });
      parts.push({ inlineData: { mimeType: ref.mimeType, data: ref.data } });
    } else if (ref.kind === 'pdf') {
      parts.push({ text: `【教师参考文件 ${num}：${ref.name}（PDF 文档）】` });
      parts.push({ inlineData: { mimeType: 'application/pdf', data: ref.data } });
    } else {
      if (ref.text) {
        parts.push({
          text: `【教师参考文件 ${num}：${ref.name}（文档正文）】\n${ref.text}`,
        });
      }
      if (Array.isArray(ref.images)) {
        ref.images.forEach((img, imgIdx) => {
          parts.push({
            text: `【教师参考文件 ${num} 附图 ${imgIdx + 1}：${ref.name} / ${img.name}】`,
          });
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
        });
      }
    }
  });
}

function appendReferencePartsOpenAi(userContent, refs) {
  refs.forEach((ref, idx) => {
    const num = idx + 1;
    if (ref.kind === 'image') {
      userContent.push({ type: 'text', text: `【教师参考文件 ${num}：${ref.name}（图片）】` });
      userContent.push({ type: 'image_url', image_url: { url: ref.dataUrl } });
    } else if (ref.kind === 'pdf') {
      userContent.push({ type: 'text', text: `【教师参考文件 ${num}：${ref.name}（PDF 文档）】` });
      userContent.push({
        type: 'file',
        file: { filename: ref.name, file_data: ref.dataUrl },
      });
    } else {
      if (ref.text) {
        userContent.push({
          type: 'text',
          text: `【教师参考文件 ${num}：${ref.name}（文档正文）】\n${ref.text}`,
        });
      }
      if (Array.isArray(ref.images)) {
        ref.images.forEach((img, imgIdx) => {
          userContent.push({
            type: 'text',
            text: `【教师参考文件 ${num} 附图 ${imgIdx + 1}：${ref.name} / ${img.name}】`,
          });
          userContent.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        });
      }
    }
  });
}

export async function generateQuestionRubric({
  question,
  title = '',
  maxScore = 3,
  scoreStep = 1,
  cropImage = '',
  requirements = '',
  referenceFiles = [],
  backend,
  signal,
  fetcher = fetch,
}) {
  const started = performance.now();
  const qNum = String(question || '').trim() || '当前题';
  const reqText = String(requirements || '').trim();
  const refs = await normalizeReferenceFiles(referenceFiles);
  const crop = cropImage ? parseDataUrl(cropImage, '当前答卷图像') : null;

  if (!crop && !reqText && !refs.length) {
    throw new Error('请至少连接当前答卷、填写生成要求或上传参考文件');
  }

  const promptLines = [
    `目标题号：第 ${qNum} 题`,
    title ? `参考标题：${title}` : '',
    `教师当前设定满分：${maxScore} 分（分值步长 ${scoreStep} 分）`,
    reqText ? `教师生成要求（请严格遵守）：\n${reqText.slice(0, 3000)}` : '',
    refs.length
      ? `教师已上传 ${refs.length} 份参考文件（${refs.map((r) => r.name).join('、')}），请结合参考文件中的对应题号、标准答案与评分标准综合整理。`
      : '',
    crop
      ? '下面附带了当前阅卷页的作答图像，请结合题干与图像内容生成标准答案、评分细则和得分点（切勿盲从学生作答）。'
      : '请根据上述题号、要求及参考文件整理标准答案、评分细则和得分点。',
  ].filter(Boolean);
  const userText = promptLines.join('\n');
  const timeoutMs = refs.length
    ? Math.max(MODELS.review.timeoutMs, 90000)
    : MODELS.review.timeoutMs;

  if (!backend || !backend.apiKey?.trim()) {
    throw new Error('请先配置当前供应商的模型与 API Key');
  }

  if (backend.kind === 'google') {
    const modelId = normalizeGoogleModelId(backend.modelId || MODELS.review.id) || MODELS.review.id;
    if (isDecisionsModel(modelId)) {
      throw new Error(
        `Decisions 分类模型（${modelId}）不支持生成评分细则，请先在复核模型中配置生成式视觉模型`,
      );
    }
    const useThinking = supportsThinkingLevel(modelId);
    const parts = [{ text: userText }];
    if (crop) {
      parts.push({ text: `【当前题目图像：第 ${qNum} 题】` });
      parts.push({ inlineData: { mimeType: crop.mimeType, data: crop.data } });
    }
    appendReferencePartsGoogle(parts, refs);

    const body = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        ...(useThinking ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {}),
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
      },
    };
    const response = await postJson({
      url: MODELS_BASE + encodeURIComponent(modelId) + ':generateContent',
      body,
      apiKey: backend.apiKey,
      timeoutMs,
      signal,
      fetcher,
    });
    if (!response.ok) throw await apiError(response, `复核模型 (${modelId})`, [backend.apiKey]);
    const data = await response.json();
    const candidate = data?.candidates?.[0];
    if (candidate?.finishReason !== 'STOP') {
      throw new Error(`复核模型 (${modelId}) 未完整返回细则内容`);
    }
    const text = (candidate.content?.parts || [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    return {
      ...parseGeneratedRubric(text, maxScore),
      modelId,
      referenceFileCount: refs.length,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  const base = normalizeBase(backend.base);
  const modelId = backend.modelId;
  const token = backend.apiKey.trim();
  const openRouter = isOpenRouterBase(base);
  const deepSeek = isDeepSeekBase(base);
  const deepSeekVision = deepSeek && isDeepSeekVisionModel(modelId);
  const userContent = [{ type: 'text', text: userText }];
  if (crop) {
    userContent.push({ type: 'text', text: `【当前题目图像：第 ${qNum} 题】` });
    userContent.push({
      type: 'image_url',
      image_url: deepSeek ? { url: cropImage, detail: 'high' } : { url: cropImage },
    });
  }
  appendReferencePartsOpenAi(userContent, refs);

  const payload = {
    model: modelId,
    max_tokens: deepSeek ? 8192 : 4096,
    ...(deepSeekVision && { reasoning_effort: 'low' }),
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `${SYSTEM_PROMPT}\n返回严格 JSON 对象，结构定义：${JSON.stringify(RESPONSE_SCHEMA)}`,
      },
      { role: 'user', content: userContent },
    ],
  };

  const sendOpenAi = (bodyObj) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    return fetcher(base + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(openRouter && { 'X-Title': 'DeepThought' }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyObj),
      credentials: 'omit',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  };

  let response = await sendOpenAi(payload);
  if (response.status === 400 && !signal?.aborted) {
    const firstError = await apiError(response, `复核模型 (${modelId})`, [token]);
    const fallbackPayload = stripUnsupportedChatParams(payload, firstError.message);
    if (!fallbackPayload) throw firstError;
    response = await sendOpenAi(fallbackPayload);
  }
  if (!response.ok) {
    throw await apiError(response, `复核模型 (${modelId})`, [token]);
  }
  const data = await response.json();
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw new Error('复核模型未完整返回细则内容（输出被长度截断）');
  }
  const text = extractChatText(choice?.message);
  if (!text.trim()) throw new Error('复核模型未返回有效细则内容');
  return {
    ...parseGeneratedRubric(text, maxScore),
    modelId,
    referenceFileCount: refs.length,
    elapsedMs: Math.round(performance.now() - started),
  };
}
