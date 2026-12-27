// image 技能与 video 技能共用同一份 runtime，坑也同源。这里锁住：
//   1. 含空格/中文路径下入口守卫仍然命中（静默失效回归）；
//   2. --wait=false / --async=false / --table=false 不会被当成真值；
//   3. --n 参加本地整数校验（张数直接决定扣费）；
//   4. 实时目录解析（model-api-reference.txt / api-models.txt / Relay capabilities）与家族兜底；
//   5. 能力感知动态选路、无提示词污染、禁止 mask 与透明底 PNG 校验；
//   6. plugin-catalog.json 安装清单完整性。
// 全部只读或纯离线 mock：不访问公网、不读取真实授权状态、不产生扣费。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  formatCapabilitiesTable,
  mergeMediaCatalog,
  parseApiModelsText,
  parseModelApiReference,
  resolveModelProfile
} from "../runtime/catalog.mjs";
import {
  buildImageRequest,
  chooseImageModel,
  listEditInputFiles,
  main,
  parseImageArgs,
  readProfiles
} from "../scripts/image.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_REFERENCE_TXT = `
## 怎么调

### 图像模型

> \`background: "transparent"\` 需要 \`output_format\` 为 \`png\` 或 \`webp\` —— JPEG 没有透明通道。

> ⛔ **不要发 \`mask\`**：带 \`mask\` 的图片请求一律返回 \`400\` 且**不计费**。

## 图像模型（2）

### \`gpt-image-2\`

GPT (图像) 2 · OpenAI

- 计费：¥0.15 / 张
- 端点：\`POST /v1/images/generations\`、\`POST /v1/images/edits\`（multipart，图生图）、\`POST /v1/images/jobs\`（异步）

| 字段 | 取值 | 发了会怎样 |
| --- | --- | --- |
| \`prompt\` *(必填)* | string | 按原样送达模型 |
| \`image\` | image[] | 按原样送达模型 |
| \`quality\` | auto \\| low \\| medium \\| high \\| standard \\| hd | 会照发，但不保证严格遵守 |
| \`output_format\` | png \\| jpeg \\| webp | 会照发，但不保证严格遵守 |
| \`background\` | auto \\| transparent \\| opaque | 会照发，但不保证严格遵守 |
| \`input_fidelity\` | low \\| high | 会照发，但不保证严格遵守 |

> 透明背景需要 \`output_format\` 为 \`png\` 或 \`webp\`。

### \`gpt-image-2.6\`

GPT (图像) 2.6 · OpenAI

- 计费：¥0.25 / 张
- 端点：\`POST /v1/images/generations\`、\`POST /v1/images/edits\`（multipart，图生图）、\`POST /v1/images/jobs\`（异步）

| 字段 | 取值 | 发了会怎样 |
| --- | --- | --- |
| \`prompt\` *(必填)* | string | 按原样送达模型 |
| \`output_format\` | png \\| jpeg \\| webp | 会照发，但不保证严格遵守 |
| \`background\` | auto \\| transparent \\| opaque | 会照发，但不保证严格遵守 |
`;

const SAMPLE_API_MODELS_TXT = `
# 星算AI · 当前可调用模型

## 可调用模型（共 4 条）

## Claude Opus 5
- 模型 ID（调用时填这个）：claude-opus-5
- 模型家族：Anthropic
- 能力：文本、流式、函数调用
- 可用性：可用

## Gemini 3.1 极速 (图像)
- 模型 ID（调用时填这个）：gemini-3.1-flash-image
- 模型家族：Google
- 能力：图像生成、图片编辑
- 计费方式：按次计费
- 出图价格：¥0.15 / 张
- 单次价格：¥0.15 / 次
- 可用性：可用

## GPT (图像) 2
- 模型 ID（调用时填这个）：gpt-image-2
- 模型家族：OpenAI
- 能力：图像生成、图片编辑
- 单次价格：¥0.15 / 次
- 可用性：可用

## GPT (图像) 2.6
- 模型 ID（调用时填这个）：gpt-image-2.6
- 模型家族：OpenAI
- 能力：图像生成、图片编辑
- 单次价格：¥0.25 / 次
- 可用性：可用

---
生成时间：2026-12-14T00:00:00.000Z
`;

function runCli(cwd, args) {
  return spawnSync(process.execPath, [path.join(cwd, "scripts", "image.mjs"), ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, XSAI_IMAGE_STATE_DIR: path.join(os.tmpdir(), "xsai-image-test-no-state") }
  });
}

