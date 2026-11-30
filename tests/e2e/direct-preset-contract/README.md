# Direct 预设的频道对话验收

从 Bubai 仓库根目录运行，第二个参数指定一个尚未创建的证据目录。

```sh
bun tests/e2e/direct-preset-live.ts /path/to/botmux /path/to/new-evidence
```

运行器调用 Botmux 测试数据生成器执行真实导出，将原始 JSON 直接传给 `bub agent add --preset`。每个案例有独立的频道和工作目录。浏览器负责新建频道、选择 Agent、邀请并发送、查看回复和简介。AGY 在导入拒绝后结束。模型回复中的文件内容、角色和技能名与该例的文件和导出相核对，结果目录保留每一项通过、失败或未观察到的检查。

`results.json` 汇总六例，各自目录保存导出、导入日志、关键操作截图，以及可获取的原生会话元数据。DSL 和图描述预期交互。v1 静态校验要求声明 trace 和 mock，实际 live 运行从未使用录制回放，也没有生成全量流量 trace 或 mock cassette。判断本轮结果以运行生成的证据为准。

```sh
uv run skills/e2e-dsl/scripts/check_e2e.py tests/e2e/direct-preset-contract --check-diagrams
```
