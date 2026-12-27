---
name: xsai-image-skill
description: 用户要画图、生成图片、做海报、配图、设计 logo/图标/头像/封面、P 图、改图、图生图或编辑图片时使用；通过星算中转实时获取在线生图与编辑模型、特长画像及参数表，并按模型特长路由调用与下载结果。Use when the user asks to generate, draw, design, or edit any image, picture, poster, logo, icon, avatar, or cover.
---

# 星算外部生图 Skill

这是面向外部 Agent 的受限 Token 生图工具，不使用长期分组 Key，也不修改桌面端内置技能。所有真实生成都会按星算账户当前模型和分组规则计费。

**模型清单、价格与参数支持会随主站实时更新**，不再写死旧模型列表。

## Agent 标准 4 步工作流

1. **先查实时可用模型与参数表**（已登录跑 `capabilities --format table`，未登录先预览主站可加 `--public`）：
   ```bash
   node scripts/image.mjs capabilities --format table
   ```
   - `capabilities` / `models` 会实时融合 Relay 账户能力卡（`/v1/images/capabilities`，含 `operations` / `parameters` / `supportsTransparentBackground`）、过滤后的图像 `/v1/models`、主站实时参数参考（`model-api-reference.txt`）、主站目录（`api-models.txt`）及 `references/model-profiles.json`。
2. **按任务特点选最擅长的在线模型**：结合下方「模型特长选型表」与实时状态决定 `--model`，或省略 `--model` / 传 `--model auto` 由脚本按实时能力、约束和成本自动选型（中转 `auto` 会在确定性零执行拒绝时自动换健康渠道/不涨价备选）。
3. **按所选模型官方公式撰写干净 `--prompt`**：先按需查阅 [references/prompt-playbook.md](references/prompt-playbook.md)（各模型公式、6 大热门场景模板与避坑反例）；脚本会把 `--prompt` **原样直达模型**（不拼中文系统指令）。参数校验失败时错误 JSON 会附带 `allowed_parameters`，可直接照它一轮修正。
4. **优先走异步等待落盘**：推荐使用 `--async --wait --output ./result.png`，避免同步网关超时且能自动下载 `url` 或解码 `b64_json`（多图自动编号）；多图编辑使用 `--input` / `--image`（**严禁传 `--mask`**）。

## 命令一览

```bash
node scripts/image.mjs auth login --scope media.list_models,media.read_capabilities,media.generate,media.edit,media.jobs.read,media.files.upload,media.files.download
node scripts/image.mjs auth status
node scripts/image.mjs auth logout

# 实时模型与参数表（加 --format table 输出清晰 Markdown 表；未登录可加 --public）
node scripts/image.mjs capabilities --format table
node scripts/image.mjs capabilities --model gemini-nano-banana-3 --format table
node scripts/image.mjs capabilities --public --format table
node scripts/image.mjs models [--format table] [--public]

# 推荐：异步创建 + 自动轮询 + 一步落盘（超时返回 resume_command，不重复提交）
node scripts/image.mjs generate --prompt "..." --async --wait --output ./result.png [--model MODEL|auto] [--n 1] [--size 1024x1024] [--aspect-ratio 16:9] [--quality high] [--background transparent] [--output-format png] [--thinking-level medium] [--layer] [--layer-max-count 4] [--extra-param key=value]

# 同步生图与多参考图编辑（同步请求已放宽至 5 分钟超时；banana3 编辑也支持 --async --wait）
node scripts/image.mjs generate --prompt "..." [--model MODEL|auto] [--output ./result.png]
node scripts/image.mjs edit --input ./a.png,./b.png --prompt "..." [--model MODEL|auto] [--n 1] [--size 1024x1024] [--aspect-ratio 16:9] [--quality high] [--background transparent] [--output-format png] [--input-fidelity high] [--thinking-level medium] [--layer] [--layer-max-count 4] [--extra-param key=value] [--output ./edited.png]

# 异步任务查询、恢复轮询与下载
node scripts/image.mjs job JOB_ID
node scripts/image.mjs watch JOB_ID [--timeout 300] [--initial-delay 5] [--output ./result.png]
node scripts/image.mjs download JOB_ID --output ./result.png

# 检查更新与一键升级（升级前须征得用户确认）
node scripts/image.mjs check-update
node scripts/image.mjs upgrade [--force]
```

除 `auth login` 与 `--format table` 外，命令输出一行稳定 JSON。`auth login` 会先输出 `awaiting_browser`（验证地址与用户码），用户在浏览器批准后再输出 `authorized`。把验证地址和用户码原样展示给用户，等用户完成批准。

## 模型特长选型与画像（基线参考，以 `capabilities` 实时输出为准）

| 模型 ID | 厂商 | 参考价 | 最擅长场景 | 关键参数与避坑 |
| --- | --- | --- | --- | --- |
| `gpt-image-2.6` | OpenAI | ¥0.15/张 | **商业排版旗舰**：复杂中英文海报/菜单/UI、透明底 PNG/WebP、多图高保真编辑 | 宏到微结构 + 引号逐字文本；`quality`: `auto/low/medium/high`；禁 `mask` |
| `gpt-image-2.5` | OpenAI | ¥0.10/张 | 多轮连续改图、电商换背景、稳健版式 | 透明底配 `png`/`webp`；禁 `mask` |
| `gpt-image-2` | OpenAI | ¥0.10/张 | 高性价比中文海报、批量抽版式、透明底素材 | 同 GPT-Image 宏到微写法；禁 `mask` |
| `gemini-nano-banana-3` | Google | ¥0.15/张 | **多参考/高分/图层主力**：最多 14 图参考、比例直选（含 `21:9`/`8:1`）、`1k/2k/4k/8k`、思考档位、图层拆解 | **`n` 固定为 1**；支持 `--thinking-level`、`--layer`、`--layer-max-count 1..6`；支持 `--async` |
| `qwen-image-2.1` | 阿里云 | ¥0/张 | **免费/低成本试稿**：严格遵循精确尺寸（含 `720x1280`、`1280x720`） | **不支持透明底**（传 `transparent`/`opaque` 本地直接拦截）；`output_format` 不生效 |
| `grok-imagine-image-2.0` | xAI | 以实时为准 | 强风格创意探索、艺术插画、短标牌 | 须先查实时 `capabilities` 确认上线 |

