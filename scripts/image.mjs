#!/usr/bin/env node
import crypto, { randomUUID } from "node:crypto";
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
import { createExternalSkillRuntime, sanitizeErrorMessage } from "../runtime/runtime.mjs";

const CLIENT_ID = "xsai-external-skills";
const CONSUMER_CLIENT_ID = "xsai-image-skill";
const SKILL_VERSION = "1.6.0";
const SKILL_REPOSITORY = "ly1713/xsai-image-skill";
const DEFAULT_BASE_URL = process.env.XSAI_IMAGE_BASE_URL || "https://api.xsai5.xyz";
const DEFAULT_AUTH_BASE_URL = process.env.XSAI_IMAGE_AUTH_BASE_URL || "https://xsai5.xyz";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_PATH = path.join(ROOT, "references", "model-profiles.json");
const DEFAULT_SCOPES = ["media.list_models", "media.read_capabilities"];
const EXECUTION_SCOPES = ["media.generate", "media.edit", "media.jobs.read", "media.files.upload", "media.files.download"];
const FULL_SCOPES = [...DEFAULT_SCOPES, ...EXECUTION_SCOPES];
const SYNC_IMAGE_TIMEOUT_MS = 300_000;
const JOB_CREATE_TIMEOUT_MS = 60_000;
const DEFAULT_IMAGE_WATCH_TIMEOUT_S = 300;
const DEFAULT_IMAGE_WATCH_INITIAL_DELAY_S = 5;
const DEFAULT_IMAGE_WATCH_INTERVAL_MS = 5_000;

const runtime = createExternalSkillRuntime({
  clientId: CLIENT_ID,
  consumerClientId: CONSUMER_CLIENT_ID,
  cliCommand: "node scripts/image.mjs",
  skillId: "xsai-image-skill",
  skillVersion: SKILL_VERSION,
  skillRepository: SKILL_REPOSITORY,
  defaultBaseUrl: DEFAULT_BASE_URL,
  defaultAuthBaseUrl: DEFAULT_AUTH_BASE_URL,
  configDir: ROOT,
  stateEnv: "XSAI_IMAGE_STATE_DIR",
  stateName: "xsai",
  defaultScopes: FULL_SCOPES
});
const {
  readState,
  tokenFromRefresh,
  apiRequest,
  authorizedRequest,
  downloadFile
} = runtime;

const BOOLEAN_FLAGS = new Set(["wait", "no-open", "async", "public", "refresh", "table", "layer", "force"]);
const REPEATED_ARRAY_FLAGS = new Set(["input", "image", "images", "extra-param", "extra_param"]);
const FORBIDDEN_OPTION_KEYS = new Set(["api-key", "api_key", "group-id", "group_id", "provider-id", "provider_id", "channel-id", "channel_id", "__proto__", "prototype", "constructor"]);
const MIME_BY_EXTENSION = Object.freeze({
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
});

const SAFE_IMAGE_ERROR_CODES = new Set([
  "invalid_request",
  "unsupported_option",
  "model_unavailable",
  "not_found",
  "rate_limited",
  "rate_limit_error",
  "timeout",
  "insufficient_quota",
  "key_quota_exhausted",
  "moderation_rejected",
  "no_route_available",
  "capacity_unavailable",
  "edit_output_unchanged",
  "reference_input_rejected",
  "model_not_found",
  "model_not_allowed_for_key",
  "model_endpoint_mismatch",
  "model_capability_unsupported",
  "invalid_request_error",
  "idempotency_conflict",
  "submission_unknown"
]);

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

function parseExtraParamValue(raw) {
  const text = String(raw ?? "").trim();
  const lower = text.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (Number.isFinite(num)) return num;
  }
  if ((text.startsWith("[") && text.endsWith("]")) || (text.startsWith("{") && text.endsWith("}"))) {
    try { return JSON.parse(text); } catch { /* keep raw string */ }
  }
  return text;
}

function parseExtraParams(rawInput) {
  if (rawInput === undefined || rawInput === null || rawInput === false || rawInput === "") return {};
  const list = Array.isArray(rawInput) ? rawInput : [rawInput];
  const out = {};
  for (const item of list) {
    if (item === true || typeof item !== "string") {
      throw Object.assign(new Error("--extra-param 格式必须是 key=value"), { code: "invalid_request" });
    }
    const eq = item.indexOf("=");
    if (eq <= 0) {
      throw Object.assign(new Error(`--extra-param 格式必须是 key=value，收到 ${JSON.stringify(item)}`), { code: "invalid_request" });
    }
    const key = item.slice(0, eq).trim();
    const val = item.slice(eq + 1);
    if (!key || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)) {
      throw Object.assign(new Error(`--extra-param 字段名不合法：${JSON.stringify(key)}`), { code: "invalid_request" });
    }
    if (FORBIDDEN_OPTION_KEYS.has(key.toLowerCase())) {
      throw Object.assign(new Error("外部 Skill 不接受内部凭据或路由参数"), { code: "unsupported_option" });
    }
    out[key] = parseExtraParamValue(val);
  }
  return out;
}

function resolveProfileCompat(profiles, modelId) {
  if (!modelId || !profiles) return { match: "live_only", profile: null };
  if (Array.isArray(profiles)) {
    const found = profiles.find((item) => item?.model_id === modelId) || null;
    return { match: found ? "exact" : "live_only", profile: found };
  }
  return resolveModelProfile(modelId, profiles);
}

