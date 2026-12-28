export type ThinkingMode = 'none' | 'low';
export type ThinkingModel = { protocol: 'messages' | 'responses'; baseModel: string };
export type ThinkingQuota = {
  used: { total: number; opus: number; reasoning: number };
  limits: { total: number | null; opus: number | null; reasoning: number | null };
};

function reached(used: number, limit: number | null): boolean {
  return limit !== null && used >= limit;
}

export function thinkingRestrictions(model: ThinkingModel | undefined, mode: ThinkingMode, quota: ThinkingQuota | null) {
  return {
    disabledUnsupported: mode === 'none' && model?.protocol === 'messages' &&
      ['claude-sonnet-5-5', 'claude-opus-5-5'].includes(model.baseModel),
    exhausted: !!quota && (reached(quota.used.total, quota.limits.total) ||
      mode === 'low' && reached(quota.used.reasoning, quota.limits.reasoning) ||
      !!model?.baseModel.toLowerCase().includes('opus') && reached(quota.used.opus, quota.limits.opus)),
  };
}
