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
   - `capabilities` / `models` 会实时融合 Relay 账户能力卡（`/v1/images/capabilities` + 过滤后的图像 `/v1/models`）、星算主站实时参数参考（`model-api-reference.txt`）、主站可调用清单（`api-models.txt`）以及 `references/model-profiles.json`。
   - **不再混入聊天/嵌入模型**；一切可用性与参数最终以实时输出为准。
2. **按任务特点选最擅长的在线模型**：结合下方「模型特长选型表」与实时状态决定 `--model`，或省略 `--model` / 传 `--model auto` 由脚本按实时能力自动选型。
3. **按所选模型官方公式撰写干净 `--prompt`**：脚本会把 `--prompt` **原样直达模型**（不会拼接中文系统指令），请把模型官方公式和材质/布局要求直接体现在你写的提示词里。
4. **对照实时参数表传参提交**：遇到较慢或批量生图优先加 `--async`；多图编辑使用 `--input` / `--image`（**严禁传 `--mask`**）。

## 命令一览

```bash
node scripts/image.mjs auth login --scope media.list_models,media.read_capabilities,media.generate,media.edit,media.jobs.read,media.files.upload,media.files.download
node scripts/image.mjs auth status
node scripts/image.mjs auth logout

# 实时模型与参数表（加 --format table 输出清晰 Markdown 表；未登录可加 --public）
node scripts/image.mjs capabilities --format table
node scripts/image.mjs capabilities --model gpt-image-2.6 --format table
node scripts/image.mjs capabilities --public --format table
node scripts/image.mjs models [--format table] [--public]

# 生图与多参考图编辑
node scripts/image.mjs generate --prompt "..." [--model MODEL|auto] [--n 1] [--size 1024x1024] [--aspect-ratio 16:9] [--quality high] [--background transparent] [--output-format png] [--input-fidelity high] [--async]
node scripts/image.mjs edit --input ./a.png,./b.png --prompt "..." [--model MODEL|auto] [--n 1] [--size 1024x1024] [--quality high] [--background transparent] [--output-format png] [--input-fidelity high]

# 异步任务查询与下载
node scripts/image.mjs job JOB_ID
node scripts/image.mjs download JOB_ID --output ./result.png
```

除 `auth login` 与 `--format table` 外，命令输出一行稳定 JSON。`auth login` 会先输出一行 `awaiting_browser`（验证地址与用户码），用户在浏览器批准后再输出一行 `authorized`。把验证地址和用户码原样展示给用户，等用户完成批准。

## 模型特长选型与官方/社区画像（基线参考，以 `capabilities` 实时输出为准）

完整结构化画像与新模型家族兜底规则见 `references/model-profiles.json`。

| 模型 ID | 厂商 | 站内参考价 | 最擅长场景 | 官方提示词公式与关键规则 | 社区真实避坑 |
| --- | --- | --- | --- | --- | --- |
| `gpt-image-2.6` | OpenAI | ¥0.25/张 | **首选商业旗舰**：复杂中英文海报/菜单/UI、透明底素材（PNG/WebP）、多图高保真编辑、角色三视图设定；速度较前代快约 50% | `[背景环境] → [核心主体] → [材质与布局] → [引号逐字文本与约束]`；改图写清「变什么+保什么」，用具体材质词替代 `8k` | 默认易带“干净数码光泽”，写实胶片感需明写颗粒与自然光；极小字号长段落仍可能退化 |
| `gpt-image-2.5` | OpenAI | ¥0.25/张 | 多轮连续改图（背景干净、风格漂移小）、已有稳定 2.5 模板的商业物料 | 同 GPT Image 宏到微公式；多图保结构用 `--input-fidelity high` | 同价位下新任务通常优先用更快的 `gpt-image-2.6` |
| `gpt-image-2` | OpenAI | ¥0.15/张 | **性价比商业排版主力**（比 2.5/2.6 便宜 40%）：常规中文海报、电商主图、信息图、透明底 PNG、批量抽版式 | 同 GPT Image 宏到微公式；引号标明逐字文字与位置 | 长段落小字需回读核对；多轮改图稳定性略弱于 2.5/2.6 |
| `gemini-3.1-flash-image` | Google | ¥0.15/张 | **写实摄影/多参考融合/分镜**：商品实拍感、最多约 5 角色一致性、现实世界常识/科普配图、极速自然语言改图 | `[生成指令] + [主体动作] + [场景环境] + [构图/镜头/风格/画幅]`；像给设计师口述一样写完整句子，不堆逗号标签 | 长段文字和复杂中文表格精度不如 GPT-Image；冲突约束太多会漏细节；不支持原生透明底优先选 GPT-Image |
| `grok-imagine-image-2.0` | xAI | 以实时为准 | **强风格探索**：创意自由度高、艺术插画、短标牌文字（上线状态需以实时 `capabilities` 为准） | `[主体构图] + [显式艺术风格/媒介] + [镜头布光] + [引号短文字]`；无内置风格预设，风格必须明文写出 | 编辑模式传参考图后画幅可能被输入图覆盖；主站通道会变动，务必先查实时 `capabilities` |

