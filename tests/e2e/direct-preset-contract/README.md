# Direct 预设的频道对话验收

在本机安装 Chrome、构建 Bubai 和 Botmux CLI 后，从 Bubai 仓库根目录运行以下命令。第一个参数为包含 `test/fixtures/preset-export/generate.mjs` 的 Botmux 工作树，第二个参数为尚不存在的证据目录。Codex、Grok 和 Claude 用例使用本机已安装并登录的提供商 CLI。

```sh
bun tests/e2e/direct-preset-live.ts /path/to/botmux /path/to/new-evidence
```

## 浏览器和文件如何验收

1. **导出和导入。** 运行器调用 Botmux 生成器执行真实导出，将同一份原始 JSON 传给 `bub agent add --preset`。六例各用独立频道和工作目录，共用临时 PGlite、测试社区和相互独立端口上的本地 Web/API。Chrome 使用登录及激活社区后更新的会话 Cookie。
2. **频道和简介。** 在 Web 点击 `New options` → `New channel`，通过 @ 选择 Agent 并点击“邀请并发送”。从 `Agents` 目录进入详情页，逐字对照界面显示的简介与导出值。AGY 的预期结果为 Direct 导入拒绝。其余案例的回复、角色与 Skill 名称按各自预设核对。
3. **可写工作目录。** Writer 通过指向测试目录的符号链接导入，临时目录也经符号链接传入。验收读取物理目录内的 `acceptance-output.txt`，要求与该例随机生成的 `input.txt` 内容相同，包括末尾换行。成功生成的原文件会复制到 Writer 的证据目录。
4. **环境变量。** 评审样例原件携带 `LANG=C`。导入后，运行器在隔离的本机 Agent 配置 `runtime.env` 中加入 `PRESET_E2E_ENV_CHECK=ok`，父进程同名变量设为 `host-control`。重启本地 bridge 后，要求 Codex 独立执行下面的命令。从原生工具完成事件逐行读取输出，要求退出码为 `0`、第一行为 `ok`，并单独记录第二行的 `LANG` 实际值（`C` 或 `C.UTF-8`）。这样可以验证私有标记的覆盖顺序并观察子 shell 对 locale 的处理。

```sh
/usr/bin/printenv PRESET_E2E_ENV_CHECK && /usr/bin/printenv LANG
```

## 证据和静态检查

`results.json` 汇总六例的通过、失败和未观察到的检查。各例目录含导出原件、导入输出、操作截图及可读取的原生会话记录摘要。`codex-v2-review/native.json` 的 `envProbe` 保存工具实测值。Writer 的 `workspace-observation.json` 记录输入和实际写入。`service-logs/` 保留本次本地 server、Vite 和 bridge 产生的脱敏日志。

DSL 及流程图描述预期交互。v1 静态校验要求声明 trace 和 mock，live 运行使用真实服务与 CLI，产物以本次证据目录为准。运行下面的命令可校验场景、fixture 和两张图是否同步。

```sh
uv run skills/e2e-dsl/scripts/check_e2e.py tests/e2e/direct-preset-contract --check-diagrams
```