## 生图与编辑 CLI 参数接口表

| CLI 标志 | API 字段 | 适用命令 | 可选值 / 校验与自动适配说明 |
| --- | --- | --- | --- |
| `--prompt` | `prompt` *(必填)* | `generate` / `edit` | 非空字符串，按原样直达模型 |
| `--model` | `model` | `generate` / `edit` | 在线模型 ID 或 `auto`；自动档按实时能力、硬约束与价格选型 |
| `--n` | `n` | `generate` / `edit` | `1..10` 整数（默认 `1`），按当前模型上限校验（如 `gemini-nano-banana-3` 限 `1`） |
| `--size` | `size` | `generate` / `edit` | 像素尺寸（如 `1024x1024`、`1280x720`）或比例（如 `16:9`），按模型实时枚举校验 |
| `--aspect-ratio` | 自动映射为 `size` | `generate` / `edit` | **不再盲发导致 400 的 `aspect_ratio`**：未明确声明支持时自动映射为当前模型最接近的合法 `size` |
| `--quality` | `quality` | `generate` / `edit` | 按模型自动对齐（`gpt-image-*`: `auto/low/medium/high`；`banana3`: `1k/2k/4k/8k`） |
| `--background` | `background` | `generate` / `edit` | `auto\|transparent\|opaque`；透明底禁用 `jpeg`，未传格式默认补 `png`；不支持透明底的模型本地拒绝 |
| `--output-format` | `output_format` | `generate` / `edit` | `png\|jpeg\|webp`；模型能力卡未声明时自动省略 |
| `--input-fidelity` | `input_fidelity` | `edit` | `low\|high`；仅 `edit` 发送，`generate` 自动省略 |
| `--thinking-level` | `thinking_level` | `generate` / `edit` | 仅声明支持的模型（`minimal\|medium\|high`） |
| `--layer` / `--layer-max-count` | `layer` / `layer_max_count` | `generate` / `edit` | 图层拆解布尔开关及 `1..6` 上限（需配合 `--layer=true`） |
| `--extra-param` | 自定义声明字段 | `generate` / `edit` | `key=value`（可重复），透传新模型声明字段（拒绝内部凭据/路由键） |
| `--input` / `--image` | `image[]` *(multipart)* | `edit` | 本地图片路径（可重复、逗号分隔或 JSON 数组） |
| `--async` / `--wait` | `POST /v1/images/jobs` + 轮询 | `generate` / `edit` | `--async` 返回任务 ID，叠加 `--wait` 自动轮询；`--timeout` 默认 300s |
| `--output` | 本地落盘路径 | `generate`/`edit`/`watch`/`download` | 自动下载签名 URL 或解码 `b64_json`，多图自动加 `-1`/`-2` 编号 |
| ⛔ `--mask` | *(主站已禁用)* | — | **星算全线禁止像素级遮罩重绘，带 `mask` 本地直接拦截** |

## 安全边界与授权恢复

- Token 只保存在本地状态目录（`0600`），绝不放进提示词、日志、仓库或安装脚本。
- 不接受 `--api-key`、`--group-id`、`--provider-id`、`--channel-id` 等内部路由参数。
- 遇到超时、断线或状态未知，禁止再次创建任务；有 `job_id` 时只运行 `watch JOB_ID` 恢复轮询。
- 返回 `auth_required` 或 `auth_recovery_required` 时停止生成并提示运行 `node scripts/image.mjs auth login`，不要改用宿主自带生图或占位结果。
- 遇到 `model_not_found` / `model_unavailable` / `model_not_allowed_for_key` 时，按错误中的 `hint` 先查 `capabilities --format table` 或重跑 `auth login` 刷新新模型授权。

## 版本更新提示与自升级

- 运行 `capabilities`、`models`、`generate`、`edit`、`watch`、`download` 或 `auth status` 时，脚本每 24 小时最多静默比对一次星算目录版本（超时 1.5 秒、失败静默跳过，绝不阻塞出图任务）。
- 若输出包含 `update_notice`，**先完成用户当前任务**，再在答复结尾顺带提醒新版及升级方式（在星算助手「工具管理 / 已安装技能」点一次重新注入/更新，或经用户同意后运行 `node scripts/image.mjs upgrade`）。**严禁未经用户确认擅自升级本地脚本**。
- 可随时主动运行 `node scripts/image.mjs check-update` 立即查新版（绕过 24 小时缓存）；确认要升级时运行 `node scripts/image.mjs upgrade`（优先走星算镜像 `dl.xsai5.xyz`，回落 GitHub raw，全量内存暂存校验通过后才原子覆盖，不触碰 `.xsai-runtime.json` 和 `auth.json`）。如需关闭自动检查可设 `XSAI_DISABLE_UPDATE_CHECK=1`。
