import {
  STAGES,
  STAGE_NAMES,
  normalizeBase,
  validateProfile,
} from '../adapters/models/chat-compatible.js';
import {
  DEFAULT_MODEL_IDS,
  normalizeGoogleModelId,
  validateGoogleModels,
} from '../adapters/models/gemini/config.js';

const ACTIVE = 'activeModelService';
const ROUTING_KEY = 'stageModelRouting';
const PREFIX = 'modelService:';
const credentialKey = (base) => 'modelCredential:' + normalizeBase(base);

function validateStageModel(provider, model, stage) {
  if (provider === 'google') {
    const id = normalizeGoogleModelId(model);
    if (!id || !/^[\w.-]{1,200}$/.test(id)) {
      throw new Error(`请填写有效的${STAGE_NAMES[stage]}模型 ID`);
    }
    return id;
  }
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id || id.length > 200 || /\s/.test(id)) {
    throw new Error(`请填写有效的${STAGE_NAMES[stage]}模型 ID`);
  }
  return id;
}

function validateRouting(routing, profiles) {
  const result = {};
  for (const stage of STAGES) {
    const entry = routing?.[stage];
    const rawProvider = typeof entry?.provider === 'string' ? entry.provider.trim() : 'google';
    let provider = 'google';
    if (rawProvider !== 'google') {
      provider = normalizeBase(rawProvider);
      if (!profiles.some((p) => p.base === provider)) {
        throw new Error('已选供应商不存在，请先保存该供应商配置');
      }
    }
    const model = validateStageModel(provider, entry?.model, stage);
    result[stage] = { provider, model };
  }
  return result;
}

function summarizeActive(routing) {
  const unique = new Set(STAGES.map((stage) => routing[stage].provider));
  return unique.size === 1 ? routing.decision.provider : 'mixed';
}

function buildSingleProviderRouting(provider, models) {
  return Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      {
        provider,
        model: provider === 'google' ? models[stage] : models[stage],
      },
    ]),
  );
}

function deriveRouting(rawRouting, active, profiles, googleModels) {
  if (rawRouting && typeof rawRouting === 'object') {
    const result = {};
    for (const stage of STAGES) {
      const entry = rawRouting[stage];
      const rawProvider = typeof entry?.provider === 'string' ? entry.provider.trim() : 'google';
      let provider = 'google';
      if (rawProvider !== 'google') {
        try {
          const normalized = normalizeBase(rawProvider);
          if (profiles.some((p) => p.base === normalized)) provider = normalized;
        } catch {
          provider = 'google';
        }
      }
      try {
        const model = validateStageModel(provider, entry?.model, stage);
        result[stage] = { provider, model };
      } catch {
        result[stage] = {
          provider: 'google',
          model: googleModels[stage] || DEFAULT_MODEL_IDS[stage],
        };
      }
    }
    return result;
  }
  if (active && active !== 'google' && active !== 'mixed') {
    const profile = profiles.find((p) => p.base === active);
    if (profile) return buildSingleProviderRouting(profile.base, profile.models);
  }
  return buildSingleProviderRouting('google', googleModels);
}