test("含空格和中文的安装路径下 CLI 仍然会执行", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xsai image 技能-"));
  try {
    for (const part of ["scripts", "runtime", "references"]) {
      fs.cpSync(path.join(ROOT, part), path.join(dir, part), { recursive: true });
    }
    const result = runCli(dir, ["help"]);
    assert.equal(result.status, 0, `stderr=${result.stderr}`);
    assert.notEqual(result.stdout.trim(), "", "stdout 为空说明入口守卫没命中");
    assert.match(result.stdout, /xsai-image auth\|models\|capabilities\|generate/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("普通路径下 CLI 也要正常输出", () => {
  const result = runCli(ROOT, ["help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /xsai-image auth\|models\|capabilities\|generate/);
});

test("--wait=false / --async=false / --table=false 必须是假值", () => {
  assert.equal(parseImageArgs(["--wait=false"]).wait, false);
  assert.equal(parseImageArgs(["--async=false"]).async, false);
  assert.equal(parseImageArgs(["--table=false"]).table, false);
  assert.equal(parseImageArgs(["--async"]).async, true);
  assert.equal(parseImageArgs(["--wait"]).wait, true);
  assert.equal(parseImageArgs(["--table"]).format, "table");
});

test("--async 能切到异步任务接口的参数识别", () => {
  const args = parseImageArgs(["generate", "--prompt", "x", "--async"]);
  assert.equal(args.command, "generate");
  assert.equal(args.async, true);
});

test("支持多张编辑参考图重复传参或逗号分隔", () => {
  const repeated = parseImageArgs(["edit", "--input", "a.png", "--input", "b.png", "--prompt", "merge"]);
  assert.deepEqual(listEditInputFiles(repeated), ["a.png", "b.png"]);
  const comma = parseImageArgs(["edit", "--image", "a.png, b.png", "--prompt", "merge"]);
  assert.deepEqual(listEditInputFiles(comma), ["a.png", "b.png"]);
});

test("--n 必须是 1～10 的整数", () => {
  for (const value of ["abc", "0", "11", "2.5", "-1"]) {
    assert.throws(
      () => buildImageRequest({ prompt: "x", n: value }, { profiles: [] }),
      (error) => error.code === "invalid_request",
      `n=${JSON.stringify(value)} 应该被本地拒绝`
    );
  }
});

test("--n 合法值和缺省值都照常通过", () => {
  assert.equal(buildImageRequest({ prompt: "x" }, { profiles: [] }).n, 1);
  assert.equal(buildImageRequest({ prompt: "x", n: "3" }, { profiles: [] }).n, 3);
  assert.equal(buildImageRequest({ prompt: "x", n: 10 }, { profiles: [] }).n, 10);
});

test("内部凭据参数一律拒绝", () => {
  for (const key of ["api-key", "api_key", "group-id", "provider-id"]) {
    assert.throws(
      () => buildImageRequest({ prompt: "x", [key]: "leak" }, { profiles: [] }),
      (error) => error.code === "unsupported_option"
    );
  }
});

test("禁止向 prompt 拼接中文元指令，且透明底校验与新增参数透传生效", async () => {
  const profiles = await readProfiles();
  const req = buildImageRequest(
    {
      prompt: "Minimalist coffee cup badge",
      model: "gpt-image-2.6",
      background: "transparent",
      "input-fidelity": "high",
      "aspect-ratio": "1:1"
    },
    { profiles }
  );
  assert.equal(req.prompt, "Minimalist coffee cup badge");
  assert.doesNotMatch(req.prompt, /模型专用制作约束/);
  assert.equal(req.background, "transparent");
  assert.equal(req.output_format, "png");
  assert.equal(req.input_fidelity, undefined);
  assert.equal(req.aspect_ratio, undefined);

  const editReq = buildImageRequest(
    {
      prompt: "Keep logo and change background",
      model: "gpt-image-2.6",
      background: "transparent",
      "input-fidelity": "high",
      "aspect-ratio": "1:1"
    },
    { profiles, operation: "edit" }
  );
  assert.equal(editReq.input_fidelity, "high");
  assert.equal(editReq.aspect_ratio, undefined);

  assert.throws(
    () => buildImageRequest({ prompt: "x", background: "transparent", "output-format": "jpeg" }, { profiles }),
    (error) => error.code === "invalid_request"
  );
});

test("本地默认拦截 --mask（仅当实时能力明确支持时才放行）", () => {
  assert.throws(
    () => buildImageRequest({ prompt: "改一下颜色", mask: "./mask.png" }),
    (error) => error.code === "unsupported_option"
  );
  const futureReq = buildImageRequest(
    { prompt: "局部重绘", model: "future-mask-img", mask: "./mask.png" },
    { availableModels: [{ id: "future-mask-img", available: true, supports_mask: true }] }
  );
  assert.equal(futureReq.model, "future-mask-img");
});

test("自动档使用真实首选模型，手动档保持指定值", () => {
  const prompt = "fixture";
  assert.equal(buildImageRequest({ prompt, model: "auto" }).model, buildImageRequest({ prompt }).model);
  assert.notEqual(buildImageRequest({ prompt, model: "auto" }).model, "auto");
  assert.equal(buildImageRequest({ prompt, model: "manual" }).model, "manual");
});

test("能力感知动态路由：旧模型下线时不写死不报错，按在线特长选型", async () => {
  const profiles = await readProfiles();
  const liveOnline = [
    { id: "gpt-image-2", available: true, supports_edit: true, supports_transparent: true },
    { id: "gpt-image-2.5", available: true, supports_edit: true, supports_transparent: true },
    { id: "gpt-image-2.6", available: true, supports_edit: true, supports_transparent: true },
    { id: "gemini-3.1-flash-image", available: true, supports_edit: true, supports_transparent: false }
  ];

  // 不含已下线的 grok-imagine-image-2.0，默认选择在线旗舰 gpt-image-2.6
  const creativePick = chooseImageModel({ prompt: "赛博朋克概念插画", availableModels: liveOnline, profiles });
  assert.equal(creativePick.model, "gpt-image-2.6");

  // 写实摄影优先在线的 gemini-3.1-flash-image
  const photoPick = chooseImageModel({ prompt: "写实产品摄影图，桌面自然光", availableModels: liveOnline, profiles });
  assert.equal(photoPick.model, "gemini-3.1-flash-image");

  // 如果 gemini-3.1-flash-image 临时下线，自动回落到在线可用模型
  const noGemini = liveOnline.filter((m) => m.id !== "gemini-3.1-flash-image");
  const fallbackPhotoPick = chooseImageModel({ prompt: "写实产品摄影图", availableModels: noGemini, profiles });
  assert.ok(noGemini.some((m) => m.id === fallbackPhotoPick.model));

  // 低预算海报优先 gpt-image-2
  const budgetPosterPick = chooseImageModel({ prompt: "便宜点的中文活动海报", availableModels: liveOnline, profiles });
  assert.equal(budgetPosterPick.model, "gpt-image-2");

  // 全新未知模型上线时照样路由到在线新模型
  const brandNewOnly = [{ id: "brandnew-image-v9", available: true, supports_edit: true }];
  assert.equal(chooseImageModel({ prompt: "海报", availableModels: brandNewOnly, profiles }).model, "brandnew-image-v9");
});

test("主站参考与可调用目录解析、过滤聊天模型、家族兜底与表格渲染", async () => {
  const profiles = await readProfiles();
  const refDoc = parseModelApiReference(SAMPLE_REFERENCE_TXT);
  assert.equal(refDoc.image.notes.length, 2);
  assert.match(refDoc.image.notes[1], /不要发.*mask/);
  assert.equal(refDoc.image.models.length, 2);
  const qualityParam = refDoc.image.models[0].parameters.find((p) => p.field === "quality");
  assert.equal(qualityParam.values, "auto | low | medium | high | standard | hd");

  const apiDoc = parseApiModelsText(SAMPLE_API_MODELS_TXT);
  assert.equal(apiDoc.generated_at, "2026-12-14T00:00:00.000Z");

  // 模拟 Relay /v1/models 混入聊天模型，mergeMediaCatalog 必须过滤掉聊天模型
  const catalog = mergeMediaCatalog({
    mediaType: "image",
    relayCapabilities: {
      data: [
        { id: "gpt-image-2.6", available: true },
        { id: "gpt-image-3", available: true },
        { id: "brandnew-art-x", available: true }
      ]
    },
    relayModels: {
      data: [
        { id: "claude-opus-5", owned_by: "anthropic" },
        { id: "gemini-3.1-flash-image", owned_by: "google" }
      ]
    },
    apiModelsDoc: apiDoc,
    apiReferenceDoc: refDoc,
    profileDoc: profiles
  });

  const ids = catalog.models.map((m) => m.id);
  assert.ok(!ids.includes("claude-opus-5"), "聊天模型绝不能混入图像目录");
  assert.ok(ids.includes("gemini-3.1-flash-image"));
  assert.equal(resolveModelProfile("gpt-image-3", profiles).match, "family_fallback");
  assert.equal(resolveModelProfile("gemini-nano-banana-3", profiles).match, "exact");
  assert.equal(resolveModelProfile("gemini-nano-banana-4", profiles).match, "family_fallback");
  assert.equal(resolveModelProfile("brandnew-art-x", profiles).match, "live_only");

  const markdown = formatCapabilitiesTable(catalog);
  assert.match(markdown, /星算实时生图模型与参数接口表/);
  assert.match(markdown, /gpt-image-2\.6/);
  assert.match(markdown, /禁止使用|不要发.*mask/);
});

test("capabilities --public --format table 无需登录即可拉取并渲染实时表", async () => {
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/model-api-reference.txt")) {
      return new Response(SAMPLE_REFERENCE_TXT, { status: 200 });
    }
    if (href.endsWith("/api-models.txt")) {
      return new Response(SAMPLE_API_MODELS_TXT, { status: 200 });
    }
    throw new Error(`unexpected url: ${href}`);
  };
  const result = await main(["capabilities", "--public", "--format", "table"], mockFetch);
  assert.equal(typeof result._rawText, "string");
  assert.match(result._rawText, /gpt-image-2\.6/);
  assert.match(result._rawText, /gemini-3\.1-flash-image/);
});

test("generate 与 edit 在自动模式下先拉实时能力卡再干净提交", async () => {
  const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "xsai-image-mock-state-"));
  const prevEnv = process.env.XSAI_IMAGE_STATE_DIR;
  process.env.XSAI_IMAGE_STATE_DIR = tempStateDir;
  const imgFile = path.join(tempStateDir, "src.png");
  fs.writeFileSync(imgFile, Buffer.from("png-bytes"));
  fs.writeFileSync(
    path.join(tempStateDir, "auth.json"),
    JSON.stringify({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_test_123",
      scopes: ["media.list_models", "media.read_capabilities", "media.generate", "media.edit"]
    })
  );

  const recorded = [];
  const mockFetch = async (url, init = {}) => {
    const href = String(url);
    if (href.endsWith("/api/external/v1/device/token")) {
      return new Response(JSON.stringify({ access_token: "at_test_123", refresh_token: "rt_test_456", expires_in: 3600 }), { status: 200 });
    }
    if (href.endsWith("/v1/images/capabilities")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-image-2.6", available: true, supports_edit: true, supports_transparent: true }] }), { status: 200 });
    }
    if (href.endsWith("/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-image-2.6" }, { id: "claude-opus-5" }] }), { status: 200 });
    }
    if (href.endsWith("/model-api-reference.txt")) {
      return new Response(SAMPLE_REFERENCE_TXT, { status: 200 });
    }
    if (href.endsWith("/api-models.txt")) {
      return new Response(SAMPLE_API_MODELS_TXT, { status: 200 });
    }
    if (href.endsWith("/v1/images/generations")) {
      recorded.push({ endpoint: "generations", headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ created: 1, data: [{ url: "https://api.xsai5.xyz/v1/media/out.png" }] }), { status: 200 });
    }
    if (href.endsWith("/v1/images/edits")) {
      recorded.push({ endpoint: "edits", headers: init.headers, model: init.body.get("model"), prompt: init.body.get("prompt"), images: init.body.getAll("image").length });
      return new Response(JSON.stringify({ created: 1, data: [{ url: "https://api.xsai5.xyz/v1/media/edit.png" }] }), { status: 200 });
    }
    throw new Error(`unexpected url: ${href}`);
  };

  try {
    await main(["generate", "--prompt", "干净海报标题 'HELLO'", "--background", "transparent"], mockFetch);
    assert.equal(recorded[0].endpoint, "generations");
    assert.equal(recorded[0].body.model, "gpt-image-2.6");
    assert.equal(recorded[0].body.prompt, "干净海报标题 'HELLO'");
    assert.equal(recorded[0].body.output_format, "png");
    assert.equal(recorded[0].headers["x-xsai-media-routing"], "auto");

    await main(["edit", "--input", imgFile, "--prompt", "只把背景换成夜间霓虹"], mockFetch);
    assert.equal(recorded[1].endpoint, "edits");
    assert.equal(recorded[1].model, "gpt-image-2.6");
    assert.equal(recorded[1].prompt, "只把背景换成夜间霓虹");
    assert.equal(recorded[1].images, 1);
  } finally {
    if (prevEnv === undefined) delete process.env.XSAI_IMAGE_STATE_DIR;
    else process.env.XSAI_IMAGE_STATE_DIR = prevEnv;
    fs.rmSync(tempStateDir, { recursive: true, force: true });
  }
});

test("plugin-catalog.json 安装文件清单完整且包含 catalog.mjs、model-profiles.json 与 prompt-playbook.md", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin-catalog.json"), "utf8"));
  const files = catalog?.install_payload?.files || [];
  assert.ok(files.includes("runtime/catalog.mjs"), "install_payload.files 必须包含 runtime/catalog.mjs");
  assert.ok(files.includes("references/model-profiles.json"));
  assert.ok(files.includes("references/prompt-playbook.md"));
  for (const rel of files) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `清单文件缺失: ${rel}`);
  }
});
