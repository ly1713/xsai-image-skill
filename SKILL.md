---
name: xsai-image-skill
description: 用户要画图、生成图片、做海报、配图、设计 logo/图标/头像/封面、P 图、改图、图生图或编辑图片时使用；通过星算中转调用生图与编辑模型并下载结果。Use when the user asks to generate, draw, design, or edit any image, picture, poster, logo, icon, avatar, or cover.
---

# 星算外部生图 Skill

这是面向外部 Agent 的受限 Token 生图工具，不使用长期分组 Key，也不修改桌面端内置技能。所有真实生成都会按星算账户当前模型和分组规则计费。

默认省略 `--model` 或传 `--model auto`。明确指定模型时固定该模型。自动档仅在中转确认选路失败且尚未发出生成请求时尝试同组、不涨价的备选。遇到超时、断线或状态未知，禁止再次创建任务。有任务 ID 时只查询原任务。

## 安全边界

- 首次使用运行 `node scripts/image.mjs auth login --scope media.list_models,media.read_capabilities`，只读授权可以查看目录。
- 需要生成、编辑、上传或下载时，重新申请整套官方 Skill 权限；授权由同一个共享 Grant 管理，不再为每个 Skill 单独维护权限。
- Token 只由本地状态目录保存轮换后的 refresh token，文件权限为 `0600`；绝不把 Token 放进提示词、日志、仓库或安装脚本。
- 不接受 `--api-key`、`--group-id`、`--provider-id` 等内部路由参数；模型和分组由 relay 根据授权决定。
- 生成失败不自动换模型重试，不把上游响应、文件绝对路径或签名 URL 写入错误消息。

## 命令

```bash
node scripts/image.mjs auth login --scope media.list_models,media.read_capabilities,media.generate,media.edit,media.jobs.read,media.files.upload,media.files.download
node scripts/image.mjs auth status
node scripts/image.mjs auth logout
node scripts/image.mjs models
node scripts/image.mjs generate --prompt "..." [--model MODEL] [--n 1] [--async]
node scripts/image.mjs edit --input ./source.png --prompt "..." [--mask ./mask.png]
node scripts/image.mjs job JOB_ID
node scripts/image.mjs download JOB_ID --output ./result.png
```

除 `auth login` 外，命令输出一行稳定 JSON。`auth login` 会先输出一行 `awaiting_browser`（验证地址与用户码），
用户在浏览器批准后再输出一行 `authorized`。把验证地址和用户码原样展示给用户，等用户完成批准。

`generate` 默认走同步接口，请求整体 30 秒超时。较慢的模型应在首次提交时就用
`--async` 走异步任务接口，拿到 `job_id` 后用 `job` 查询、`download` 取回，不要重复提交。

`--n` 取 1～8 的整数，非整数或越界会在本地直接报 `invalid_request`，不会把 `null` 发给服务端
（张数直接决定扣费，务必先确认）。布尔标志（`--wait` / `--async` / `--no-open`）只接受
`true`/`false` 一类字面量，`--async=false` 是真的关闭。

## 未登录与授权失效

- 命令返回 `auth_required` 时，说明当前设备还没有星算账户授权。先运行 `node scripts/image.mjs auth login`，把输出里的验证地址和用户码原样展示给用户，等用户完成浏览器授权后重试。
- 命令返回 `auth_recovery_required` 时，说明授权已过期、被撤销或账户已切换。运行同一条 `auth login` 重新授权，不要声称服务故障。
- 两种情况下都停止生成：不要改用宿主自带生图、不要切换其它模型或服务商、不要拿占位结果冒充完成。

## 模型提示词路由

先读取 `references/model-profiles.json` 和实时 `/v1/images/capabilities`，再选模型。需要可读文字、海报或精确排版优先 `gpt-image-2`；写实场景、多参考融合优先 `gemini-3.1-flash-image`；自然语言创意和风格探索可选 `grok-imagine-image-2.0`。画像是提示词建议，不是权限或价格真相。

## 费用与结果

生图请求按星算账户当前模型和分组规则计费，不在 Skill 侧重复设置确认开关。结果 URL 是短时、绑定用户和授权 Grant 的签名地址；应立即下载到用户指定目录，不要长期转发 URL。
