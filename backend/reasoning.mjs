// Only transport values understood by the relevant runner. This is a validation
// boundary, not a catalogue. Choices in the UI always come from a live client.
const LEVELS = new Map([
  ['codex', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']],
  ['antigravity', ['low', 'medium', 'high', 'xhigh']],
  ['deepseek', ['off', 'low', 'high', 'max']],
]);

export function acceptsEffort(member, level) {
  return LEVELS.get(member)?.includes(level) === true;
}

export function advertisedEfforts(member, raw, capabilities) {
  if (capabilities.authStatus !== 'ready' || !capabilities.probed || !Array.isArray(raw)) return [];
  const candidates = new Set([capabilities.defaultModel, ...(capabilities.candidates ?? [])].filter(Boolean));
  const result = [];
  for (const option of raw) {
    if (!candidates.delete(option?.model) || !Array.isArray(option.levels)) continue;
    const levels = [...new Set(option.levels.filter(level => acceptsEffort(member, level)))];
    if (levels.length) result.push({ model: option.model, levels,
      current: levels.includes(option.current) ? option.current : null });
  }
  return result;
}

export function offersEffort(capabilities, requestedModel, effort) {
  const model = requestedModel ?? capabilities?.defaultModel;
  return Boolean(model && capabilities?.reasoning?.some(item => item.model === model && item.levels.includes(effort)));
}
