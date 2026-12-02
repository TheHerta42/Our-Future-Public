import type { RunnerModelCapabilities } from '../types/hub';

export function modelAvailabilityNote(caps?: RunnerModelCapabilities | null) {
  if (!caps) return undefined;
  if (caps.note === 'native_model_selection_unverified') return '当前原生客户端仅支持跟随客户端默认模型。';
  if (caps.note === 'provider_model_profile_unavailable') return '无法加载 DeepSeek Harness 的模型配置，可重试读取。';
  if (caps.authStatus === 'login_required') return '登录该助手的客户端后可重新读取模型列表。';
  if (caps.note && !/^[a-z][a-z0-9_]*$/.test(caps.note)) return caps.note;
  if (!caps.managed || caps.switchSupported === false) return '当前连接只支持客户端默认模型。';
  if (!caps.probed) return '暂时无法读取模型列表，仍可使用客户端默认模型。';
  return undefined;
}
