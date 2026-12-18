import type { RunnerModelCapabilities } from '../types/hub';

export function modelAvailabilityNote(caps?: RunnerModelCapabilities | null) {
  if (!caps) return undefined;
  if (caps.note === 'native_model_selection_unverified') return '当前原生客户端仅支持跟随客户端默认模型。';
  if (caps.note === 'provider_model_profile_unavailable') return '无法加载 DeepSeek Harness 的模型配置，可重试读取。';
  if (caps.authStatus === 'login_required') return '登录该助手的客户端后可重新读取模型列表。';
  if (caps.note === 'gemini_tasks_busy') return 'Gemini正在使用这个账号，完成当前交办后可重试读取模型。';
  if (caps.note === 'gemini_tasks_page_unavailable') return '未找到 Gemini Tasks 入口。请打开所选账号，确认已登录且能进入任务页面，再刷新模型。';
  if (caps.note === 'gemini_tasks_current_only') return '已识别网页当前模型，可直接使用。切换菜单未返回可用选项。';
  if (caps.note === 'gemini_tasks_composer_pending') return '任务输入框还没就绪，请等页面出现「描述任务」后重试。';
  if (caps.note === 'gemini_tasks_model_picker_unavailable') return '已进入 Gemini Tasks，未读到可切换的模型。可跟随网页默认模型，或在所选账号中检查模型菜单。';
  if (caps.note === 'gemini_tasks_model_probe_failed') return '暂时无法读取Gemini的模型，请检查所选账号的连接后重试。';
  if (caps.note && !/^[a-z][a-z0-9_]*$/.test(caps.note)) return caps.note;
  if (!caps.managed || caps.switchSupported === false) return '当前连接只支持客户端默认模型。';
  if (!caps.probed) return '暂时无法读取模型列表，仍可使用客户端默认模型。';
  return undefined;
}
