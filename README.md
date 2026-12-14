# xsai-image-skill

星算外部生图 Skill，作为独立 GitHub 仓库发布。仓库已经内置运行时、实时目录解析器与官方/社区模型画像，克隆后不依赖其他仓库。

- 入口：`scripts/image.mjs`
- 授权：设备码/浏览器授权，状态文件仅保存受限 refresh token
- 实时同步：支持拉取 Relay `/v1/images/capabilities`、`/v1/models` 以及星算主站实时 `model-api-reference.txt` / `api-models.txt`（支持 `--public` 免登录查表与 `--format table` 参数对照表）
- 模型画像：内置 OpenAI GPT Image（2/2.5/2.6）、Google Gemini 3.1 Flash Image、xAI Grok Imagine 及家族兜底的官方提示词公式与社区真实反馈
- 能力：实时模型/参数查询、文生图、多参考图编辑（禁用无效 `mask`）、异步任务查询与签名结果下载
- 计费：由星算主站/relay 的账户、模型和分组规则决定，Skill 不重复实现计费门槛

支持 Node.js 18+。发布版本使用 GitHub tag，例如 `v1.0.0`。
