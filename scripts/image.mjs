#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PUBLIC_API_MODELS_PATH,
  PUBLIC_MODEL_API_REFERENCE_PATH,
  extractRelayCapabilityHints,
  fetchPublicText,
  formatCapabilitiesTable,
  mergeMediaCatalog,
  parseApiModelsText,
  parseModelApiReference,
  resolveModelProfile
} from "../runtime/catalog.mjs";
import { createExternalSkillRuntime } from "../runtime/runtime.mjs";

const CLIENT_ID = "xsai-external-skills";
const CONSUMER_CLIENT_ID = "xsai-image-skill";
const SKILL_VERSION = "1.5.1";
const SKILL_REPOSITORY = "ly1713/xsai-image-skill";
const DEFAULT_BASE_URL = process.env.XSAI_IMAGE_BASE_URL || "https://api.xsai5.xyz";
const DEFAULT_AUTH_BASE_URL = process.env.XSAI_IMAGE_AUTH_BASE_URL || "https://xsai5.xyz";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_PATH = path.join(ROOT, "references", "model-profiles.json");
const DEFAULT_SCOPES = ["media.list_models", "media.read_capabilities"];
// 该技能真正要用到的全部权限。auth login 不带 --scope 时按这个申请,避免
// "登录成功但调用 403,还得再授权一次"的往返。
const EXECUTION_SCOPES = ["media.generate", "media.edit", "media.jobs.read", "media.files.upload", "media.files.download"];
const FULL_SCOPES = [...DEFAULT_SCOPES, ...EXECUTION_SCOPES];
const runtime = createExternalSkillRuntime({
  clientId: CLIENT_ID,
  consumerClientId: CONSUMER_CLIENT_ID,
  cliCommand: "node scripts/image.mjs",
  skillId: "xsai-image-skill",
  skillVersion: SKILL_VERSION,
  skillRepository: SKILL_REPOSITORY,
  defaultBaseUrl: DEFAULT_BASE_URL,
  defaultAuthBaseUrl: DEFAULT_AUTH_BASE_URL,
  // 安装器写下的「客户端当时连的那对地址」就在技能根目录里。授权状态目录按这对
  // 地址命名，缺了它，开发实例里客户端写进的授权技能永远找不到。
  configDir: ROOT,
  stateEnv: "XSAI_IMAGE_STATE_DIR",
  stateName: "xsai",
  defaultScopes: FULL_SCOPES
});
const {
  readState,
  tokenFromRefresh,
  apiRequest,
  downloadFile
} = runtime;

const BOOLEAN_FLAGS = new Set(["wait", "no-open", "async", "public", "refresh", "table"]);
const REPEATED_ARRAY_FLAGS = new Set(["input", "image", "images"]);
const MIME_BY_EXTENSION = Object.freeze({
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
});

// 布尔标志只认 true/false 这类字面量。以前 `--wait=false` 走通用 `--x=y` 分支，
// 存进去的是字符串 "false"（真值），等于「写 false 反而开启」。
const FALSE_LITERALS = new Set(["false", "0", "no", "off"]);
const TRUE_LITERALS = new Set(["true", "1", "yes", "on"]);

function booleanValue(raw, flag) {
  const text = String(raw).trim().toLowerCase();
  if (TRUE_LITERALS.has(text)) return true;
  if (FALSE_LITERALS.has(text)) return false;
  throw Object.assign(new Error(`--${flag} 只接受 true/false，收到 ${JSON.stringify(raw)}`), { code: "invalid_request" });
}

function pushArgValue(args, name, value) {
  if (!REPEATED_ARRAY_FLAGS.has(name) || args[name] === undefined) {
    args[name] = value;
    return;
  }
  if (Array.isArray(args[name])) {
    args[name].push(value);
  } else {
    args[name] = [args[name], value];
  }
}

function parseImageArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (!token.startsWith("--")) { args._.push(token); continue; }
    const body = token.slice(2);
    const equal = body.indexOf("=");
    const name = equal >= 0 ? body.slice(0, equal) : body;
    if (BOOLEAN_FLAGS.has(name)) {
      if (equal >= 0) { args[name] = booleanValue(body.slice(equal + 1), name); continue; }
      const next = argv[i + 1] === undefined ? undefined : String(argv[i + 1]).trim().toLowerCase();
      if (next !== undefined && (TRUE_LITERALS.has(next) || FALSE_LITERALS.has(next))) { args[name] = booleanValue(argv[++i], name); continue; }
      args[name] = true; continue;
    }
    if (equal >= 0) { pushArgValue(args, name, body.slice(equal + 1)); continue; }
    const value = argv[i + 1] && !String(argv[i + 1]).startsWith("--") ? argv[++i] : true;
    pushArgValue(args, name, value);
  }
  args.command = args._[0] || "help";
  args.subcommand = args._[1] || "";
  if (args.table === true && !args.format) args.format = "table";
  return args;
}

function resolveProfileCompat(profiles, modelId) {
  if (!modelId || !profiles) return { match: "live_only", profile: null };
  if (Array.isArray(profiles)) {
    const found = profiles.find((item) => item?.model_id === modelId) || null;
    return { match: found ? "exact" : "live_only", profile: found };
  }
  return resolveModelProfile(modelId, profiles);
}