function aspectRatioToClosestSize(aspectRatio, sizes = []) {
  const normalized = String(aspectRatio || "").trim().toLowerCase().replace("×", "x");
  if (!normalized) return null;
  const list = Array.isArray(sizes) ? sizes.map(String) : [];
  const exact = list.find((item) => item.toLowerCase() === normalized);
  if (exact) return exact;
  if (normalized === "auto") {
    return list.find((item) => item.toLowerCase() === "auto") || "auto";
  }
  const ratioMatch = normalized.match(/^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)$/);
  if (!ratioMatch) return null;
  const rw = Number(ratioMatch[1]);
  const rh = Number(ratioMatch[2]);
  if (!(rw > 0 && rh > 0)) return null;
  const targetRatio = rw / rh;

  const pixelCandidates = list
    .map((entry) => {
      const m = entry.toLowerCase().match(/^(\d+)x(\d+)$/);
      if (!m) return null;
      const w = Number(m[1]);
      const h = Number(m[2]);
      if (!(w > 0 && h > 0)) return null;
      return { entry, w, h, area: w * h, dist: Math.abs(Math.log((w / h) / targetRatio)) };
    })
    .filter(Boolean);

  if (pixelCandidates.length) {
    pixelCandidates.sort((a, b) => {
      if (Math.abs(a.dist - b.dist) > 1e-6) return a.dist - b.dist;
      if (a.entry === "1024x1024" && b.entry !== "1024x1024") return -1;
      if (b.entry === "1024x1024" && a.entry !== "1024x1024") return 1;
      return b.area - a.area;
    });
    return pixelCandidates[0].entry;
  }

  if (Math.abs(targetRatio - 1) < 0.08) return "1024x1024";
  return targetRatio > 1 ? "1536x1024" : "1024x1536";
}

function normalizeQualityForModel(rawQuality, qualities = []) {
  const q = String(rawQuality ?? "").trim().toLowerCase();
  if (!q) return null;
  const list = Array.isArray(qualities) ? qualities.map(String) : [];
  if (!list.length) return q;
  const lowerMap = new Map(list.map((v) => [v.toLowerCase(), v]));
  if (lowerMap.has(q)) return lowerMap.get(q);

  const isTierStyle = lowerMap.has("1k") || lowerMap.has("2k") || lowerMap.has("4k");
  if (isTierStyle) {
    if (q === "auto") return null;
    const mapped = { low: "1k", standard: "1k", medium: "2k", high: "4k", hd: "4k" }[q];
    if (mapped && lowerMap.has(mapped)) return lowerMap.get(mapped);
  }

  const isOpenAiStyle = lowerMap.has("low") || lowerMap.has("medium") || lowerMap.has("high");
  if (isOpenAiStyle) {
    const mapped = { standard: "medium", hd: "high", "1k": "low", "2k": "medium", "4k": "high", "8k": "high" }[q];
    if (mapped && lowerMap.has(mapped)) return lowerMap.get(mapped);
  }

  throw Object.assign(
    new Error(`quality=${JSON.stringify(rawQuality)} 不被当前模型支持，可选值：${list.join(" / ")}`),
    { code: "invalid_request", param: "quality" }
  );
}

function imageModelSupportsRequest(candidate, {
  operation = "generate",
  background = "",
  count = 1,
  thinkingLevel = "",
  layer = false,
  layerMaxCount = undefined,
  quality = "",
  aspectRatio = ""
} = {}) {
  if (operation === "edit" && candidate.supports_edit === false) return false;
  const bg = String(background || "").trim().toLowerCase();
  if ((bg === "transparent" || bg === "opaque") && candidate.supports_transparent === false) return false;
  if (Number.isFinite(candidate.max_n) && count > candidate.max_n) return false;
  const supportedParams = Array.isArray(candidate.supported_param_names) ? candidate.supported_param_names : [];
  if (supportedParams.length > 0) {
    if (thinkingLevel && !supportedParams.includes("thinking_level")) return false;
    if (layer && !supportedParams.includes("layer")) return false;
    if (layerMaxCount !== undefined && !supportedParams.includes("layer_max_count")) return false;
  }
  const normQ = String(quality || "").trim().toLowerCase();
  if ((normQ === "4k" || normQ === "8k") && Array.isArray(candidate.qualities) && candidate.qualities.length) {
    if (!candidate.qualities.some((v) => String(v).toLowerCase() === normQ)) return false;
  }
  const normAr = String(aspectRatio || "").trim().toLowerCase();
  if (normAr && /^(?:21:9|8:1|4:1|1:4|1:8)$/.test(normAr)) {
    const hasExact = (Array.isArray(candidate.sizes) && candidate.sizes.some((s) => String(s).toLowerCase() === normAr))
      || (Array.isArray(candidate.aspect_ratios) && candidate.aspect_ratios.some((s) => String(s).toLowerCase() === normAr));
    if (!hasExact && Array.isArray(candidate.sizes) && candidate.sizes.length) return false;
  }
  return true;
}

