import { parseEnv, parseEnvFlexible } from './env.js';

const CREDENTIAL_KEY = 'geminiCredential';

export function createCredentialStore(primaryStorage, legacySession = null) {
  const clearLegacy = () =>
    Promise.resolve(legacySession?.remove?.(CREDENTIAL_KEY)).catch(() => {});

  return {
    async read() {
      const value = (await primaryStorage.get(CREDENTIAL_KEY))[CREDENTIAL_KEY];
      if (typeof value === 'string' && value) return value;
      if (legacySession) {
        const legacy = (await legacySession.get(CREDENTIAL_KEY))[CREDENTIAL_KEY];
        if (typeof legacy === 'string' && legacy) return legacy;
      }
      return '';
    },
    async require() {
      const key = await this.read();
      if (!key) throw new Error('请在设置中粘贴密钥或导入含 DECISIONS_API_KEY 的 .env 文件');
      return key;
    },
    async saveRaw(rawKey) {
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!key || key.length > 512 || /\s|\$|`/.test(key)) {
        throw new Error('API Key 格式无效或包含空白字符');
      }
      await primaryStorage.set({ [CREDENTIAL_KEY]: key });
      await clearLegacy();
      return key;
    },
    async importFile(file, { allowExtra = false } = {}) {
      if (!file) throw new Error('请选择 .env 文件');
      if (file.size > 65536) throw new Error('.env 文件不能超过 64KB');
      const text = await file.text();
      if (allowExtra) {
        const { DECISIONS_API_KEY, ignoredKeys } = parseEnvFlexible(text);
        await primaryStorage.set({ [CREDENTIAL_KEY]: DECISIONS_API_KEY });
        await clearLegacy();
        return { ignoredKeys };
      }
      const { DECISIONS_API_KEY } = parseEnv(text);
      await primaryStorage.set({ [CREDENTIAL_KEY]: DECISIONS_API_KEY });
      await clearLegacy();
      return { ignoredKeys: [] };
    },
    async clear() {
      await primaryStorage.remove?.(CREDENTIAL_KEY);
      await clearLegacy();
    },
  };
}
