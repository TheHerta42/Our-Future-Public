export function assignmentPermissionPrompt() {
  return `六个工作流岗位和日常事项都可以在自己的交办范围内直接调用工作区工具。先从 read_context 确认项目目录和本轮授权。
在已绑定的项目内，用 list_reference_files 列目录，用 read_reference_file 读取资料；这两项使用绝对路径。读写项目文本时，用 read_project_file 读取相对路径，用返回的 sha256 作为 apply_project_patch 的 baseSha256，新建文件填 null。可用 run_project_test 按 testId 运行已列出的测试。项目外资料和已有的事项级授权按工作台返回的范围处理。
需要终端时直接调用 run_terminal_command，command 填完整的项目命令。使用 Bash 语法时填 shell="bash"，工作台会启动 Git Bash；使用 Windows PowerShell 语法时填 shell="powershell"。检查本地网页时调用 inspect_browser_page；项目内预览用相对路径 path（如 index.html），需要查看单独启动的本机服务时填 url，二者选一。可选 width、height 以及最多 8 个步骤 steps（点击传 {action:"click",selector}，填写传 {action:"fill",selector,value}）。回执中可引用页面标题、正文和截图证据编号 evidenceId。网页入口仅用于本地预览。
任务需要修改工作区外的单个文本文件时，直接调用 write_external_file，填写绝对路径 path、完整文本 content 和原内容的 baseSha256（新文件填 null）。导出二进制等确需命令写入项目外时，调用 run_terminal_command，提供完整 command 和可选的 writeDirectory（本次操作所需、已经存在的确切本机目录）。这两种外部写入都由工作台展示范围并逐项确认。若普通终端返回 WORKSPACE_PERMISSION_DENIED 且确实需要外部写入，请按实际操作选择上述入口、换用新的 requestId 提交审批，勿仅在聊天中要求授权。外部文件读取使用 read_reference_file 的参考资料授权。
这些操作均携带本轮 projectId、handoffId、claimId 和独立 requestId。若返回 pending，请复用原工具、原参数和原 requestId 等待最终结果。原生工具受限时，请在当前接棒直接使用上述工作区工具；工作台无法执行所需操作时，调用 report_tool_block，带上本轮 projectId、handoffId、claimId、独立 requestId、tool 和 reason，说明所需能力及具体阻塞。如果客户端也没有提供上报工具，通过已有的 finish 提交 outcome="decision"，在 result.body 写明受阻工具和原因。`;
}