export function createProfileStore({ local, session }) {
  async function readProfilesAndConfig() {
    // Discover only profile keys when supported, leaving audit data out of the editor.
    const keys =
      typeof local.getKeys === 'function'
        ? await local.getKeys()
        : Object.keys(await local.get(null));
    const data = await local.get([
      ACTIVE,
      ROUTING_KEY,
      'googleModelIds',
      ...keys.filter((key) => key.startsWith(PREFIX)),
    ]);
    const profiles = [];
    for (const [key, value] of Object.entries(data)) {
      if (!key.startsWith(PREFIX)) continue;
      try {
        profiles.push(validateProfile(value));
      } catch {
        /* Skip corrupted inactive entries instead of blocking the whole settings panel. */
      }
    }
    return { data, profiles };
  }

  async function saveKey(base, key) {
    const trimmed = typeof key === 'string' ? key.trim() : '';
    const field = credentialKey(base);
    if (trimmed) {
      await local.set({ [field]: trimmed });
      await Promise.resolve(session?.remove?.(field)).catch(() => {});
    }
    return trimmed;
  }

  return {
    async load() {
      const { data, profiles } = await readProfilesAndConfig();
      const rawActive = data[ACTIVE] || 'google';
      const rawRouting = data[ROUTING_KEY];
      if (
        !rawRouting &&
        rawActive !== 'google' &&
        rawActive !== 'mixed' &&
        !profiles.some((profile) => profile.base === rawActive)
      ) {
        throw new Error('已选供应商不存在，请重新保存模型设置');
      }
      const googleModels = validateGoogleModels(data.googleModelIds);
      const routing = deriveRouting(rawRouting, rawActive, profiles, googleModels);
      const active = summarizeActive(routing);
      return { profiles, active, googleModels, routing };
    },
    async saveProfile(profile, key) {
      const saved = validateProfile(profile);
      await saveKey(saved.base, key);
      await local.set({ [PREFIX + saved.base]: saved });
      return saved;
    },
    async activateGoogle(models) {
      const googleModels = validateGoogleModels(models);
      const routing = buildSingleProviderRouting('google', googleModels);
      await local.set({
        [ACTIVE]: 'google',
        googleModelIds: googleModels,
        [ROUTING_KEY]: routing,
      });
      return { active: 'google', googleModels, routing };
    },
    async activate(profile, key) {
      const saved = validateProfile(profile);
      await saveKey(saved.base, key);
      const routing = buildSingleProviderRouting(saved.base, saved.models);
      await local.set({
        [PREFIX + saved.base]: saved,
        [ACTIVE]: saved.base,
        [ROUTING_KEY]: routing,
      });
      return { active: saved.base, profile: saved, routing };
    },
    async activateRouting(routing, fallbackGoogleModels) {
      const { data, profiles } = await readProfilesAndConfig();
      const validatedRouting = validateRouting(routing, profiles);
      const baseGoogle = validateGoogleModels(fallbackGoogleModels || data.googleModelIds);
      const nextGoogle = Object.fromEntries(
        STAGES.map((stage) => [
          stage,
          validatedRouting[stage].provider === 'google'
            ? validatedRouting[stage].model
            : baseGoogle[stage],
        ]),
      );
      const validatedGoogle = validateGoogleModels(nextGoogle);
      const active = summarizeActive(validatedRouting);
      await local.set({
        [ACTIVE]: active,
        [ROUTING_KEY]: validatedRouting,
        googleModelIds: validatedGoogle,
      });
      return { active, routing: validatedRouting, googleModels: validatedGoogle };
    },
    async remove(base) {
      const target = normalizeBase(base);
      const field = credentialKey(target);
      await local.remove?.(PREFIX + target);
      await local.remove?.(field);
      await Promise.resolve(session?.remove?.(field)).catch(() => {});

      const { data, profiles } = await readProfilesAndConfig();
      const googleModels = validateGoogleModels(data.googleModelIds);
      const currentActive = data[ACTIVE] || 'google';
      const rawRouting = data[ROUTING_KEY];
      if (rawRouting && typeof rawRouting === 'object') {
        const nextRouting = deriveRouting(rawRouting, currentActive, profiles, googleModels);
        for (const stage of STAGES) {
          if (nextRouting[stage].provider === target) {
            nextRouting[stage] = { provider: 'google', model: googleModels[stage] };
          }
        }
        const nextActive = summarizeActive(nextRouting);
        await local.set({ [ACTIVE]: nextActive, [ROUTING_KEY]: nextRouting });
      } else if (currentActive === target) {
        await local.set({ [ACTIVE]: 'google' });
      }
    },
    async key(base) {
      const field = credentialKey(base);
      const persisted = (await local.get(field))[field];
      if (typeof persisted === 'string' && persisted) return persisted;
      if (session) {
        const legacy = (await session.get(field))[field];
        if (typeof legacy === 'string' && legacy) return legacy;
      }
      return '';
    },
    saveKey,
    async clearKey(base) {
      const field = credentialKey(base);
      await local.remove?.(field);
      await Promise.resolve(session?.remove?.(field)).catch(() => {});
    },
  };
}
