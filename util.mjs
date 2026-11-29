import { createHash } from 'node:crypto';

// 稳定序列化：键序固定，用于证据哈希与状态去重。
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function sha256hex(text) {
  return createHash('sha256').update(text).digest('hex');
}
