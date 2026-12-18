export function nativeContextUsage(sample) {
  const { pressureTokens, contextWindow } = sample ?? {};
  return Number.isSafeInteger(pressureTokens) && pressureTokens >= 0 &&
    Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { pressureTokens, contextWindow } : null;
}

// Cordis mounts this child only while the host provides its native token meter.
export function createContextReader(ctx) {
  let meter;
  ctx.inject?.(['tokenMeter'], scope => {
    const current = scope.tokenMeter;
    scope.effect(() => {
      meter = current;
      return () => { if (meter === current) meter = undefined; };
    });
  });

  return session => {
    try {
      return nativeContextUsage(meter?.contextPressure(session));
    } catch {
      return null;
    }
  };
}

export function withContextUsage(prompt, usage) {
  if (!usage) return prompt;
  const { pressureTokens, contextWindow } = usage;
  const percent = (100 * pressureTokens / contextWindow).toFixed(1);
  return `${prompt}\n\nDSH 原生上下文读数：上次请求输入 ${pressureTokens} tokens，最近记录的窗口容量 ${contextWindow} tokens，占比约 ${percent}%。此读数仅描述上下文占用，账户额度和本轮剩余输出量需分别核实。`;
}
