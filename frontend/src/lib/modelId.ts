function deepseekRoute(value: string): [string, string] | undefined {
  if (value[0] !== '[' || value.length > 1024) return undefined;
  try {
    const route: unknown = JSON.parse(value);
    if (Array.isArray(route) && route.length === 2 && JSON.stringify(route) === value &&
        route.every(part => typeof part === 'string' && /^[^\u0000-\u001f\u007f]{1,256}$/u.test(part) && part.trim() === part)) {
      return [route[0], route[1]];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && (Boolean(deepseekRoute(value)) || /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(value));
}

export function modelIdLabel(value: string) {
  const route = deepseekRoute(value);
  if (!route) return value;
  const [source, model] = route;
  return source === 'workbuddy' || source === 'workbuddy-intl' ? model : route.join(' · ');
}