function chooseImageModel({
  prompt = "",
  model = "",
  availableModels = null,
  profiles = null,
  operation = "generate",
  background = ""
} = {}) {
  if (model && model !== "auto") return { model: String(model), reason: "用户指定模型" };
  const text = String(prompt || "").toLowerCase();
  const wantsBudget = /(便宜|省钱|低价|性价比|草稿|试画|测试|cheap|budget|draft|economy)/i.test(text);
  const wantsTextLayout =
    String(background).toLowerCase() === "transparent" ||
    /(文字|文本|海报|菜单|logo|标志|排版|包装|ui|界面|图表|信息图|标题|透明|贴纸|图标|infographic|poster|typography|label|menu|icon|sticker|transparent)/i.test(text);
  const wantsPhotoreal = /(写实|照片|摄影|实拍|产品|人像|分镜|参考|融合|一致|科普|图解|photoreal|photo|product|portrait|reference|storyboard|realistic)/i.test(text);
  const wantsCreative = /(创意|风格|插画|艺术|概念|霓虹|涂鸦|赛博|油画|探索|creative|illustration|concept|art|style|explore)/i.test(text);

  if (Array.isArray(availableModels) && availableModels.length > 0) {
    let pool = availableModels
      .map((item) => {
        const id = String(item?.id || item?.model || item?.model_id || "").trim();
        if (!id) return null;
        const resolved = item?.profile ? { match: item.profile_match || "exact", profile: item.profile } : resolveProfileCompat(profiles, id);
        return { ...item, id, profile: resolved.profile, profile_match: resolved.match };
      })
      .filter((item) => item && item.available !== false);

    if (!pool.length) {
      return { model: null, reason: "当前授权下没有可用图像模型" };
    }

    if (String(background).toLowerCase() === "transparent") {
      const transparentPool = pool.filter(
        (m) => m.supports_transparent === true || m.profile?.routing_signals?.supports_transparent === true
      );
      if (transparentPool.length) pool = transparentPool;
    }

    if (operation === "edit") {
      const editPool = pool.filter(
        (m) =>
          m.supports_edit === true ||
          m.profile?.routing_signals?.supports_edit === true ||
          (Array.isArray(m.endpoints) && m.endpoints.some((ep) => String(ep).includes("edits")))
      );
      if (editPool.length) pool = editPool;
    }

    let best = pool[0];
    let bestScore = -Infinity;
    let bestReason = `从当前实时可用模型中选择 ${best.id}`;

    for (const candidate of pool) {
      const id = candidate.id;
      const signals = candidate.profile?.routing_signals || {};
      let score = Number(signals.tier_rank ?? 50);
      let reason = `从当前实时可用模型中按综合能力选择 ${id}`;

      if (wantsTextLayout) {
        if (signals.supports_text_layout || /^gpt-image/i.test(id)) score += 45;
        if (wantsBudget) {
          if (signals.cost_tier === "budget") score += 30;
        } else if (/gpt-image-2\.6/i.test(id)) {
          score += 12;
        } else if (/gpt-image-2\.5/i.test(id)) {
          score += 6;
        }
        reason = String(background).toLowerCase() === "transparent"
          ? `透明背景需求，从实时可用模型中选择支持透明通道的 ${id}`
          : `任务包含可读文字、海报或精确排版，从实时可用模型中选择 ${id}`;
      } else if (wantsPhotoreal) {
        if (signals.supports_photoreal || /gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 30;
        if (/gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 25;
        if (wantsBudget && signals.cost_tier === "budget") score += 10;
        reason = `任务偏写实摄影、常识配图或参考融合，从实时可用模型中选择 ${id}`;
      } else if (wantsCreative) {
        if (/grok-imagine/i.test(id)) score += 40;
        else if (/gpt-image-2\.6/i.test(id)) score += 25;
        else if (/gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 20;
        reason = `任务适合风格化创意与视觉探索，从实时可用模型中选择 ${id}`;
      } else {
        if (/gpt-image-2\.6/i.test(id)) score += 25;
        else if (/gpt-image-2\.5/i.test(id)) score += 18;
        else if (/gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 15;
        else if (/gpt-image-2/i.test(id)) score += 12;
        if (wantsBudget && signals.cost_tier === "budget") score += 30;
        reason = `未指定模型，从当前实时可用模型中按最新在线能力选择 ${id}`;
      }

      if (candidate.profile_match === "exact") score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
        bestReason = reason;
      }
    }

    return { model: best.id, reason: bestReason };
  }

  // 离线兜底（仅当调用方未传入实时可用列表时使用站内在线模型）
  if (wantsTextLayout) {
    return wantsBudget
      ? { model: "gpt-image-2", reason: "任务包含可读文字或精确排版且偏向低成本" }
      : { model: "gpt-image-2.6", reason: "任务包含可读文字、透明底或精确排版" };
  }
  if (wantsPhotoreal) {
    return { model: "gemini-3.1-flash-image", reason: "任务偏写实场景、多参考融合或图解" };
  }
  return wantsBudget
    ? { model: "gpt-image-2", reason: "通用高性价比生图兜底" }
    : { model: "gpt-image-2.6", reason: "通用生图默认首选当前在线旗舰" };
}

function listInputValues(value) {
  if (value === undefined || value === null || value === "" || value === true) return [];
  if (Array.isArray(value)) return value.flatMap((item) => listInputValues(item));
  const raw = String(value).trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    try {
      return listInputValues(JSON.parse(raw));
    } catch {
      throw Object.assign(new Error("输入图片参数必须是逗号分隔路径或 JSON 数组"), { code: "invalid_request" });
    }
  }
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

function listEditInputFiles(args = {}) {
  const inputs = [
    ...listInputValues(args.input),
    ...listInputValues(args.image),
    ...listInputValues(args.images)
  ];
  if (!inputs.length) {
    throw Object.assign(new Error("编辑需要 --input 或 --image"), { code: "invalid_request" });
  }
  return inputs;
}

function validateCommonImageArgs(args) {
  const prompt = String(args.prompt || "").trim();
  if (!prompt) throw Object.assign(new Error("缺少 --prompt"), { code: "invalid_request" });
  if (Object.hasOwn(args, "api-key") || Object.hasOwn(args, "api_key") || Object.hasOwn(args, "group-id") || Object.hasOwn(args, "provider-id")) {
    throw Object.assign(new Error("外部 Skill 不接受内部凭据或路由参数"), { code: "unsupported_option" });
  }
  // --n 以前是 Math.max(1, Math.min(8, Number(...)))：传 "abc" 得到 NaN，会被 JSON
  // 序列化成 null 发给服务端；传 2.5 原样接受。张数直接关系到扣费，必须在本地校验。
  const rawCount = args.n === undefined || args.n === true ? 1 : args.n;
  const parsedCount = Number(rawCount);
  if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 8) {
    throw Object.assign(new Error(`--n 必须是 1～8 的整数，收到 ${JSON.stringify(args.n)}`), { code: "invalid_request" });
  }
  const background = args.background;
  let outputFormat = args.output_format ?? args["output-format"];
  if (background !== undefined && String(background).trim().toLowerCase() === "transparent") {
    if (outputFormat !== undefined && /^(jpe?g)$/i.test(String(outputFormat).trim())) {
      throw Object.assign(new Error("background=transparent 不支持 jpeg（JPEG 无透明通道），请将 --output-format 设为 png 或 webp"), { code: "invalid_request" });
    }
    if (outputFormat === undefined) {
      outputFormat = "png";
    }
  }
  return { prompt, count: parsedCount, background, outputFormat };
}

function buildImageRequest(args, { profiles = null, availableModels = null, operation = "generate" } = {}) {
  const { prompt, count, background, outputFormat } = validateCommonImageArgs(args);

  const choice = chooseImageModel({
    prompt,
    model: args.model,
    availableModels,
    profiles,
    operation,
    background: background ? String(background).trim().toLowerCase() : ""
  });
  if (!choice.model) {
    throw Object.assign(new Error("当前授权下没有可用图像模型"), { code: "model_unavailable" });
  }

  const selectedModelMeta = Array.isArray(availableModels)
    ? availableModels.find((item) => String(item?.id || item?.model || item?.model_id || "") === choice.model)
    : null;
  if (args.mask !== undefined && args.mask !== false && !selectedModelMeta?.supports_mask) {
    throw Object.assign(
      new Error("星算当前图片接口不支持 mask 遮罩局部重绘（带 mask 会直接报错 400）。请去掉 --mask，并在 --prompt 中写清需要保留和修改的内容"),
      { code: "unsupported_option" }
    );
  }

  const resolved = resolveProfileCompat(profiles, choice.model);
  // 按主站规范，prompt 按原样直达模型，不再把给 Agent 看的中文元指令拼进用户提示词。
  const body = { model: choice.model, prompt, n: count };
  const optionMappings = [
    ["size", args.size],
    ["quality", args.quality],
    ["background", background],
    ["response_format", args.response_format ?? args["response-format"]],
    ["output_format", outputFormat],
    ["input_fidelity", args.input_fidelity ?? args["input-fidelity"]],
    ["aspect_ratio", args.aspect_ratio ?? args["aspect-ratio"]]
  ];
  for (const [key, value] of optionMappings) {
    if (value !== undefined && value !== true) body[key] = value;
  }

  return {
    ...body,
    _meta: {
      choice,
      profile: resolved.profile,
      profile_match: resolved.match
    }
  };
}

function normalizeImageError(error) {
  const authError = runtime.normalizeAuthError(error);
  if (authError) return authError;
  const code = String(error?.code || "image_request_failed").replace(/[^a-z0-9_\-]/gi, "_").slice(0, 64);
  const known = new Set(["invalid_request", "unsupported_option", "model_unavailable", "not_found", "rate_limited", "timeout"]);
  return { code, message: known.has(code) ? String(error.message || "请求失败") : "图片服务暂时不可用，请稍后重试。" };
}

async function readProfiles() {
  try {
    return JSON.parse(await fs.readFile(PROFILE_PATH, "utf8"));
  } catch {
    return {};
  }
}

async function fetchPublicDocs(fetchImpl = globalThis.fetch) {
  const authBase = runtime.authBaseUrl();
  const [refResult, modelsResult] = await Promise.allSettled([
    fetchPublicText(runtime.endpoint(authBase, PUBLIC_MODEL_API_REFERENCE_PATH), { fetchImpl }).then(parseModelApiReference),
    fetchPublicText(runtime.endpoint(authBase, PUBLIC_API_MODELS_PATH), { fetchImpl }).then(parseApiModelsText)
  ]);
  return {
    apiReferenceDoc: refResult.status === "fulfilled" ? refResult.value : null,
    apiModelsDoc: modelsResult.status === "fulfilled" ? modelsResult.value : null
  };
}

function isAuthRelatedError(error) {
  return runtime.isFatalAuthError(error) || runtime.isScopeError(error) || error?.code === "auth_required";
}

async function fetchLiveImageCatalog({
  token = null,
  fetchImpl = globalThis.fetch,
  includePublic = true,
  publicOnly = false,
  requireRelay = false,
  modelFilter = ""
} = {}) {
  const profiles = await readProfiles();
  const publicPromise = includePublic
    ? fetchPublicDocs(fetchImpl)
    : Promise.resolve({ apiReferenceDoc: null, apiModelsDoc: null });

  let relayCapabilities = null;
  let relayModels = null;

  if (!publicOnly && token) {
    const [capRes, modelsRes] = await Promise.allSettled([
      apiRequest("/v1/images/capabilities", { token, fetchImpl }),
      apiRequest("/v1/models", { token, fetchImpl })
    ]);
    if (capRes.status === "fulfilled") {
      relayCapabilities = capRes.value;
    } else if (isAuthRelatedError(capRes.reason) && modelsRes.status !== "fulfilled") {
      throw capRes.reason;
    }
    if (modelsRes.status === "fulfilled") {
      relayModels = modelsRes.value;
    } else if (isAuthRelatedError(modelsRes.reason) && capRes.status !== "fulfilled") {
      throw modelsRes.reason;
    }
    if (capRes.status === "rejected" && modelsRes.status === "rejected" && (requireRelay || !includePublic)) {
      throw capRes.reason;
    }
  }

  const { apiReferenceDoc, apiModelsDoc } = await publicPromise;
  const catalog = mergeMediaCatalog({
    mediaType: "image",
    relayCapabilities,
    relayModels,
    apiModelsDoc,
    apiReferenceDoc,
    profileDoc: profiles
  });

  const filterId = String(modelFilter || "").trim();
  if (filterId && filterId !== "auto") {
    const filtered = catalog.models.filter((item) => item.id === filterId);
    catalog.models = filtered;
    catalog.data = filtered;
  }

  return catalog;
}

async function downloadJob(jobId, output, fetchImpl = globalThis.fetch, existingToken = null) {
  const token = existingToken || await tokenFromRefresh(await readState(), fetchImpl);
  const job = await apiRequest(`/v1/images/jobs/${encodeURIComponent(jobId)}`, { token, fetchImpl });
  const item = job?.data?.[0];
  if (!item?.url) throw Object.assign(new Error("任务尚未产生可下载结果"), { code: "not_found" });
  const target = await downloadFile(item.url, path.resolve(output || `image-${jobId}.png`), { fetchImpl });
  return { job_id: jobId, output: target };
}

async function main(argv = process.argv.slice(2), fetchImpl = globalThis.fetch) {
  const args = parseImageArgs(argv);
  if (args.command === "help") {
    return {
      usage: "xsai-image auth|models|capabilities|generate|edit|job|download",
      options: ["--public", "--format json|table", "--model", "--n", "--size", "--aspect-ratio", "--quality", "--background", "--output-format", "--input-fidelity", "--async"]
    };
  }
  if (args.command === "auth") return runtime.handleAuthCommand(args, fetchImpl);

  if ((args.command === "models" || args.command === "capabilities") && args.public === true) {
    const catalog = await fetchLiveImageCatalog({
      token: null,
      fetchImpl,
      includePublic: true,
      publicOnly: true,
      modelFilter: args.model || args._[1] || ""
    });
    const output = (args.format === "table" || args.table === true)
      ? { _rawText: formatCapabilitiesTable(catalog) }
      : catalog;
    return runtime.attachUpdateNotice(output, { fetchImpl });
  }

  const state = await readState();
  const token = await tokenFromRefresh(state, fetchImpl);

  if (args.command === "models" || args.command === "capabilities") {
    const catalog = await fetchLiveImageCatalog({
      token,
      fetchImpl,
      includePublic: true,
      publicOnly: false,
      modelFilter: args.model || args._[1] || ""
    });
    const output = (args.format === "table" || args.table === true)
      ? { _rawText: formatCapabilitiesTable(catalog) }
      : catalog;
    return runtime.attachUpdateNotice(output, { fetchImpl });
  }

  if (args.command === "job") return apiRequest(`/v1/images/jobs/${encodeURIComponent(args._[1] || "")}`, { token, fetchImpl });
  if (args.command === "download") return downloadJob(args._[1], args.output, fetchImpl, token);

  const profiles = await readProfiles();
  const isAuto = !args.model || args.model === "auto";
  const headers = isAuto ? { "x-xsai-media-routing": "auto" } : {};

  if (args.command === "generate") {
    validateCommonImageArgs(args);
    let availableModels = null;
    if (isAuto) {
      const catalog = await fetchLiveImageCatalog({ token, fetchImpl, includePublic: true, publicOnly: false, requireRelay: true });
      availableModels = catalog.models;
    } else if (args.mask !== undefined && args.mask !== false) {
      const capability = await apiRequest(`/v1/images/capabilities?model=${encodeURIComponent(String(args.model))}`, { token, fetchImpl });
      availableModels = Array.isArray(capability?.data) ? capability.data.map((item) => ({ ...item, ...extractRelayCapabilityHints(item) })) : [];
    }
    const request = buildImageRequest(args, { profiles, availableModels, operation: "generate" });
    delete request._meta;

    if (!isAuto && availableModels === null) {
      const capability = await apiRequest(`/v1/images/capabilities?model=${encodeURIComponent(request.model)}`, { token, fetchImpl });
      if (!Array.isArray(capability?.data) || !capability.data.some((item) => String(item?.id || "") === request.model && item.available !== false)) {
        throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
      }
    } else if (!availableModels.some((item) => String(item?.id || "") === request.model && item.available !== false)) {
      throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
    }

    if (args.async) headers["Idempotency-Key"] = randomUUID();
    return apiRequest(args.async ? "/v1/images/jobs" : "/v1/images/generations", { method: "POST", token, headers, body: request, fetchImpl });
  }

  if (args.command === "edit") {
    const inputFiles = listEditInputFiles(args);
    validateCommonImageArgs(args);
    let availableModels = null;
    if (isAuto) {
      const catalog = await fetchLiveImageCatalog({ token, fetchImpl, includePublic: true, publicOnly: false, requireRelay: true });
      availableModels = catalog.models;
    } else if (args.mask !== undefined && args.mask !== false) {
      const capability = await apiRequest(`/v1/images/capabilities?model=${encodeURIComponent(String(args.model))}`, { token, fetchImpl });
      availableModels = Array.isArray(capability?.data) ? capability.data.map((item) => ({ ...item, ...extractRelayCapabilityHints(item) })) : [];
    }
    const request = buildImageRequest(args, { profiles, availableModels, operation: "edit" });
    delete request._meta;

    if (!isAuto && availableModels === null) {
      const capability = await apiRequest(`/v1/images/capabilities?model=${encodeURIComponent(request.model)}`, { token, fetchImpl });
      if (!Array.isArray(capability?.data) || !capability.data.some((item) => String(item?.id || "") === request.model && item.available !== false)) {
        throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
      }
    } else if (!availableModels.some((item) => String(item?.id || "") === request.model && item.available !== false)) {
      throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
    }

    const form = new FormData();
    form.set("model", request.model);
    form.set("prompt", request.prompt);
    if (request.n !== undefined) form.set("n", String(request.n));
    for (const key of ["size", "quality", "background", "output_format", "input_fidelity", "response_format", "aspect_ratio"]) {
      if (request[key] !== undefined) form.set(key, String(request[key]));
    }
    for (const filePathRaw of inputFiles) {
      const resolvedPath = path.resolve(filePathRaw);
      const ext = path.extname(resolvedPath).toLowerCase();
      const mimeType = MIME_BY_EXTENSION[ext] || "image/png";
      form.append("image", new Blob([await fs.readFile(resolvedPath)], { type: mimeType }), path.basename(resolvedPath));
    }
    if (args.mask && args.mask !== true) {
      const maskPath = path.resolve(String(args.mask));
      form.set("mask", new Blob([await fs.readFile(maskPath)], { type: "image/png" }), path.basename(maskPath));
    }
    return apiRequest("/v1/images/edits", { method: "POST", token, headers, body: form, fetchImpl });
  }

  throw Object.assign(new Error("未知命令"), { code: "invalid_request" });
}

export {
  SKILL_VERSION,
  apiRequest,
  buildImageRequest,
  chooseImageModel,
  fetchLiveImageCatalog,
  listEditInputFiles,
  main,
  normalizeImageError,
  parseImageArgs,
  readProfiles
};

// 入口判断必须走 pathToFileURL：`file://${process.argv[1]}` 只在「纯 ASCII、无空格、
// POSIX 绝对路径」下才碰巧成立。含空格或中文时 import.meta.url 是百分号编码的
// (%20)，Windows 上 argv[1] 是 C:\... 而 import.meta.url 是 file:///C:/... ——
// 两种情况都不相等，main() 一行不执行、退出码还是 0，技能表现为「静默失效」。
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return import.meta.url === pathToFileURL(entry).href; } catch { return false; }
}

if (isDirectRun()) {
  main().then((result) => {
    if (result && typeof result === "object" && typeof result._rawText === "string") {
      process.stdout.write(result._rawText.endsWith("\n") ? result._rawText : `${result._rawText}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  }).catch((error) => {
    process.stderr.write(`${JSON.stringify(normalizeImageError(error))}\n`);
    process.exitCode = 1;
  });
}