## 生图与编辑 CLI / API 参数接口表

| CLI 标志 | API 字段 | 适用命令 | 可选值 / 校验 | 站内生效与避坑说明 |
| --- | --- | --- | --- | --- |
| `--prompt` | `prompt` *(必填)* | `generate` / `edit` | 非空字符串 | **按原样直达模型**，脚本不追加隐藏元指令 |
| `--model` | `model` | `generate` / `edit` | 在线模型 ID 或 `auto` | 省略或 `auto` 时先拉实时能力卡按特长与硬约束选型；仅中转确认选路失败且未发出请求时才尝试同组不涨价备选 |
| `--n` | `n` | `generate` / `edit` | `1..8` 整数（默认 `1`） | 本地强校验，非整数或越界报 `invalid_request`；**直接决定扣费张数**，主站严格生效 |
| `--size` | `size` | `generate` / `edit` | 如 `1024x1024` | 会照发给上游，但不保证所有模型严格遵守 |
| `--aspect-ratio` | `aspect_ratio` | `generate` / `edit` | 如 `16:9` / `1:1` / `9:16` | 按模型实时能力透传 |
| `--quality` | `quality` | `generate` / `edit` | `auto\|low\|medium\|high\|standard\|hd` | 会照发，但不保证所有模型严格遵守 |
| `--background` | `background` | `generate` / `edit` | `auto\|transparent\|opaque` | **透明底必须配 `png` 或 `webp`**；若与 `--output-format jpeg` 混用本地直接拒绝；未指定格式时自动补 `png` |
| `--output-format` | `output_format` | `generate` / `edit` | `png\|jpeg\|webp` | 透明背景仅支持 `png` / `webp` |
| `--input-fidelity` | `input_fidelity` | `generate` / `edit` | `low\|high` | 图生图保原主体细节时设为 `high` |
| `--response-format` | `response_format` | `generate` / `edit` | 按实时能力支持 | 透传服务端 |
| `--input` / `--image` | `image[]` *(multipart)* | `edit` | 本地文件路径（可重复传参、逗号分隔或 JSON 数组） | 支持多张参考图；在 `edit` 中可按图序描述修改关系 |
| `--async` | `POST /v1/images/jobs` | `generate` | 布尔字面量 `true\|false` | 绕开同步接口 30 秒整体超时，拿到 `job_id` 后用 `job` / `download` 取回，勿重复提交 |
| ⛔ `--mask` | *(主站已禁用)* | — | **禁止使用** | **星算全线图片能力不做像素级遮罩重绘，带 `mask` 一律返回 400**。CLI 默认本地直接拦截；要改局部请传原图并在 `--prompt` 中写明保留内容 |

布尔标志（`--wait` / `--async` / `--no-open` / `--public` / `--table`）只接受 `true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off`，`--async=false` 是真的关闭。

## 安全边界与授权恢复

- 只读查看目录用 `node scripts/image.mjs auth login --scope media.list_models,media.read_capabilities`；执行生成/编辑需要完整权限（不带 `--scope` 运行 `auth login` 默认申请整套官方权限，由同一个共享 Grant 管理）。
- Token 只保存在本地状态目录（`0600`），绝不放进提示词、日志、仓库或安装脚本。
- 不接受 `--api-key`、`--group-id`、`--provider-id` 等内部路由参数。
- 遇到超时、断线或状态未知，禁止再次创建任务；有 `job_id` 时只查询原任务，失败不自动换模型重试。
- 返回 `auth_required` 或 `auth_recovery_required` 时停止生成并提示运行 `node scripts/image.mjs auth login`，不要改用宿主自带生图或占位结果。

## 费用与结果

生图请求按星算账户当前模型和分组规则计费，不在 Skill 侧重复设置确认开关。结果 URL 是短时、绑定用户和授权 Grant 的签名地址；应立即下载到用户指定目录，不要长期转发 URL。

## 版本更新提示

- 运行 `capabilities`、`models` 或 `auth status` 时，脚本每 24 小时最多静默比对一次星算目录版本（超时 1.5 秒、失败静默跳过，绝不阻塞出图任务）。
- 若输出包含 `update_notice`（或在 `--format table` 末尾附带更新提示），**先完成用户当前的生图/编辑任务**，再在答复结尾顺带提醒用户有新版及一键更新方式，绝不打断干活，也绝不擅自修改本地脚本。
- 如需关闭自动检查，可设置环境变量 `XSAI_DISABLE_UPDATE_CHECK=1`。
