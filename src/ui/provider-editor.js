import {
  STAGES,
  OPENROUTER_BASE,
  OPENROUTER_PRESET,
  OPENROUTER_SUGGESTED_MODELS,
  DEEPSEEK_BASE,
  DEEPSEEK_PRESET,
  DEEPSEEK_SUGGESTED_MODELS,
  isOpenRouterBase,
  isDeepSeekBase,
  isDeepSeekTextOnlyModel,
  normalizeBase,
  validateProfile,
  createChatStageProvider,
  listModels,
  checkSingleChatModel,
} from '../adapters/models/chat-compatible.js';
import { createGeminiStageProvider } from '../adapters/models/gemini/providers.js';
import { createRoutingPolicy } from '../policy/routing.js';
import {
  MODELS,
  DEFAULT_MODEL_IDS,
  GOOGLE_SUGGESTED_MODELS,
  isDecisionsModel,
  normalizeGoogleModelId,
} from '../adapters/models/gemini/config.js';
import { checkSingleGoogleModel, keyFingerprints } from '../adapters/models/gemini/diagnostics.js';
import { createProfileStore } from '../persistence/model-profiles.js';

const STAGE_ROLE_LABELS = { decision: '快判模型', review: '复核模型', carbon: '终审模型' };

export function createProviderEditor({
  document,
  chrome,
  credentials,
  task,
  getTask,
  guarded,
  resetEvidence,
  onRoutingChange = () => {},
}) {
  const readTask = () => (typeof getTask === 'function' ? getTask() : task);
  const $ = (id) => document.getElementById(id);
  const store = createProfileStore(chrome.storage);
  const selector = $('providerChoice');
  const fetchedModels = new Map();
  let profiles = [];
  let active = 'google';
  let googleModels = { ...DEFAULT_MODEL_IDS };
  let routing = Object.fromEntries(
    STAGES.map((stage) => [stage, { provider: 'google', model: DEFAULT_MODEL_IDS[stage] }]),
  );

  const profileFor = (base) => profiles.find((profile) => profile.base === base);
  const presetFor = (value) => {
    if (value === 'google' || value === 'new') return null;
    const saved = profileFor(value);
    if (saved) return saved;
    if (value === OPENROUTER_BASE) return OPENROUTER_PRESET;
    if (value === DEEPSEEK_BASE) return DEEPSEEK_PRESET;
    return null;
  };
  const providerDisplayName = (provider) => {
    if (provider === 'google') return 'Google AI Studio';
    return presetFor(provider)?.name || provider;
  };
  const stageProviderSelect = (stage) => $('provider_' + stage);
  const modelField = (stage) => $('model_' + stage);
  const custom = () => selector.value !== 'google';
  const announce = (value) => {
    $('providerStatus').textContent = value;
  };
  const isDecisionsRoute = (entry) =>
    entry?.provider === 'google' && isDecisionsModel(entry?.model);
  const normalizedStageModel = (entry) =>
    entry?.provider === 'google'
      ? normalizeGoogleModelId(entry?.model)
      : String(entry?.model || '').trim();
  const readSlotRouting = () =>
    Object.fromEntries(
      STAGES.map((stage) => [
        stage,
        {
          provider: stageProviderSelect(stage).value,
          model: modelField(stage).value.trim(),
        },
      ]),
    );

  function renderRoutingNotice(targetRouting = routing) {
    const notice = $('routingNotice');
    if (!notice) return;
    const warnings = [];
    const decisionEntry = targetRouting?.decision;
    const reviewEntry = targetRouting?.review;
    const decisionIsDecisions = isDecisionsRoute(decisionEntry);
    if (!decisionIsDecisions) {
      warnings.push(
        '当前快判为生成式视觉模型（使用自评而非分档概率），建议保持开启“非决策快判强制复核”或调高自评门槛',
      );
      const decModel = normalizedStageModel(decisionEntry);
      const revModel = normalizedStageModel(reviewEntry);
      if (decModel && decisionEntry?.provider === reviewEntry?.provider && decModel === revModel) {
        warnings.push('快判与独立复核配置了相同模型，双模复核易出现同源错判，建议复核改用不同模型');
      }
    }
    if (
      STAGES.some(
        (stage) =>
          targetRouting?.[stage]?.provider === DEEPSEEK_BASE &&
          isDeepSeekTextOnlyModel(targetRouting?.[stage]?.model),
      )
    ) {
      warnings.push(
        '官方 DeepSeek 的 deepseek-v4-pro 及旧版 deepseek-chat / deepseek-reasoner 不支持图片输入，阅卷发图时会报错，建议改用支持视觉的 deepseek-flash',
      );
    }
    notice.hidden = warnings.length === 0;
    notice.textContent = warnings.join('；');
  }

  function option(value, label) {
    const item = document.createElement('option');
    item.value = value;
    item.textContent = label;
    return item;
  }

  function suggestedModelsFor(provider) {
    if (provider === 'google') return [...GOOGLE_SUGGESTED_MODELS];
    if (provider === 'new') {
      try {
        const currentBase = normalizeBase($('providerBase').value);
        if (fetchedModels.has(currentBase)) return [...fetchedModels.get(currentBase)];
      } catch {}
      return [];
    }
    if (fetchedModels.has(provider)) return [...fetchedModels.get(provider)];
    if (provider === OPENROUTER_BASE) return [...OPENROUTER_SUGGESTED_MODELS];
    if (provider === DEEPSEEK_BASE) return [...DEEPSEEK_SUGGESTED_MODELS];
    const saved = profileFor(provider);
    if (saved) return [...new Set(Object.values(saved.models))];
    return [];
  }

  function updateStageDatalist(stage, provider) {
    const target = document.getElementById('modelOptions_' + stage);
    if (!target) return;
    target.replaceChildren(...suggestedModelsFor(provider).map((id) => option(id, id)));
  }

  function updateSharedDatalist(provider) {
    const list = $('modelOptions');
    if (!list) return;
    list.replaceChildren(...suggestedModelsFor(provider).map((id) => option(id, id)));
  }

  function populateStageProviderSelects({ includeNew = false } = {}) {
    const savedOpenRouter = profileFor(OPENROUTER_BASE);
    const savedDeepSeek = profileFor(DEEPSEEK_BASE);
    const otherProfiles = profiles.filter(
      (p) => p.base !== OPENROUTER_BASE && p.base !== DEEPSEEK_BASE,
    );
    for (const stage of STAGES) {
      const sel = stageProviderSelect(stage);
      const prev = sel.value;
      const items = [
        option('google', 'Google AI Studio'),
        option(OPENROUTER_BASE, savedOpenRouter?.name || OPENROUTER_PRESET.name),
        option(DEEPSEEK_BASE, savedDeepSeek?.name || DEEPSEEK_PRESET.name),
        ...otherProfiles.map((p) => option(p.base, p.name)),
      ];
      if (includeNew || prev === 'new') items.push(option('new', '当前新建供应商'));
      sel.replaceChildren(...items);
      if (prev && items.some((opt) => opt.value === prev)) sel.value = prev;
    }
  }

  async function renderProviderForm() {
    const val = selector.value;
    const saved = profileFor(val);
    const preset = presetFor(val);
    const openRouterSelected = val === OPENROUTER_BASE;
    const deepSeekSelected = val === DEEPSEEK_BASE;
    $('customService').hidden = !custom();
    $('googleKeyFields').hidden = custom();
    $('providerName').value = preset?.name || '';
    $('providerBase').value = preset?.base || '';
    $('providerSecret').value = '';
    $('providerHint').textContent = openRouterSelected
      ? '已预置 OpenRouter 地址（https://openrouter.ai/api/v1），读取模型列表会自动筛选支持图片的视觉模型。'
      : deepSeekSelected
        ? '已预置 DeepSeek 地址（https://api.deepseek.com/v1），默认使用支持原生视觉图片的 deepseek-flash；请勿在阅卷阶段选用纯文本模型（如 deepseek-v4-pro 或旧版 deepseek-chat）。'
        : '支持 OpenAI 兼容的视觉 Chat Completions 接口，配置与密钥持久化保存在本地浏览器。';
    $('deleteProvider').hidden = !saved;
    $('deleteProvider').textContent = openRouterSelected
      ? '重置 OpenRouter 配置'
      : deepSeekSelected
        ? '重置 DeepSeek 配置'
        : '删除此供应商';
    updateSharedDatalist(val);
    $('apiDiagnostics').textContent = '';

    if (custom()) {
      const hasSavedKey = val !== 'new' && Boolean(await store.key(val));
      $('providerSecret').placeholder = hasSavedKey
        ? '已持久化保存密钥，留空保持不变'
        : openRouterSelected
          ? '粘贴 OpenRouter API Key（持久化保存）'
          : deepSeekSelected
            ? '粘贴 DeepSeek API Key（持久化保存）'
            : '填写 API Key（持久化保存）';
    }
  }

  function applyChoiceToSlots(choice) {
    const preset = presetFor(choice);
    const includeNew = choice === 'new';
    populateStageProviderSelects({ includeNew });
    updateSharedDatalist(choice);
    for (const stage of STAGES) {
      stageProviderSelect(stage).value = choice;
      updateStageDatalist(stage, choice);
      if (choice === 'google') modelField(stage).value = googleModels[stage];
      else if (choice === 'new') modelField(stage).value = '';
      else modelField(stage).value = preset?.models?.[stage] || '';
    }
    renderRoutingNotice(readSlotRouting());
  }

  function syncSlotsFromRouting() {
    populateStageProviderSelects();
    for (const stage of STAGES) {
      const entry = routing[stage];
      stageProviderSelect(stage).value = entry.provider;
      updateStageDatalist(stage, entry.provider);
      modelField(stage).value = entry.model;
    }
    updateSharedDatalist(selector.value);
    renderRoutingNotice(routing);
  }

  function isSlotsMixed() {
    const unique = new Set(STAGES.map((stage) => stageProviderSelect(stage).value));
    return unique.size > 1;
  }

  function defaultModelForStage(provider, stage) {
    if (provider === 'google') return googleModels[stage] || DEFAULT_MODEL_IDS[stage];
    if (provider === 'new') return '';
    return presetFor(provider)?.models?.[stage] || '';
  }

  function displayActive() {
    const singleProfile = active !== 'google' && active !== 'mixed' ? profileFor(active) : null;
    if (active === 'google') {
      $('activeService').textContent = 'Google AI Studio';
    } else if (active === 'mixed') {
      $('activeService').textContent =
        '混合 · ' +
        STAGES.map(
          (stage) =>
            `${STAGE_ROLE_LABELS[stage].slice(0, 2)} ${providerDisplayName(routing[stage].provider)}`,
        ).join(' / ');
    } else {
      $('activeService').textContent = singleProfile
        ? singleProfile.name + ' · ' + singleProfile.base
        : active;
    }

    for (const stage of STAGES) {
      const { provider, model } = routing[stage];
      $('label_' + stage).textContent =
        provider === 'google'
          ? model === DEFAULT_MODEL_IDS[stage]
            ? MODELS[stage].label
            : model
          : model;
    }

    const decisionRoute = routing.decision;
    const decisionIsDecisions = isDecisionsRoute(decisionRoute);
    $('decisionConfidence').textContent = decisionIsDecisions ? '快判置信度阈值' : '快判自评门槛';
    renderRoutingNotice(routing);
    onRoutingChange({ decisionIsDecisions });
  }

  async function refreshKeyBadge() {
    const needed = new Set(STAGES.map((stage) => routing[stage].provider));
    let ready = true;
    for (const provider of needed) {
      const hasKey =
        provider === 'google'
          ? Boolean(await credentials.read())
          : Boolean(await store.key(provider));
      if (!hasKey) {
        ready = false;
        break;
      }
    }
    $('keyBadge').textContent = ready ? '已配置' : '缺少密钥';
    $('keyBadge').setAttribute('data-ready', String(ready));
    return ready;
  }

  async function load() {
    ({ profiles, active, googleModels, routing } = await store.load());
    const savedOpenRouter = profileFor(OPENROUTER_BASE);
    const savedDeepSeek = profileFor(DEEPSEEK_BASE);
    const otherProfiles = profiles.filter(
      (p) => p.base !== OPENROUTER_BASE && p.base !== DEEPSEEK_BASE,
    );
    selector.replaceChildren(
      option('google', 'Google AI Studio'),
      option(OPENROUTER_BASE, savedOpenRouter?.name || OPENROUTER_PRESET.name),
      option(DEEPSEEK_BASE, savedDeepSeek?.name || DEEPSEEK_PRESET.name),
      ...otherProfiles.map((p) => option(p.base, p.name)),
      option('new', '＋ 添加自定义供应商'),
    );
    selector.value = active === 'mixed' ? 'google' : active;
    await renderProviderForm();
    syncSlotsFromRouting();
    displayActive();
    return refreshKeyBadge();
  }

  async function requestOriginsAccess(bases) {
    const hosts = [...new Set(bases.map((base) => new URL(normalizeBase(base)).hostname))];
    if (!hosts.length) return;
    if (!chrome.permissions?.request) return;
    const origins = hosts.map((host) => `https://${host}/*`);
    if (!(await chrome.permissions.request({ origins }))) {
      throw new Error('尚未获得所选供应商的连接权限');
    }
  }

  async function hasOriginAccess(base) {
    if (!chrome.permissions?.contains) return true;
    const host = new URL(normalizeBase(base)).hostname;
    return chrome.permissions.contains({ origins: [`https://${host}/*`] });
  }

  async function draftKey(base, { allowEditingSecret = true } = {}) {
    const normalized = normalizeBase(base);
    const editingSameBase =
      custom() &&
      (() => {
        try {
          return normalizeBase($('providerBase').value) === normalized;
        } catch {
          return false;
        }
      })();
    const typed = allowEditingSecret && editingSameBase ? $('providerSecret').value.trim() : '';
    const key = typed || (await store.key(normalized));
    if (!key) throw new Error(`请填写 ${providerDisplayName(normalized)} 的 API Key`);
    return key;
  }

  function draftProfileForTarget(targetChoice) {
    const preset = presetFor(targetChoice);
    const models = Object.fromEntries(
      STAGES.map((stage) => {
        const sp = stageProviderSelect(stage).value;
        const val = modelField(stage).value.trim();
        if (sp === targetChoice || targetChoice === 'new') {
          return [stage, val || preset?.models?.[stage] || ''];
        }
        return [stage, preset?.models?.[stage] || val || ''];
      }),
    );
    return validateProfile({
      name: $('providerName').value,
      base: $('providerBase').value,
      models,
    });
  }

  async function persistEditingCustomIfNeeded(slotProviders) {
    const choice = selector.value;
    if (choice === 'google') return null;

    if (choice === 'new') {
      const hasNewInput =
        Boolean($('providerName').value.trim()) ||
        Boolean($('providerBase').value.trim()) ||
        slotProviders.includes('new');
      if (!hasNewInput) return null;
      const profile = draftProfileForTarget('new');
      await requestOriginsAccess([profile.base]);
      const key = await draftKey(profile.base);
      await store.saveProfile(profile, key);
      return { from: 'new', saved: profile };
    }

    const usedInSlots = slotProviders.includes(choice);
    const typedSecret = $('providerSecret').value.trim();
    const typedBase = $('providerBase').value.trim();
    const typedName = $('providerName').value.trim();
    const preset = presetFor(choice);
    const modifiedForm =
      Boolean(typedSecret) || (preset && (typedName !== preset.name || typedBase !== preset.base));
    if (!usedInSlots && !modifiedForm) return null;

    const profile = draftProfileForTarget(choice);
    await requestOriginsAccess([profile.base]);
    const key = await draftKey(profile.base);
    await store.saveProfile(profile, key);
    return { from: choice, saved: profile };
  }

  selector.onchange = () => {
    const choice = selector.value;
    void renderProviderForm();
    if (!isSlotsMixed() || choice === 'new') {
      applyChoiceToSlots(choice);
      announce('已切换阶段默认配置，点击“启用此配置”后生效。');
    } else {
      announce('已切换上方编辑区，下方混合路由保持不变。');
    }
  };

  for (const stage of STAGES) {
    stageProviderSelect(stage).onchange = () => {
      const chosenProvider = stageProviderSelect(stage).value;
      updateStageDatalist(stage, chosenProvider);
      modelField(stage).value = defaultModelForStage(chosenProvider, stage);
      if (
        chosenProvider !== 'google' &&
        chosenProvider !== 'new' &&
        selector.value !== chosenProvider
      ) {
        selector.value = chosenProvider;
        void renderProviderForm();
      }
      renderRoutingNotice(readSlotRouting());
      announce('已调整阶段供应商组合，点击“启用此配置”后生效。');
    };
    modelField(stage).oninput = () => {
      renderRoutingNotice(readSlotRouting());
    };
  }

  $('providerBase').oninput = () => {
    $('providerSecret').value = '';
    if (!custom()) return;
    $('providerSecret').placeholder = '填写 API Key（持久化保存）';
    updateSharedDatalist(selector.value);
  };

  $('saveProvider').onclick = () =>
    guarded(
      async () => {
        const choice = selector.value;
        if (choice === 'google') return;
        const profile = draftProfileForTarget(choice);
        await requestOriginsAccess([profile.base]);
        const key = await draftKey(profile.base);
        await store.saveProfile(profile, key);
        const reloaded = await store.load();
        profiles = reloaded.profiles;

        const prevSlots = Object.fromEntries(
          STAGES.map((stage) => [
            stage,
            {
              provider:
                stageProviderSelect(stage).value === choice
                  ? profile.base
                  : stageProviderSelect(stage).value,
              model: modelField(stage).value,
            },
          ]),
        );

        const savedOpenRouter = profileFor(OPENROUTER_BASE);
        const savedDeepSeek = profileFor(DEEPSEEK_BASE);
        const otherProfiles = profiles.filter(
          (p) => p.base !== OPENROUTER_BASE && p.base !== DEEPSEEK_BASE,
        );
        selector.replaceChildren(
          option('google', 'Google AI Studio'),
          option(OPENROUTER_BASE, savedOpenRouter?.name || OPENROUTER_PRESET.name),
          option(DEEPSEEK_BASE, savedDeepSeek?.name || DEEPSEEK_PRESET.name),
          ...otherProfiles.map((p) => option(p.base, p.name)),
          option('new', '＋ 添加自定义供应商'),
        );
        selector.value = profile.base;
        await renderProviderForm();
        populateStageProviderSelects();
        for (const stage of STAGES) {
          stageProviderSelect(stage).value = prevSlots[stage].provider;
          updateStageDatalist(stage, prevSlots[stage].provider);
          modelField(stage).value = prevSlots[stage].model;
        }
        await refreshKeyBadge();
        announce(`已持久化保存 ${profile.name} 配置与密钥，可在下方各阶段选用。`);
      },
      true,
      'providerStatus',
    );

  $('applyProvider').onclick = () =>
    guarded(
      async () => {
        const slotProviders = STAGES.map((stage) => stageProviderSelect(stage).value);
        const savedEditing = await persistEditingCustomIfNeeded(slotProviders);
        if (savedEditing) {
          const reloaded = await store.load();
          profiles = reloaded.profiles;
        }

        const resolvedProviders = Object.fromEntries(
          STAGES.map((stage) => {
            let p = stageProviderSelect(stage).value;
            if (savedEditing && p === savedEditing.from) p = savedEditing.saved.base;
            if (p === 'new') {
              throw new Error('请先在上方填写并保存自定义供应商名称与地址');
            }
            return [stage, p];
          }),
        );

        const customBases = [
          ...new Set(Object.values(resolvedProviders).filter((p) => p !== 'google')),
        ];
        await requestOriginsAccess(customBases);

        if (Object.values(resolvedProviders).includes('google')) {
          if (!(await credentials.read())) {
            throw new Error('请先在下方填写或导入 Google AI Studio API Key');
          }
        }

        for (const base of customBases) {
          const key = await draftKey(base);
          let existing = profileFor(base);
          if (!existing) {
            const preset = presetFor(base);
            if (!preset) throw new Error('已选供应商不存在，请先保存配置');
            const mergedModels = Object.fromEntries(
              STAGES.map((stage) => [
                stage,
                resolvedProviders[stage] === base
                  ? modelField(stage).value.trim() || preset.models[stage]
                  : preset.models[stage],
              ]),
            );
            existing = await store.saveProfile(
              { name: preset.name, base: preset.base, models: mergedModels },
              key,
            );
          } else if (custom() && selector.value === base && $('providerSecret').value.trim()) {
            await store.saveKey(base, $('providerSecret').value.trim());
          }
        }

        const nextRouting = Object.fromEntries(
          STAGES.map((stage) => [
            stage,
            {
              provider: resolvedProviders[stage],
              model: modelField(stage).value,
            },
          ]),
        );
        await store.activateRouting(nextRouting, googleModels);
        await load();
        announce('已启用并持久化保存当前模型配置，可返回阅卷台试判。');
        resetEvidence();
      },
      true,
      'providerStatus',
    );

  $('fetchModels').onclick = () =>
    guarded(
      async () => {
        const base = normalizeBase($('providerBase').value);
        await requestOriginsAccess([base]);
        const models = await listModels(base, await draftKey(base));
        fetchedModels.set(base, models);
        updateSharedDatalist(selector.value);
        for (const stage of STAGES) {
          const sp = stageProviderSelect(stage).value;
          if (sp === base || (selector.value === 'new' && sp === 'new')) {
            const dl = document.getElementById('modelOptions_' + stage);
            dl?.replaceChildren(...models.map((id) => option(id, id)));
          }
        }
        announce(
          models.length
            ? isOpenRouterBase(base)
              ? '已读取 ' + models.length + ' 个支持图片的视觉模型，可在下方输入框中选择。'
              : isDeepSeekBase(base)
                ? '已读取 ' +
                  models.length +
                  ' 个 DeepSeek 模型，阅卷请选择支持图片的视觉模型（如 deepseek-flash）。'
                : '已读取 ' + models.length + ' 个模型，可在下方输入框中选择支持图片的模型。'
            : '列表为空，可手动输入模型 ID。',
        );
      },
      true,
      'providerStatus',
    );

  $('clearProviderSecret').onclick = () =>
    guarded(
      async () => {
        const base = normalizeBase($('providerBase').value);
        await store.clearKey(base);
        $('providerSecret').value = '';
        $('providerSecret').placeholder = '填写 API Key（持久化保存）';
        await refreshKeyBadge();
        announce('已清除此地址的持久化密钥。');
      },
      true,
      'providerStatus',
    );

  $('deleteProvider').onclick = () =>
    guarded(
      async () => {
        const target = profileFor(selector.value);
        if (!target) return;
        await store.remove(target.base);
        await load();
        announce(
          target.base === OPENROUTER_BASE
            ? '已重置 OpenRouter 配置。'
            : target.base === DEEPSEEK_BASE
              ? '已重置 DeepSeek 配置。'
              : '已删除该供应商配置。',
        );
        resetEvidence();
      },
      true,
      'providerStatus',
    );

  $('testApi').onclick = () =>
    guarded(
      async () => {
        const out = $('apiDiagnostics');
        out.textContent = '正在测试三阶段所选模型连接…';
        try {
          const editingNew = selector.value === 'new';
          let draftNewProfile = null;
          if (
            editingNew &&
            ($('providerBase').value.trim() ||
              STAGES.some((s) => stageProviderSelect(s).value === 'new'))
          ) {
            draftNewProfile = draftProfileForTarget('new');
          }

          const entries = STAGES.map((stage) => {
            const rawProvider = stageProviderSelect(stage).value;
            const model = modelField(stage).value.trim();
            if (rawProvider === 'new') {
              if (!draftNewProfile) throw new Error('请填写新建供应商名称与基础地址');
              return {
                stage,
                provider: draftNewProfile.base,
                name: draftNewProfile.name,
                model: model || draftNewProfile.models[stage],
              };
            }
            if (rawProvider === 'google') {
              return {
                stage,
                provider: 'google',
                name: 'Google AI Studio',
                model: normalizeGoogleModelId(model),
              };
            }
            return {
              stage,
              provider: rawProvider,
              name: providerDisplayName(rawProvider),
              model,
            };
          });

          const customBases = [
            ...new Set(entries.filter((e) => e.provider !== 'google').map((e) => e.provider)),
          ];
          await requestOriginsAccess(customBases);

          const hasGoogle = entries.some((e) => e.provider === 'google');
          const googleKey = hasGoogle ? await credentials.require() : '';
          const customKeys = new Map();
          for (const base of customBases) {
            customKeys.set(base, await draftKey(base));
          }
          const allSecrets = [googleKey, ...customKeys.values()].filter(Boolean);

          const lines = [];
          if (hasGoogle) lines.push(...(await keyFingerprints({ DECISIONS_API_KEY: googleKey })));

          const checks = await Promise.all(
            entries.map((entry) =>
              entry.provider === 'google'
                ? checkSingleGoogleModel({
                    stage: entry.stage,
                    id: entry.model,
                    apiKey: googleKey,
                    extraSecrets: allSecrets,
                  })
                : checkSingleChatModel({
                    base: entry.provider,
                    stage: entry.stage,
                    model: entry.model,
                    name: entry.name,
                    key: customKeys.get(entry.provider),
                  }),
            ),
          );
          out.textContent = [...lines, ...checks].join('\n');
        } catch (error) {
          out.textContent = '连接测试未完成';
          throw error;
        }
      },
      true,
      'providerStatus',
    );

  function resolveBackend(taskOverride, { stages = STAGES } = {}) {
    const currentTask = taskOverride || readTask();
    const providers = Object.fromEntries(
      STAGES.map((stage) => {
        const { provider, model } = routing[stage];
        if (provider === 'google') {
          return [stage, createGeminiStageProvider({ task: currentTask, stage, modelId: model })];
        }
        return [
          stage,
          createChatStageProvider({ task: currentTask, stage, base: provider, model }),
        ];
      }),
    );

    const labels = Object.fromEntries(
      STAGES.map((stage) => {
        const { provider, model } = routing[stage];
        if (provider === 'google') {
          return [stage, model === DEFAULT_MODEL_IDS[stage] ? MODELS[stage].label : model];
        }
        return [
          stage,
          active === 'mixed'
            ? `${providerDisplayName(provider)} (${model})`
            : STAGE_ROLE_LABELS[stage],
        ];
      }),
    );

    const stageProviders =
      active === 'mixed'
        ? Object.fromEntries(STAGES.map((stage) => [stage, routing[stage].provider]))
        : null;

    return {
      providers,
      providerId: active === 'google' ? 'ai_studio' : active,
      ...(stageProviders && { stageProviders }),
      policy: createRoutingPolicy(currentTask, labels),
      async loadCredential(reqStages = stages) {
        const targetStages = Array.isArray(reqStages) && reqStages.length ? reqStages : STAGES;
        const needed = new Set(targetStages.map((stage) => routing[stage].provider));
        const cache = new Map();
        for (const provider of needed) {
          if (provider === 'google') {
            cache.set('google', await credentials.require());
          } else {
            if (!(await hasOriginAccess(provider))) {
              throw new Error(`请在设置中允许访问 ${providerDisplayName(provider)}`);
            }
            const key = await store.key(provider);
            if (!key) {
              throw new Error(`请在设置中为 ${providerDisplayName(provider)} 填写 API Key`);
            }
            cache.set(provider, key);
          }
        }
        return Object.fromEntries(
          targetStages.map((stage) => [stage, cache.get(routing[stage].provider)]),
        );
      },
    };
  }

  async function resolveReviewModel() {
    const { provider, model } = routing.review;
    if (provider === 'google') {
      return {
        kind: 'google',
        modelId: model || DEFAULT_MODEL_IDS.review,
        apiKey: await credentials.require(),
      };
    }
    const profile = presetFor(provider);
    if (!profile) throw new Error('请先在模型连接中启用有效的复核供应商');
    if (!(await hasOriginAccess(provider))) {
      throw new Error(`请在设置中允许访问 ${profile.name}`);
    }
    const apiKey = await store.key(provider);
    if (!apiKey) throw new Error(`请在设置中为 ${profile.name} 填写 API Key`);
    return {
      kind: 'chat',
      base: provider,
      name: profile.name,
      modelId: model,
      apiKey,
    };
  }

  return { load, resolveBackend, resolveReviewModel, refreshKeyBadge };
}
