const plainModelId = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const routePart = /^[^\u0000-\u001f\u007f]{1,256}$/u;

export function isModelId(value) {
  if (typeof value !== 'string') return false;
  if (plainModelId.test(value)) return true;
  if (value[0] !== '[' || value.length > 1024) return false;
  try {
    const route = JSON.parse(value);
    return Array.isArray(route) && route.length === 2 && JSON.stringify(route) === value &&
      route.every(part => typeof part === 'string' && routePart.test(part) && part.trim() === part);
  } catch {
    return false;
  }
}
