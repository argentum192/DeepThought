export const digest = async (value) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (x) => x.toString(16).padStart(2, '0'),
  ).join('');
export function assertQuestion(s, settings) {
  const q = settings.question.replaceAll('（', '(').replaceAll('）', ')').replace(/\s/g, '');
  if (!s.question || s.question !== q)
    throw new Error(`页面题号 ${s.question || '无法识别'} 与设置 ${q} 不匹配`);
  if (!s.ready) throw new Error('答案图片尚未加载完成');
}