function chooseImageModel({
  prompt = "",
  model = "",
  availableModels = null,
  profiles = null,
  operation = "generate",
  background = "",
  count = 1,
  thinkingLevel = "",
  layer = false,
  layerMaxCount = undefined,
  quality = "",
  aspectRatio = ""
} = {}) {
  if (model && model !== "auto") return { model: String(model), reason: "用户指定模型" };
  const text = String(prompt || "").toLowerCase();
  const wantsBudget = /(便宜|省钱|低价|性价比|草稿|试画|测试|免费|cheap|budget|draft|economy|free)/i.test(text);
  const wantsTextLayout =
    String(background).toLowerCase() === "transparent" ||
    /(文字|文本|海报|菜单|logo|标志|排版|包装|ui|界面|图表|信息图|标题|透明|贴纸|图标|infographic|poster|typography|label|menu|icon|sticker|transparent)/i.test(text);
  const wantsPhotoreal = /(写实|照片|摄影|实拍|产品|人像|分镜|参考|融合|一致|科普|图解|4k|8k|photoreal|photo|product|portrait|reference|storyboard|realistic)/i.test(text);
  const wantsCreative = /(创意|风格|插画|艺术|概念|霓虹|涂鸦|赛博|油画|探索|creative|illustration|concept|art|style|explore)/i.test(text);
  const wantsLayerOrThinking = Boolean(thinkingLevel || layer || layerMaxCount !== undefined);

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

    const reqCtx = { operation, background, count, thinkingLevel, layer, layerMaxCount, quality, aspectRatio };
    const strictPool = pool.filter((candidate) => imageModelSupportsRequest(candidate, reqCtx));
    if (strictPool.length) {
      pool = strictPool;
    } else {
      const bg = String(background).toLowerCase();
      if (bg === "transparent" || bg === "opaque") {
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
      if (count > 1) {
        const multiPool = pool.filter((m) => !Number.isFinite(m.max_n) || m.max_n >= count);
        if (multiPool.length) pool = multiPool;
      }
    }

    let best = pool[0];
    let bestScore = -Infinity;
    let bestReason = `从当前实时可用模型中选择 ${best.id}`;

    for (const candidate of pool) {
      const id = candidate.id;
      const signals = candidate.profile?.routing_signals || {};
      const pricingText = String(candidate.pricing || "");
      const isFree = /¥\s*0(?:\.0+)?(?:\s*\/|$)/.test(pricingText);
      let score = Number(signals.tier_rank ?? 50);
      let reason = `从当前实时可用模型中按综合能力选择 ${id}`;

      if (wantsLayerOrThinking && Array.isArray(candidate.supported_param_names)) {
        if (candidate.supported_param_names.includes("layer") || candidate.supported_param_names.includes("thinking_level")) {
          score += 55;
          reason = `任务需要图层拆解或思考档位，从实时可用模型中选择 ${id}`;
        }
      }

      if (wantsTextLayout) {
        if (signals.supports_text_layout || /^gpt-image/i.test(id)) score += 45;
        if (wantsBudget) {
          if (signals.cost_tier === "budget" || isFree) score += 30;
        } else if (/gpt-image-2\.6/i.test(id)) {
          score += 12;
        } else if (/gpt-image-2\.5/i.test(id)) {
          score += 6;
        }
        reason = String(background).toLowerCase() === "transparent"
          ? `透明背景需求，从实时可用模型中选择支持透明通道的 ${id}`
          : `任务包含可读文字、海报或精确排版，从实时可用模型中选择 ${id}`;
      } else if (wantsPhotoreal) {
        if (/gemini-nano-banana-3/i.test(id)) score += 60;
        else if (/gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 55;
        else if (signals.supports_photoreal) score += 30;
        if (wantsBudget && (signals.cost_tier === "budget" || isFree)) score += 12;
        reason = `任务偏写实摄影、常识配图、高分或参考融合，从实时可用模型中选择 ${id}`;
      } else if (wantsCreative) {
        if (/grok-imagine/i.test(id)) score += 40;
        else if (/gemini-nano-banana-3/i.test(id)) score += 28;
        else if (/gpt-image-2\.6/i.test(id)) score += 25;
        else if (/gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 20;
        reason = `任务适合风格化创意与视觉探索，从实时可用模型中选择 ${id}`;
      } else {
        if (wantsBudget) {
          if (isFree || /qwen-image/i.test(id)) score += 40;
          else if (signals.cost_tier === "budget") score += 30;
        }
        if (/gpt-image-2\.6/i.test(id)) score += 25;
        else if (/gpt-image-2\.5/i.test(id)) score += 18;
        else if (/gemini-nano-banana-3/i.test(id)) score += 20;
        else if (/gemini-.*(image|nano-banana)|imagen|nano-banana/i.test(id)) score += 15;
        else if (/gpt-image-2/i.test(id)) score += 12;
        reason = wantsBudget
          ? `任务偏向低成本/免费生图，从当前实时可用模型中选择 ${id}`
          : `未指定模型，从当前实时可用模型中按最新在线能力选择 ${id}`;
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

  // 离线兜底
  if (wantsLayerOrThinking) {
    return { model: "gemini-nano-banana-3", reason: "图层拆解或思考档位默认使用 gemini-nano-banana-3" };
  }
  if (wantsTextLayout) {
    return wantsBudget
      ? { model: "gpt-image-2", reason: "任务包含可读文字或精确排版且偏向低成本" }
      : { model: "gpt-image-2.6", reason: "任务包含可读文字、透明底或精确排版" };
  }
  if (wantsPhotoreal) {
    return { model: "gemini-nano-banana-3", reason: "任务偏写实摄影、多参考融合或高分辨率图解" };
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
  if (["api-key", "api_key", "group-id", "group_id", "provider-id", "provider_id", "channel-id", "channel_id"].some((key) => Object.hasOwn(args, key))) {
    throw Object.assign(new Error("外部 Skill 不接受内部凭据或路由参数"), { code: "unsupported_option" });
  }
  const rawCount = args.n === undefined || args.n === true ? 1 : args.n;
  const parsedCount = Number(rawCount);
  if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 10) {
    throw Object.assign(new Error(`--n 必须是 1～10 的整数，收到 ${JSON.stringify(args.n)}`), { code: "invalid_request" });
  }
  const layer = args.layer === true;
  let layerMaxCount;
  const rawLayerMax = args.layer_max_count ?? args["layer-max-count"];
  if (rawLayerMax !== undefined && rawLayerMax !== false && rawLayerMax !== true) {
    const parsedLayerMax = Number(rawLayerMax);
    if (!layer) {
      throw Object.assign(new Error("--layer-max-count 仅在启用 --layer=true 时可用"), { code: "invalid_request", param: "layer_max_count" });
    }
    if (!Number.isInteger(parsedLayerMax) || parsedLayerMax < 1 || parsedLayerMax > 6) {
      throw Object.assign(new Error(`--layer-max-count 必须是 1～6 的整数，收到 ${JSON.stringify(rawLayerMax)}`), { code: "invalid_request", param: "layer_max_count" });
    }
    layerMaxCount = parsedLayerMax;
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
  const extraParams = parseExtraParams(args["extra-param"] ?? args.extra_param);
  return { prompt, count: parsedCount, background, outputFormat, layer, layerMaxCount, extraParams };
}

const STANDARD_IMAGE_PARAM_KEYS = new Set([
  "prompt", "image", "size", "aspect_ratio", "quality", "output_format", "background", "n"
]);

function summarizeImageAllowedParameters(modelSpec) {
  if (!modelSpec || typeof modelSpec !== "object") return null;
  const summary = {};
  if (Array.isArray(modelSpec.operations) && modelSpec.operations.length) {
    summary.operations = modelSpec.operations.slice();
  }
  if (Array.isArray(modelSpec.supported_param_names) && modelSpec.supported_param_names.length) {
    summary.supported_params = modelSpec.supported_param_names.slice();
  }
  for (const field of ["sizes", "aspect_ratios", "qualities", "output_formats", "backgrounds"]) {
    if (Array.isArray(modelSpec[field]) && modelSpec[field].length) {
      summary[field] = modelSpec[field].slice();
    }
  }
  if (typeof modelSpec.supports_transparent === "boolean") {
    summary.supports_transparent = modelSpec.supports_transparent;
  }
  if (Number.isFinite(modelSpec.max_n)) {
    summary.max_n = Number(modelSpec.max_n);
  }
  if (Array.isArray(modelSpec.parameters) && modelSpec.parameters.length) {
    const extra = {};
    for (const param of modelSpec.parameters) {
      const name = String(param?.name || param?.field || "").trim();
      if (!name || STANDARD_IMAGE_PARAM_KEYS.has(name)) continue;
      if (Array.isArray(param.values) && param.values.length) {
        extra[name] = param.values.slice();
      } else if (Number.isFinite(param.min) && Number.isFinite(param.max)) {
        extra[name] = `${param.min}..${param.max}`;
      } else if (param.kind) {
        extra[name] = String(param.kind);
      }
    }
    if (Object.keys(extra).length) summary.extra_params = extra;
  }
  if (!Object.keys(summary).length) return null;
  return {
    ...(modelSpec.id ? { model: String(modelSpec.id) } : {}),
    ...summary
  };
}

function isImageParameterError(error) {
  const code = String(error?.code || "");
  return Number(error?.status) === 400
    || ["invalid_request", "invalid_request_error", "unsupported_option"].includes(code)
    || /^IMAGE_(?:ADAPTER_|BACKGROUND_|CANONICAL_)/i.test(code);
}

function imageParamError(message, { code = "invalid_request", param, modelSpec } = {}) {
  const allowedParameters = summarizeImageAllowedParameters(modelSpec);
  return Object.assign(new Error(message), {
    code,
    ...(param ? { param } : {}),
    ...(allowedParameters ? { allowedParameters } : {})
  });
}

function validateAndNormalizeImageRequest(body, modelSpec, { operation = "generate", explicitAspectRatio = "" } = {}) {
  const req = { ...body };
  const supportedParams = Array.isArray(modelSpec?.supported_param_names) ? modelSpec.supported_param_names : [];
  const paramMap = new Map(
    (Array.isArray(modelSpec?.parameters) ? modelSpec.parameters : [])
      .map((p) => [String(p.name || p.field || ""), p])
  );
  const modelId = String(req.model || modelSpec?.id || "");
  const isBanana3 = /^gemini-nano-banana-3$/i.test(modelId);

  if (Number.isFinite(modelSpec?.max_n) && Number(req.n) > modelSpec.max_n) {
    throw imageParamError(`模型 ${modelId} 最多支持 n=${modelSpec.max_n}，收到 n=${req.n}`, { param: "n", modelSpec });
  }

  if (req.layer_max_count !== undefined && (!req.layer || !Number.isInteger(req.layer_max_count) || req.layer_max_count < 1 || req.layer_max_count > 6)) {
    throw imageParamError("--layer-max-count 仅在 --layer=true 时可用，且须为 1～6 的整数", { param: "layer_max_count", modelSpec });
  }

  // generate 接口不接受 input_fidelity，避免撞 canonical 400
  if (operation === "generate" && req.input_fidelity !== undefined) {
    delete req.input_fidelity;
  }

  if (req.size !== undefined) {
    req.size = String(req.size).trim().toLowerCase().replace("×", "x");
  }

  const ratioValue = explicitAspectRatio || req.aspect_ratio || "";
  if (ratioValue) {
    if (supportedParams.includes("aspect_ratio")) {
      const allowedRatios = Array.isArray(modelSpec?.aspect_ratios) ? modelSpec.aspect_ratios : [];
      if (allowedRatios.length) {
        const matchedRatio = allowedRatios.find((r) => String(r).toLowerCase() === String(ratioValue).trim().toLowerCase());
        if (!matchedRatio) {
          throw imageParamError(`模型 ${modelId} 不支持 aspect_ratio=${JSON.stringify(ratioValue)}，可选值：${allowedRatios.join(" / ")}`, { param: "aspect_ratio", modelSpec });
        }
        req.aspect_ratio = matchedRatio;
      } else {
        req.aspect_ratio = String(ratioValue).trim();
      }
    } else {
      // 服务端标准图片接口大多不接受 aspect_ratio，自动映射为合法 size 防止 400
      delete req.aspect_ratio;
      if (!req.size) {
        const mappedSize = aspectRatioToClosestSize(ratioValue, modelSpec?.sizes);
        if (mappedSize) req.size = mappedSize;
      }
    }
  }

  if (req.size !== undefined && Array.isArray(modelSpec?.sizes) && modelSpec.sizes.length) {
    const matchedSize = modelSpec.sizes.find((s) => String(s).toLowerCase() === String(req.size).toLowerCase());
    if (matchedSize) {
      req.size = matchedSize;
    } else if (!(isBanana3 && /^[1-9]\d{0,4}x[1-9]\d{0,4}$/i.test(String(req.size)))) {
      throw imageParamError(`模型 ${modelId} 不支持 size=${JSON.stringify(req.size)}，可选值：${modelSpec.sizes.join(" / ")}`, { param: "size", modelSpec });
    }
  }

  if (req.quality !== undefined) {
    const normalizedQ = normalizeQualityForModel(req.quality, modelSpec?.qualities);
    if (normalizedQ === null) delete req.quality;
    else req.quality = normalizedQ;
  }

  if (req.background !== undefined) {
    const bg = String(req.background).trim().toLowerCase();
    req.background = bg;
    if ((bg === "transparent" || bg === "opaque") && modelSpec?.supports_transparent === false) {
      throw imageParamError(`模型 ${modelId} 不支持 background=${bg}，请去掉 --background 或改用支持透明底的在线模型（如 gpt-image-2.6 / gpt-image-2 / gemini-nano-banana-3）`, { param: "background", modelSpec });
    }
  }

  if (supportedParams.length > 0 && req.output_format !== undefined && !supportedParams.includes("output_format")) {
    delete req.output_format;
  }

  for (const field of ["thinking_level", "layer", "layer_max_count"]) {
    if (req[field] === undefined) continue;
    if (supportedParams.length > 0 && !supportedParams.includes(field)) {
      throw imageParamError(`模型 ${modelId} 不支持参数 ${field}，请去掉该参数或切换到支持该能力的模型（如 gemini-nano-banana-3）`, { param: field, modelSpec });
    }
    const meta = paramMap.get(field);
    if (field === "thinking_level" && Array.isArray(meta?.values) && meta.values.length) {
      const matched = meta.values.find((v) => String(v).toLowerCase() === String(req[field]).trim().toLowerCase());
      if (!matched) {
        throw imageParamError(`模型 ${modelId} 不支持 thinking_level=${JSON.stringify(req[field])}，可选值：${meta.values.join(" / ")}`, { param: "thinking_level", modelSpec });
      }
      req[field] = matched;
    }
  }

  return req;
}

function buildImageRequest(args, { profiles = null, availableModels = null, modelSpec = null, operation = "generate" } = {}) {
  const { prompt, count, background, outputFormat, layer, layerMaxCount, extraParams } = validateCommonImageArgs(args);
  const thinkingLevelRaw = args.thinking_level ?? args["thinking-level"];
  const thinkingLevel = thinkingLevelRaw !== undefined && thinkingLevelRaw !== false && thinkingLevelRaw !== true
    ? String(thinkingLevelRaw).trim().toLowerCase()
    : "";
  const aspectRatioRaw = args.aspect_ratio ?? args["aspect-ratio"];
  const aspectRatio = aspectRatioRaw !== undefined && aspectRatioRaw !== false && aspectRatioRaw !== true
    ? String(aspectRatioRaw).trim()
    : "";

  const choice = chooseImageModel({
    prompt,
    model: args.model,
    availableModels,
    profiles,
    operation,
    background: background ? String(background).trim().toLowerCase() : "",
    count,
    thinkingLevel,
    layer,
    layerMaxCount,
    quality: args.quality !== undefined && args.quality !== true ? String(args.quality) : "",
    aspectRatio
  });
  if (!choice.model) {
    throw Object.assign(new Error("当前授权下没有可用图像模型"), { code: "model_unavailable" });
  }

  const selectedModelMeta = modelSpec || (Array.isArray(availableModels)
    ? availableModels.find((item) => String(item?.id || item?.model || item?.model_id || "") === choice.model)
    : null);
  if (args.mask !== undefined && args.mask !== false && !selectedModelMeta?.supports_mask) {
    throw imageParamError(
      "星算当前图片接口不支持 mask 遮罩局部重绘（带 mask 会直接报错 400）。请去掉 --mask，并在 --prompt 中写清需要保留和修改的内容",
      { code: "unsupported_option", param: "mask", modelSpec: selectedModelMeta }
    );
  }

  const resolved = resolveProfileCompat(profiles, choice.model);
  let body = { model: choice.model, prompt, n: count };
  const optionMappings = [
    ["size", args.size],
    ["quality", args.quality],
    ["background", background],
    ["response_format", args.response_format ?? args["response-format"]],
    ["output_format", outputFormat],
    ["input_fidelity", args.input_fidelity ?? args["input-fidelity"]],
    ["aspect_ratio", aspectRatio || undefined],
    ["thinking_level", thinkingLevel || undefined],
    ["layer", args.layer !== undefined ? layer : undefined],
    ["layer_max_count", layerMaxCount]
  ];
  for (const [key, value] of optionMappings) {
    if (value !== undefined && (key === "layer" || value !== true)) body[key] = value;
  }
  for (const [key, value] of Object.entries(extraParams)) {
    body[key] = value;
  }

  body = validateAndNormalizeImageRequest(body, selectedModelMeta, {
    operation,
    explicitAspectRatio: aspectRatio
  });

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
  const rawCode = String(error?.code || "image_request_failed").replace(/[^a-z0-9_\-]/gi, "_").slice(0, 64);
  const isKnownSafe = SAFE_IMAGE_ERROR_CODES.has(rawCode)
    || /^IMAGE_(?:ADAPTER_|BACKGROUND_|CANONICAL_|REFERENCE_)/i.test(rawCode);
  const result = {
    code: rawCode,
    message: isKnownSafe
      ? sanitizeErrorMessage(error?.message, "图片请求失败，请检查参数后重试。")
      : "图片服务暂时不可用，请稍后重试。"
  };
  if (isKnownSafe && error?.param) result.param = String(error.param);
  if (isKnownSafe && error?.allowedParameters) result.allowed_parameters = error.allowedParameters;
  if (error?.requestId) result.request_id = String(error.requestId);
  if (error?.jobId) result.job_id = String(error.jobId);
  if (error?.resumeCommand) result.resume_command = String(error.resumeCommand);
  if (["model_not_found", "model_unavailable", "model_not_allowed_for_key"].includes(rawCode)) {
    result.hint = "可先运行 node scripts/image.mjs capabilities --format table 查看实时可用模型，或重新运行 node scripts/image.mjs auth login 刷新新模型授权";
  }
  return result;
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

async function watchImageJob({
  jobId,
  fetchStatus,
  timeoutMs = DEFAULT_IMAGE_WATCH_TIMEOUT_S * 1000,
  initialDelayMs = DEFAULT_IMAGE_WATCH_INITIAL_DELAY_S * 1000,
  intervalMs = DEFAULT_IMAGE_WATCH_INTERVAL_MS,
  maxPolls = 120,
  maxRetries = 2,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  onProgress = () => {}
} = {}) {
  const started = now();
  let polls = 0;
  let lastStatus = null;
  const remaining = () => Math.max(0, timeoutMs - (now() - started));
  const resumeCommand = jobId ? `node scripts/image.mjs watch ${jobId}` : undefined;

  if (initialDelayMs > 0) {
    const waitMs = Math.min(initialDelayMs, remaining());
    onProgress({ job_id: jobId, status: "waiting", next_poll_seconds: Math.round(waitMs / 1000), polls });
    if (waitMs < initialDelayMs) {
      throw Object.assign(new Error("图片任务轮询超时"), { code: "timeout", jobId, resumeCommand });
    }
    await sleep(waitMs);
  }

  while (remaining() > 0 && polls < maxPolls) {
    let status;
    for (let retry = 0; retry <= maxRetries; retry += 1) {
      try {
        status = await fetchStatus();
        break;
      } catch (error) {
        const transient = Number(error?.status) >= 500
          || ["fetch_failed", "network_error", "timeout", "http_408", "http_429", "http_502", "http_503", "http_504"].includes(String(error?.code || ""));
        if (!transient || retry === maxRetries) {
          if (transient) Object.assign(error, { jobId, resumeCommand });
          throw error;
        }
        const retryAfter = Number(error?.retryAfterMs || error?.retry_after_ms || 0);
        const retryWait = Math.min(60_000, Math.max(1_000, retryAfter || 1_000 * (2 ** retry)));
        if (remaining() < retryWait) {
          throw Object.assign(new Error("图片任务轮询超时"), { code: "timeout", jobId, lastStatus, resumeCommand });
        }
        await sleep(retryWait);
      }
    }
    polls += 1;
    lastStatus = status;
    const state = String(status?.status || "").toLowerCase();
    const suggested = Number(status?.retry_after_seconds || status?.poll_after_seconds || status?.next_poll_after_seconds);
    const nextDelay = Number.isFinite(suggested) && suggested > 0 ? Math.min(60_000, Math.max(2_000, suggested * 1000)) : intervalMs;
    onProgress({ job_id: jobId, status: state || "processing", polls, next_poll_seconds: Math.round(nextDelay / 1000) });
    if (["succeeded", "failed", "cancelled", "timeout", "submission_unknown"].includes(state)) return status;
    if (remaining() <= 0) break;
    await sleep(Math.min(nextDelay, remaining()));
  }
  throw Object.assign(new Error("图片任务轮询超时"), { code: "timeout", jobId, lastStatus, resumeCommand });
}

async function writeBase64Image(b64, outputPath) {
  const cleanB64 = String(b64 || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!cleanB64) throw Object.assign(new Error("返回的图片 base64 内容为空"), { code: "invalid_request" });
  const buffer = Buffer.from(cleanB64, "base64");
  if (!buffer.length) throw Object.assign(new Error("返回的图片 base64 解码失败"), { code: "invalid_request" });
  let target = path.resolve(outputPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.access(target);
    const ext = path.extname(target);
    target = `${ext ? target.slice(0, -ext.length) : target}-${crypto.randomBytes(3).toString("hex")}${ext}`;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${target}.part-${crypto.randomBytes(6).toString("hex")}`;
  try {
    await fs.writeFile(temporary, buffer, { mode: 0o600 });
    await fs.link(temporary, target);
    return target;
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function saveImageOutputs(payload, outputPath, fetchImpl = globalThis.fetch) {
  const items = Array.isArray(payload?.data) ? payload.data : [];
  if (!items.length) throw Object.assign(new Error("任务尚未产生可下载结果"), { code: "not_found" });
  const baseResolved = path.resolve(outputPath);
  const ext = path.extname(baseResolved) || ".png";
  const stem = path.extname(baseResolved) ? baseResolved.slice(0, -ext.length) : baseResolved;
  const saved = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const targetPath = items.length === 1 ? baseResolved : `${stem}-${i + 1}${ext}`;
    if (item?.url) {
      saved.push(await downloadFile(item.url, targetPath, { fetchImpl }));
    } else if (item?.b64_json) {
      saved.push(await writeBase64Image(item.b64_json, targetPath));
    } else {
      throw Object.assign(new Error("图片结果缺少 url 或 b64_json"), { code: "not_found" });
    }
  }
  return saved;
}

async function downloadJob(jobId, output, fetchImpl = globalThis.fetch, existingToken = null) {
  const token = existingToken || await tokenFromRefresh(await readState(), fetchImpl);
  const job = await apiRequest(`/v1/images/jobs/${encodeURIComponent(jobId)}`, { token, fetchImpl });
  const outputs = await saveImageOutputs(job, output || `image-${jobId}.png`, fetchImpl);
  return outputs.length === 1
    ? { job_id: jobId, output: outputs[0] }
    : { job_id: jobId, output: outputs[0], outputs };
}

async function resolveExplicitModelSpec(modelId, { token, fetchImpl, profiles }) {
  const [capRes, publicDocs] = await Promise.allSettled([
    apiRequest(`/v1/images/capabilities?model=${encodeURIComponent(modelId)}`, { token, fetchImpl }),
    fetchPublicDocs(fetchImpl)
  ]);
  if (capRes.status !== "fulfilled") throw capRes.reason;
  const capability = capRes.value;
  if (!Array.isArray(capability?.data) || !capability.data.some((item) => String(item?.id || "") === modelId && item.available !== false)) {
    throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
  }
  const docs = publicDocs.status === "fulfilled" ? publicDocs.value : { apiReferenceDoc: null, apiModelsDoc: null };
  const merged = mergeMediaCatalog({
    mediaType: "image",
    relayCapabilities: capability,
    apiModelsDoc: docs.apiModelsDoc,
    apiReferenceDoc: docs.apiReferenceDoc,
    profileDoc: profiles
  });
  return merged.models.find((item) => item.id === modelId) || null;
}

async function main(argv = process.argv.slice(2), fetchImpl = globalThis.fetch, watchOptions = {}) {
  const args = parseImageArgs(argv);
  if (args.command === "help") {
    return {
      usage: "xsai-image auth|models|capabilities|generate|edit|job|watch|download|check-update|upgrade",
      options: [
        "--public", "--format json|table", "--model", "--n", "--size", "--aspect-ratio",
        "--quality", "--background", "--output-format", "--input-fidelity",
        "--thinking-level", "--layer", "--layer-max-count", "--extra-param",
        "--async", "--wait", "--timeout", "--initial-delay", "--output", "--force"
      ]
    };
  }
  if (args.command === "auth") return runtime.handleAuthCommand(args, fetchImpl);
  if (args.command === "check-update") return runtime.checkUpdateStatus({ fetchImpl });
  if (args.command === "upgrade" || args.command === "update") return runtime.upgradeSkill({ force: args.force === true, fetchImpl });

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
  if (args.command === "watch") {
    const jobId = args._[1];
    if (!jobId) throw Object.assign(new Error("watch 需要提供 JOB_ID"), { code: "invalid_request" });
    const watched = await watchImageJob({
      ...watchOptions,
      jobId,
      timeoutMs: Math.max(1, Number(args.timeout || DEFAULT_IMAGE_WATCH_TIMEOUT_S)) * 1000,
      initialDelayMs: Math.max(0, Number(args["initial-delay"] ?? DEFAULT_IMAGE_WATCH_INITIAL_DELAY_S)) * 1000,
      fetchStatus: () => authorizedRequest(`/v1/images/jobs/${encodeURIComponent(jobId)}`, { fetchImpl })
    });
    if (args.output && watched.status === "succeeded" && Array.isArray(watched.data) && watched.data.length) {
      const outputs = await saveImageOutputs(watched, args.output, fetchImpl);
      return runtime.attachUpdateNotice({ ...watched, job_id: jobId, output: outputs[0], ...(outputs.length > 1 ? { outputs } : {}) }, { fetchImpl });
    }
    return runtime.attachUpdateNotice({ ...watched, job_id: jobId }, { fetchImpl });
  }
  if (args.command === "download") return runtime.attachUpdateNotice(await downloadJob(args._[1], args.output, fetchImpl, token), { fetchImpl });

  const profiles = await readProfiles();
  const isAuto = !args.model || args.model === "auto";
  const headers = isAuto ? { "x-xsai-media-routing": "auto" } : {};

  if (args.command === "generate") {
    validateCommonImageArgs(args);
    let availableModels = null;
    let modelSpec = null;
    if (isAuto) {
      const catalog = await fetchLiveImageCatalog({ token, fetchImpl, includePublic: true, publicOnly: false, requireRelay: true });
      availableModels = catalog.models;
    } else {
      modelSpec = await resolveExplicitModelSpec(String(args.model), { token, fetchImpl, profiles });
    }
    const request = buildImageRequest(args, { profiles, availableModels, modelSpec, operation: "generate" });
    delete request._meta;

    if (isAuto && !availableModels.some((item) => String(item?.id || "") === request.model && item.available !== false)) {
      throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
    }

    const selectedModelSpec = modelSpec || (Array.isArray(availableModels)
      ? availableModels.find((item) => String(item?.id || "") === request.model) || null
      : null);

    if (args.async) headers["Idempotency-Key"] = randomUUID();
    let created;
    try {
      created = await apiRequest(
        args.async ? "/v1/images/jobs" : "/v1/images/generations",
        {
          method: "POST",
          token,
          headers,
          body: request,
          timeoutMs: args.async ? JOB_CREATE_TIMEOUT_MS : SYNC_IMAGE_TIMEOUT_MS,
          fetchImpl
        }
      );
    } catch (error) {
      if (isImageParameterError(error) && !error?.allowedParameters) {
        const summary = summarizeImageAllowedParameters(selectedModelSpec);
        if (summary) error.allowedParameters = summary;
      }
      throw error;
    }

    if (args.async && args.wait) {
      const jobId = created?.id || created?.job_id || created?.request_id;
      if (!jobId) throw Object.assign(new Error("图片任务缺少任务 ID，无法等待"), { code: "submission_unknown" });
      const watched = await watchImageJob({
        ...watchOptions,
        jobId,
        timeoutMs: Math.max(1, Number(args.timeout || DEFAULT_IMAGE_WATCH_TIMEOUT_S)) * 1000,
        initialDelayMs: Math.max(0, Number(args["initial-delay"] ?? DEFAULT_IMAGE_WATCH_INITIAL_DELAY_S)) * 1000,
        fetchStatus: () => authorizedRequest(`/v1/images/jobs/${encodeURIComponent(jobId)}`, { fetchImpl })
      });
      if (args.output && watched.status === "succeeded" && Array.isArray(watched.data) && watched.data.length) {
        const outputs = await saveImageOutputs(watched, args.output, fetchImpl);
        return runtime.attachUpdateNotice({ ...watched, job_id: jobId, output: outputs[0], ...(outputs.length > 1 ? { outputs } : {}) }, { fetchImpl });
      }
      return runtime.attachUpdateNotice({ ...watched, job_id: jobId }, { fetchImpl });
    }

    if (!args.async && args.output && Array.isArray(created?.data) && created.data.length) {
      const outputs = await saveImageOutputs(created, args.output, fetchImpl);
      return runtime.attachUpdateNotice({ ...created, output: outputs[0], ...(outputs.length > 1 ? { outputs } : {}) }, { fetchImpl });
    }
    return runtime.attachUpdateNotice(created, { fetchImpl });
  }

  if (args.command === "edit") {
    const inputFiles = listEditInputFiles(args);
    validateCommonImageArgs(args);
    let availableModels = null;
    let modelSpec = null;
    if (isAuto) {
      const catalog = await fetchLiveImageCatalog({ token, fetchImpl, includePublic: true, publicOnly: false, requireRelay: true });
      availableModels = catalog.models;
    } else {
      modelSpec = await resolveExplicitModelSpec(String(args.model), { token, fetchImpl, profiles });
    }
    const request = buildImageRequest(args, { profiles, availableModels, modelSpec, operation: "edit" });
    delete request._meta;

    if (isAuto && !availableModels.some((item) => String(item?.id || "") === request.model && item.available !== false)) {
      throw Object.assign(new Error("当前授权下模型不可用"), { code: "model_unavailable" });
    }

    const isBanana3Async = /^gemini-nano-banana-3$/i.test(request.model) && args.async === true;
    const form = new FormData();
    const coreSkip = new Set(["model", "prompt"]);
    form.set("model", request.model);
    form.set("prompt", request.prompt);
    for (const [key, value] of Object.entries(request)) {
      if (coreSkip.has(key) || value === undefined || value === null) continue;
      if (typeof value === "object") form.set(key, JSON.stringify(value));
      else form.set(key, String(value));
    }
    if (isBanana3Async) {
      form.set("async", "true");
      headers["Idempotency-Key"] = randomUUID();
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
    const selectedModelSpec = modelSpec || (Array.isArray(availableModels)
      ? availableModels.find((item) => String(item?.id || "") === request.model) || null
      : null);

    let result;
    try {
      result = await apiRequest("/v1/images/edits", {
        method: "POST",
        token,
        headers,
        body: form,
        timeoutMs: isBanana3Async ? JOB_CREATE_TIMEOUT_MS : SYNC_IMAGE_TIMEOUT_MS,
        fetchImpl
      });
    } catch (error) {
      if (isImageParameterError(error) && !error?.allowedParameters) {
        const summary = summarizeImageAllowedParameters(selectedModelSpec);
        if (summary) error.allowedParameters = summary;
      }
      throw error;
    }

    if (isBanana3Async && args.wait && !Array.isArray(result?.data)) {
      const jobId = result?.id || result?.job_id || result?.request_id;
      if (!jobId) throw Object.assign(new Error("图片任务缺少任务 ID，无法等待"), { code: "submission_unknown" });
      const watched = await watchImageJob({
        ...watchOptions,
        jobId,
        timeoutMs: Math.max(1, Number(args.timeout || DEFAULT_IMAGE_WATCH_TIMEOUT_S)) * 1000,
        initialDelayMs: Math.max(0, Number(args["initial-delay"] ?? DEFAULT_IMAGE_WATCH_INITIAL_DELAY_S)) * 1000,
        fetchStatus: () => authorizedRequest(`/v1/images/jobs/${encodeURIComponent(jobId)}`, { fetchImpl })
      });
      if (args.output && watched.status === "succeeded" && Array.isArray(watched.data) && watched.data.length) {
        const outputs = await saveImageOutputs(watched, args.output, fetchImpl);
        return runtime.attachUpdateNotice({ ...watched, job_id: jobId, output: outputs[0], ...(outputs.length > 1 ? { outputs } : {}) }, { fetchImpl });
      }
      return runtime.attachUpdateNotice({ ...watched, job_id: jobId }, { fetchImpl });
    }

    if (args.output && Array.isArray(result?.data) && result.data.length) {
      const outputs = await saveImageOutputs(result, args.output, fetchImpl);
      return runtime.attachUpdateNotice({ ...result, output: outputs[0], ...(outputs.length > 1 ? { outputs } : {}) }, { fetchImpl });
    }
    return runtime.attachUpdateNotice(result, { fetchImpl });
  }

  throw Object.assign(new Error("未知命令"), { code: "invalid_request" });
}

export {
  SKILL_VERSION,
  apiRequest,
  aspectRatioToClosestSize,
  buildImageRequest,
  chooseImageModel,
  fetchLiveImageCatalog,
  listEditInputFiles,
  main,
  normalizeImageError,
  normalizeQualityForModel,
  parseExtraParams,
  parseImageArgs,
  readProfiles,
  saveImageOutputs,
  summarizeImageAllowedParameters,
  validateAndNormalizeImageRequest,
  watchImageJob
};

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
