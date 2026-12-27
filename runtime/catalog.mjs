import { Buffer } from "node:buffer";

export const PUBLIC_API_MODELS_PATH = "/api-models.txt";
export const PUBLIC_MODEL_API_REFERENCE_PATH = "/model-api-reference.txt";

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Normalize a model id for fuzzy matching across hyphen/underscore/case differences
 * (e.g. "seedance-2.5" <-> "seedance2.5").
 */
export function normalizeModelId(id) {
  return String(id || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function splitMarkdownRow(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed.startsWith("|")) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, "")));
}

function cleanCellText(value) {
  return String(value || "")
    .replace(/`/g, "")
    .trim();
}

function stripCodeFences(lines) {
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out;
}

function extractBlockquotes(lines) {
  const notes = [];
  let buffer = [];
  const flush = () => {
    if (!buffer.length) return;
    const text = buffer.join(" ").replace(/\s+/g, " ").trim();
    if (text) notes.push(text);
    buffer = [];
  };
  for (const line of stripCodeFences(lines)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(">")) {
      const content = trimmed.replace(/^>\s?/, "").trim();
      if (content) buffer.push(content);
      else flush();
    } else {
      flush();
    }
  }
  flush();
  return notes;
}

function parseEndpointsLine(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw) return { raw: "", endpoints: [] };
  const matches = [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
  return {
    raw,
    endpoints: matches.length ? matches : [raw]
  };
}

function parseMarkdownTable(lines) {
  const rows = [];
  let headerSeen = false;
  let separatorSeen = false;
  for (const line of stripCodeFences(lines)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      if (headerSeen && separatorSeen) break;
      continue;
    }
    const cells = splitMarkdownRow(trimmed);
    if (!cells) continue;
    if (!headerSeen) {
      headerSeen = true;
      continue;
    }
    if (!separatorSeen && isSeparatorRow(cells)) {
      separatorSeen = true;
      continue;
    }
    rows.push(cells);
  }
  return rows;
}

function parseFieldCell(rawField) {
  const raw = String(rawField || "").trim();
  const required = /\*\(必填\)\*|\(必填\)/.test(raw);
  const cleaned = raw
    .replace(/\*\(必填\)\*/g, "")
    .replace(/\(必填\)/g, "")
    .replace(/`/g, "")
    .trim();
  return { field: cleaned, required };
}

function parseAllowedSeconds(rawValues) {
  const raw = cleanCellText(rawValues);
  if (!raw || raw === "—") return null;
  const nums = raw
    .split(/[/,、\s]+/)
    .map((token) => token.trim())
    .filter((token) => /^\d+$/.test(token))
    .map((token) => Number(token));
  return nums.length ? nums : null;
}

function parseAspectRatios(rawValues) {
  const raw = cleanCellText(rawValues);
  if (!raw || raw === "—") return null;
  const items = raw
    .split(/[/,、]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  return items.length ? items : null;
}

function parseMediaLimit(rawValues, description) {
  const values = cleanCellText(rawValues);
  const desc = cleanCellText(description);
  if (values === "—" || /不支持/.test(desc)) return 0;
  const match = values.match(/最多\s*(\d+)\s*(?:个|张|条)/);
  if (match) return Number(match[1]);
  return null;
}

function collectOptionalControls(inputProfiles) {
  if (!Array.isArray(inputProfiles)) return [];
  const seen = new Set();
  for (const profile of inputProfiles) {
    if (!Array.isArray(profile?.optionalControls)) continue;
    for (const control of profile.optionalControls) {
      const name = String(control || "").trim();
      if (name) seen.add(name);
    }
  }
  return [...seen];
}

function parseTierBlock(tierName, lines) {
  const tableRows = parseMarkdownTable(lines);
  const parameters = [];
  const notes = [];
  for (const cells of tableRows) {
    const [rawField = "", rawValues = "", rawDesc = ""] = cells;
    const { field, required } = parseFieldCell(rawField);
    const values = cleanCellText(rawValues);
    const description = String(rawDesc || "").trim();
    if (!field || field === "—" || field === "-") {
      if (description) notes.push(description);
      continue;
    }
    parameters.push({
      field,
      required,
      values,
      description
    });
  }

  let input_profiles = [];
  for (const match of lines.join("\n").matchAll(/```json\s*([\s\S]*?)```/gi)) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (Array.isArray(parsed)) {
        input_profiles = parsed;
        break;
      }
    } catch {
      // Ignore malformed code fences in docs
    }
  }
  const optional_controls = collectOptionalControls(input_profiles);

  let resolution = null;
  let allowed_seconds = null;
  let duration_fixed = false;
  let duration_fixed_label = null;
  let aspect_ratios = null;
  let max_images = null;
  let max_videos = null;
  let max_audios = null;
  let supports_first_last_frame = null;
  let first_last_frame_pair_required = false;
  let firstLastDesc = "";

  for (const param of parameters) {
    if (param.field === "resolution") {
      resolution = param.values && param.values !== "—" ? param.values : null;
    } else if (param.field === "seconds") {
      if (/时长固定/.test(param.description)) {
        duration_fixed = true;
        const labelMatch = param.description.match(/时长固定\s*([^，,。；;]+)/);
        duration_fixed_label = labelMatch ? labelMatch[1].trim() : null;
      }
      allowed_seconds = parseAllowedSeconds(param.values);
    } else if (param.field === "aspect_ratio") {
      aspect_ratios = parseAspectRatios(param.values);
    } else if (param.field === "images") {
      max_images = parseMediaLimit(param.values, param.description);
    } else if (param.field === "videos") {
      max_videos = parseMediaLimit(param.values, param.description);
    } else if (param.field === "audios") {
      max_audios = parseMediaLimit(param.values, param.description);
    } else if (param.field.includes("first_image_url") || param.field.includes("last_image_url")) {
      firstLastDesc = param.description;
      if (param.values === "—" || /不支持/.test(param.description)) {
        supports_first_last_frame = false;
      } else {
        supports_first_last_frame = true;
        if (/必须两个一起给|成对/.test(param.description)) {
          first_last_frame_pair_required = true;
        }
      }
    }
  }

  const combinedNotes = [...notes, firstLastDesc].filter(Boolean).join(" ");
  if (/必须两个一起给|成对/.test(combinedNotes)) {
    first_last_frame_pair_required = true;
  }
  const mutually_exclusive_with_references = /二选一|不能同时用/.test(combinedNotes)
    || input_profiles.some((p) => p?.mutexWithReferences === true);

  return {
    tier: tierName,
    resolution,
    allowed_seconds,
    duration_fixed,
    duration_fixed_label,
    aspect_ratios,
    max_images,
    max_videos,
    max_audios,
    supports_first_last_frame,
    first_last_frame_pair_required,
    mutually_exclusive_with_references,
    input_profiles,
    optional_controls,
    notes,
    parameters
  };
}

/**
 * Fetch a public text document from a trusted origin without sending credentials,
 * with a strict timeout, redirect rejection, and byte-size cap.
 */
export async function fetchPublicText(
  url,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES } = {}
) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      headers: { accept: "text/plain, text/markdown;q=0.9, */*;q=0.1" },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw Object.assign(new Error("公开目录请求失败"), {
      code: error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network_error"
    });
  }

  if (!response?.ok) {
    await response?.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error(`公开目录响应失败 HTTP ${response?.status ?? "unknown"}`), {
      code: `http_${response?.status ?? "error"}`,
      status: response?.status
    });
  }

  if (typeof response.body?.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error("公开目录文档超过大小限制"), { code: "invalid_response" });
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      reader.releaseLock();
    }
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw Object.assign(new Error("公开目录文档超过大小限制"), { code: "invalid_response" });
  }
  return text;
}

/**
 * Parse https://xsai5.xyz/api-models.txt into structured model catalog entries.
 */
export function parseApiModelsText(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const generatedMatch = normalized.match(/生成时间：([^\n]+)/);
  const generated_at = generatedMatch ? generatedMatch[1].trim() : null;

  const chunks = normalized.split(/^## /m).slice(1);
  const models = [];

  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    const title = String(lines[0] || "").trim();
    if (!title || /^可调用模型/.test(title)) continue;

    const fields = {};
    for (const line of lines.slice(1)) {
      const trimmed = line.trim();
      if (trimmed === "---") break;
      if (!trimmed.startsWith("- ")) continue;
      const body = trimmed.slice(2);
      const colonIdx = body.indexOf("：");
      if (colonIdx < 0) continue;
      const key = body.slice(0, colonIdx).trim();
      const value = body.slice(colonIdx + 1).trim();
      fields[key] = value;
    }

    const id = fields["模型 ID（调用时填这个）"] || fields["模型 ID"] || "";
    if (!id) continue;

    const capabilities_zh = fields["能力"] || "";
    let media_type = "other";
    if (/图像生成|图片编辑|生图/.test(capabilities_zh)) media_type = "image";
    else if (/视频生成|生视频/.test(capabilities_zh)) media_type = "video";

    const availability_zh = fields["可用性"] || "";
    const pricing_per_image = fields["出图价格"] || null;
    const pricing_per_call = fields["单次价格"] || null;
    const pricing_per_second = fields["按秒价格"] || null;

    models.push({
      id,
      display_name: title,
      provider: fields["模型家族"] || "",
      capabilities_zh,
      media_type,
      billing_mode: fields["计费方式"] || "",
      pricing_per_image,
      pricing_per_call,
      pricing_per_second,
      availability_zh,
      available: availability_zh ? availability_zh === "可用" : true,
      pricing_summary: pricing_per_call && pricing_per_call !== "暂未计费"
        ? pricing_per_call
        : pricing_per_image && pricing_per_image !== "暂未计费"
          ? pricing_per_image
          : pricing_per_second && pricing_per_second !== "暂未计费"
            ? pricing_per_second
            : null
    });
  }

  return { generated_at, models };
}

/**
 * Parse https://xsai5.xyz/model-api-reference.txt into structured image & video specs.
 */
export function parseModelApiReference(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const topSections = normalized.split(/^## /m).slice(1);

  let image_notes = [];
  let video_notes = [];
  const imageModels = [];
  const videoModels = [];

  for (const section of topSections) {
    const lines = section.split("\n");
    const heading = String(lines[0] || "").trim();

    if (/^怎么调/.test(heading)) {
      const subSections = section.split(/^### /m).slice(1);
      for (const sub of subSections) {
        const subLines = sub.split("\n");
        const subHeading = String(subLines[0] || "").trim();
        if (/^图像模型/.test(subHeading)) {
          image_notes = extractBlockquotes(subLines.slice(1));
        } else if (/^视频模型/.test(subHeading)) {
          video_notes = extractBlockquotes(subLines.slice(1));
        }
      }
      continue;
    }

    if (/^图像模型/.test(heading)) {
      const modelBlocks = section.split(/^### /m).slice(1);
      for (const block of modelBlocks) {
        const blockLines = block.split("\n");
        const idMatch = String(blockLines[0] || "").trim().match(/^`([^`]+)`/);
        if (!idMatch) continue;
        const id = idMatch[1].trim();
        const bodyLines = blockLines.slice(1);

        const titleLine = stripCodeFences(bodyLines).find((line) => line.trim() && !line.trim().startsWith("-") && !line.trim().startsWith("|") && !line.trim().startsWith(">"));
        let display_name = id;
        let provider = "";
        if (titleLine) {
          const parts = titleLine.trim().split("·").map((part) => part.trim());
          display_name = parts[0] || id;
          provider = parts[1] || "";
        }

        let pricing = null;
        let endpointsInfo = { raw: "", endpoints: [] };
        for (const line of bodyLines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("- 计费：")) pricing = trimmed.slice("- 计费：".length).trim();
          else if (trimmed.startsWith("- 端点：")) endpointsInfo = parseEndpointsLine(trimmed.slice("- 端点：".length).trim());
        }

        const tableRows = parseMarkdownTable(bodyLines);
        const parameters = tableRows.map((cells) => {
          const [rawField = "", rawValues = "", rawBehavior = ""] = cells;
          const { field, required } = parseFieldCell(rawField);
          return {
            field,
            required,
            values: cleanCellText(rawValues),
            behavior: String(rawBehavior || "").trim()
          };
        }).filter((row) => row.field);

        const notes = extractBlockquotes(bodyLines);
        const supports_edit = endpointsInfo.endpoints.some((ep) => ep.includes("/v1/images/edits")) || parameters.some((p) => p.field === "image");
        const bgParam = parameters.find((p) => p.field === "background");
        const supports_transparent = bgParam ? /transparent/i.test(bgParam.values) : null;

        imageModels.push({
          id,
          display_name,
          provider,
          pricing,
          endpoints: endpointsInfo.endpoints,
          endpoints_raw: endpointsInfo.raw,
          supports_edit,
          supports_transparent,
          parameters,
          notes
        });
      }
      continue;
    }

    if (/^视频模型/.test(heading)) {
      const modelBlocks = section.split(/^### /m).slice(1);
      for (const block of modelBlocks) {
        const blockLines = block.split("\n");
        const idMatch = String(blockLines[0] || "").trim().match(/^`([^`]+)`/);
        if (!idMatch) continue;
        const id = idMatch[1].trim();
        const bodyLines = blockLines.slice(1);

        const headerEndIdx = bodyLines.findIndex((line) => line.trim().startsWith("#### "));
        const headerLines = headerEndIdx >= 0 ? bodyLines.slice(0, headerEndIdx) : bodyLines;

        const titleLine = stripCodeFences(headerLines).find((line) => line.trim() && !line.trim().startsWith("-") && !line.trim().startsWith("|") && !line.trim().startsWith(">"));
        let display_name = id;
        let provider = "";
        if (titleLine) {
          const parts = titleLine.trim().split("·").map((part) => part.trim());
          display_name = parts[0] || id;
          provider = parts[1] || "";
        }

        let pricing = null;
        let endpointsInfo = { raw: "", endpoints: [] };
        let tierNamesListed = [];
        for (const line of headerLines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("- 计费：")) pricing = trimmed.slice("- 计费：".length).trim();
          else if (trimmed.startsWith("- 端点：")) endpointsInfo = parseEndpointsLine(trimmed.slice("- 端点：".length).trim());
          else if (trimmed.startsWith("- 档位：")) {
            const rawTiers = trimmed.slice("- 档位：".length).split("——")[0];
            tierNamesListed = [...rawTiers.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
          }
        }

        const tiers = [];
        if (headerEndIdx >= 0) {
          const tierSections = bodyLines.slice(headerEndIdx).join("\n").split(/^#### /m).slice(1);
          for (const tierBlock of tierSections) {
            const tierLines = tierBlock.split("\n");
            const tierTitle = String(tierLines[0] || "").trim().replace(/\s*档\s*$/, "").trim();
            if (!tierTitle) continue;
            tiers.push(parseTierBlock(tierTitle, tierLines.slice(1)));
          }
        } else if (bodyLines.some((line) => line.trim().startsWith("|"))) {
          tiers.push(parseTierBlock("默认", bodyLines));
        }

        videoModels.push({
          id,
          display_name,
          provider,
          pricing,
          endpoints: endpointsInfo.endpoints,
          endpoints_raw: endpointsInfo.raw,
          tier_names: tierNamesListed.length ? tierNamesListed : tiers.map((t) => t.tier),
          tiers,
          notes: extractBlockquotes(headerLines)
        });
      }
    }
  }

  return {
    image: { notes: image_notes, models: imageModels },
    video: { notes: video_notes, models: videoModels }
  };
}

/**
 * Resolve a model profile from v2 ({ models, families }) or legacy flat JSON,
 * falling back to family patterns so newly added station models still receive
 * official usage guidance.
 */
export function resolveModelProfile(modelId, profileDoc) {
  const id = String(modelId || "").trim();
  if (!id || !profileDoc || typeof profileDoc !== "object") {
    return { match: "live_only", profile: null };
  }

  const isV2 = Boolean(profileDoc.models && typeof profileDoc.models === "object" && !Array.isArray(profileDoc.models));
  const modelsMap = isV2 ? profileDoc.models : profileDoc;
  const families = isV2 && Array.isArray(profileDoc.families) ? profileDoc.families : [];

  if (Object.hasOwn(modelsMap, id) && modelsMap[id] && typeof modelsMap[id] === "object") {
    return {
      match: "exact",
      profile: { model_id: id, ...modelsMap[id] }
    };
  }

  const normTarget = normalizeModelId(id);
  for (const [key, value] of Object.entries(modelsMap)) {
    if (!value || typeof value !== "object") continue;
    if (normalizeModelId(key) === normTarget) {
      return {
        match: "normalized",
        profile: { model_id: key, matched_for: id, ...value }
      };
    }
  }

  for (const familyEntry of families) {
    if (!familyEntry?.pattern || !familyEntry?.profile) continue;
    let regex;
    try {
      regex = new RegExp(familyEntry.pattern, "i");
    } catch {
      continue;
    }
    if (!regex.test(id)) continue;

    const baseProfile = structuredClone(familyEntry.profile);
    const routing = { ...(baseProfile.routing_signals || {}) };
    const isNoface = /noface/i.test(id);
    const isFastOrMini = /(^|[-_])(mini|fast|turbo|flash)($|[-_0-9])/i.test(id);
    if (isNoface) {
      routing.supports_real_human_face = true;
      routing.avoid_real_human_face = false;
      baseProfile.positioning = `${baseProfile.positioning || familyEntry.family}（不卡脸通道）`;
    }
    if (isFastOrMini) {
      routing.speed_tier = "fast";
      routing.is_draft_friendly = true;
    }
    baseProfile.routing_signals = routing;
    baseProfile.model_id = id;
    baseProfile.matched_family = familyEntry.family;
    if (familyEntry.match_note) baseProfile.match_note = familyEntry.match_note;

    return {
      match: "family_fallback",
      profile: baseProfile
    };
  }

  return { match: "live_only", profile: null };
}

function normalizeImageParameterDescriptor(rawParam) {
  if (!rawParam || typeof rawParam !== "object") return null;
  const name = String(rawParam.name || rawParam.field || "").trim();
  if (!name) return null;
  const min = rawParam.min !== undefined
    ? Number(rawParam.min)
    : rawParam.minItems !== undefined
      ? Number(rawParam.minItems)
      : undefined;
  const max = rawParam.max !== undefined
    ? Number(rawParam.max)
    : rawParam.maxItems !== undefined
      ? Number(rawParam.maxItems)
      : undefined;
  const valuesArray = Array.isArray(rawParam.values)
    ? rawParam.values.map(String)
    : Array.isArray(rawParam.enum)
      ? rawParam.enum.map(String)
      : undefined;
  let valuesText = "";
  if (valuesArray?.length) {
    valuesText = valuesArray.join(" | ");
  } else if ((rawParam.kind === "integer" || rawParam.kind === "array") && Number.isFinite(min) && Number.isFinite(max)) {
    valuesText = `${rawParam.kind}:${min}..${max}`;
  } else if (rawParam.kind) {
    valuesText = String(rawParam.kind);
  } else if (typeof rawParam.values === "string") {
    valuesText = rawParam.values;
  }
  return {
    field: name,
    name,
    required: Boolean(rawParam.required),
    operations: Array.isArray(rawParam.operations) ? rawParam.operations.map(String) : null,
    enforced: Boolean(rawParam.enforced),
    ...(rawParam.kind ? { kind: String(rawParam.kind) } : (valuesArray?.length ? { kind: "enum" } : {})),
    ...(valuesArray?.length ? { values: valuesArray } : {}),
    values_text: valuesText,
    ...(Number.isFinite(min) ? { min } : {}),
    ...(Number.isFinite(max) ? { max } : {}),
    ...(rawParam.default !== undefined ? { default: rawParam.default } : {}),
    behavior: String(rawParam.behavior || rawParam.description || "").trim()
  };
}

function extractImageParamShortcuts(parameters) {
  const list = Array.isArray(parameters) ? parameters : [];
  const shortcuts = {
    supported_param_names: list.length ? [...new Set(list.map((p) => p.name || p.field).filter(Boolean))] : []
  };
  for (const param of list) {
    const key = param.name || param.field;
    if (key === "size" && Array.isArray(param.values) && param.values.length) {
      shortcuts.sizes = param.values.slice();
    } else if (key === "quality" && Array.isArray(param.values) && param.values.length) {
      shortcuts.qualities = param.values.slice();
    } else if (key === "output_format" && Array.isArray(param.values) && param.values.length) {
      shortcuts.output_formats = param.values.slice();
    } else if (key === "background" && Array.isArray(param.values) && param.values.length) {
      shortcuts.backgrounds = param.values.slice();
    } else if (key === "aspect_ratio" && Array.isArray(param.values) && param.values.length) {
      shortcuts.aspect_ratios = param.values.slice();
    } else if (key === "n" && Number.isFinite(param.max)) {
      shortcuts.max_n = Number(param.max);
    }
  }
  return shortcuts;
}

function extractVideoVariantTiers(variants) {
  if (!Array.isArray(variants) || !variants.length) return [];
  return variants.map((variant) => {
    const key = String(variant?.key || "").trim();
    const label = String(variant?.label || (key === "default" ? "标准" : key || "默认"));
    const durationFixed = Boolean(variant?.duration?.fixed);
    const allowedSeconds = Array.isArray(variant?.duration?.options) && variant.duration.options.length
      ? variant.duration.options.map(Number).filter(Number.isFinite)
      : null;
    const aspectRatios = Array.isArray(variant?.aspectRatio) && variant.aspectRatio.length
      ? variant.aspectRatio.map(String)
      : null;
    const hasRefs = Boolean(variant?.references && typeof variant.references === "object");
    const inputProfiles = Array.isArray(variant?.inputProfiles) ? variant.inputProfiles : [];
    const constraintNotes = Array.isArray(variant?.summary)
      ? variant.summary.filter((line) => /二选一|必须|不能|需要同时|仅支持|不支持/.test(String(line))).map(String)
      : [];
    const notes = [
      ...(Array.isArray(variant?.notes) ? variant.notes.map(String) : []),
      ...constraintNotes
    ];
    return {
      tier: label,
      resolution: key && key !== "default" ? key : null,
      available: variant?.available !== false,
      price: variant?.price?.label ? String(variant.price.label) : null,
      allowed_seconds: allowedSeconds,
      duration_fixed: durationFixed,
      duration_fixed_label: variant?.duration?.label ? String(variant.duration.label) : null,
      aspect_ratios: aspectRatios,
      max_images: hasRefs ? (variant.references.image ?? null) : null,
      max_videos: hasRefs ? (variant.references.video ?? null) : null,
      max_audios: hasRefs ? (variant.references.audio ?? null) : null,
      supports_first_last_frame: hasRefs
        ? Boolean(variant.firstLastFrame)
        : (variant?.firstLastFrame ? true : null),
      first_last_frame_pair_required: Boolean(variant?.firstLastFrame?.mustPair),
      mutually_exclusive_with_references: Boolean(variant?.firstLastFrame?.mutexWithReferences)
        || inputProfiles.some((p) => p?.mutexWithReferences === true),
      input_profiles: inputProfiles,
      optional_controls: collectOptionalControls(inputProfiles),
      notes: [...new Set(notes)],
      parameters: []
    };
  });
}

function extractFlatVideoTiers(rawItem) {
  const resOptions = Array.isArray(rawItem?.resolution?.options) && rawItem.resolution.options.length
    ? rawItem.resolution.options.map(String)
    : [null];
  const durationFixed = Boolean(rawItem?.duration?.fixed);
  const allowedSeconds = Array.isArray(rawItem?.duration?.options) && rawItem.duration.options.length
    ? rawItem.duration.options.map(Number).filter(Number.isFinite)
    : null;
  const aspectRatios = Array.isArray(rawItem?.aspectRatio?.options) && rawItem.aspectRatio.options.length
    ? rawItem.aspectRatio.options.map(String)
    : null;
  const ref = rawItem?.reference && typeof rawItem.reference === "object" ? rawItem.reference : null;
  const maxFor = (node) => {
    if (!node || typeof node !== "object") return null;
    if (node.supported === false) return 0;
    return Number.isFinite(Number(node.max)) ? Number(node.max) : null;
  };
  const flf = ref?.firstLastFrame && typeof ref.firstLastFrame === "object" ? ref.firstLastFrame : null;
  const notes = Array.isArray(rawItem?.rules) ? rawItem.rules.map(String) : [];
  return resOptions.map((res) => ({
    tier: res || "默认",
    resolution: res,
    available: rawItem?.available !== false,
    price: null,
    allowed_seconds: allowedSeconds,
    duration_fixed: durationFixed,
    duration_fixed_label: rawItem?.duration?.label ? String(rawItem.duration.label) : null,
    aspect_ratios: aspectRatios,
    max_images: maxFor(ref?.images),
    max_videos: maxFor(ref?.videos),
    max_audios: maxFor(ref?.audios),
    supports_first_last_frame: flf ? Boolean(flf.supported) : null,
    first_last_frame_pair_required: Boolean(flf?.mustPair),
    mutually_exclusive_with_references: notes.some((line) => /不能同时|二选一/.test(line)),
    input_profiles: [],
    optional_controls: [],
    notes,
    parameters: []
  }));
}

/**
 * Defensively extract capability fields from a single Relay /v1/{media}/capabilities entry
 * regardless of minor schema naming differences.
 */
export function extractRelayCapabilityHints(rawItem) {
  if (!rawItem || typeof rawItem !== "object") return {};
  const id = String(rawItem.id || rawItem.model || rawItem.model_id || "").trim();
  const hints = { id };

  if (rawItem.available !== undefined) hints.available = rawItem.available !== false;
  if (rawItem.display_name || rawItem.displayName || rawItem.name) {
    hints.display_name = String(rawItem.display_name || rawItem.displayName || rawItem.name);
  }
  if (rawItem.provider || rawItem.owned_by) hints.provider = String(rawItem.provider || rawItem.owned_by);
  if (rawItem.pricing !== undefined || rawItem.price !== undefined) hints.pricing = rawItem.pricing ?? rawItem.price;
  if (rawItem.billing_mode || rawItem.billingMode) {
    hints.billing_mode = String(rawItem.billing_mode || rawItem.billingMode);
  }
  if (rawItem.typical_seconds || rawItem.typicalSeconds) {
    hints.typical_seconds = rawItem.typical_seconds || rawItem.typicalSeconds;
  }
  if (Array.isArray(rawItem.operations)) {
    hints.operations = rawItem.operations.map(String);
    if (hints.operations.includes("edit") && rawItem.supports_edit === undefined) {
      hints.supports_edit = true;
    }
  }
  if (Array.isArray(rawItem.endpoints)) hints.endpoints = rawItem.endpoints;
  if (Array.isArray(rawItem.parameters)) {
    const normalized = rawItem.parameters.map(normalizeImageParameterDescriptor).filter(Boolean);
    hints.parameters = normalized;
    Object.assign(hints, extractImageParamShortcuts(normalized));
  } else if (rawItem.parameters && typeof rawItem.parameters === "object") {
    hints.parameters = rawItem.parameters;
  }
  if (Array.isArray(rawItem.variants) && rawItem.variants.length) {
    hints.tiers = extractVideoVariantTiers(rawItem.variants);
  } else if (Array.isArray(rawItem.tiers) && rawItem.tiers.length) {
    hints.tiers = rawItem.tiers;
  } else if (rawItem.duration || rawItem.reference || rawItem.resolution?.options || rawItem.aspectRatio?.options) {
    hints.tiers = extractFlatVideoTiers(rawItem);
  }
  if (Array.isArray(rawItem.resolutions)) hints.resolutions = rawItem.resolutions;
  if (Array.isArray(rawItem.sizes)) hints.sizes = rawItem.sizes;
  if (Array.isArray(rawItem.aspect_ratios)) hints.aspect_ratios = rawItem.aspect_ratios;
  if (Array.isArray(rawItem.allowed_seconds) || Array.isArray(rawItem.seconds) || Array.isArray(rawItem.durations)) {
    hints.allowed_seconds = rawItem.allowed_seconds || rawItem.seconds || rawItem.durations;
  }
  if (rawItem.supports_edit !== undefined) hints.supports_edit = Boolean(rawItem.supports_edit);
  if (rawItem.supports_mask !== undefined) hints.supports_mask = Boolean(rawItem.supports_mask);
  if (rawItem.supports_transparent !== undefined) hints.supports_transparent = Boolean(rawItem.supports_transparent);
  else if (rawItem.supportsTransparentBackground !== undefined) {
    hints.supports_transparent = Boolean(rawItem.supportsTransparentBackground);
  } else if (Array.isArray(rawItem.backgrounds)) {
    hints.supports_transparent = rawItem.backgrounds.includes("transparent");
  }
  if (rawItem.supports_audio !== undefined) hints.supports_audio = Boolean(rawItem.supports_audio);
  if (rawItem.max_images !== undefined) hints.max_images = Number(rawItem.max_images);
  if (rawItem.max_videos !== undefined) hints.max_videos = Number(rawItem.max_videos);
  if (rawItem.max_audios !== undefined) hints.max_audios = Number(rawItem.max_audios);
  if (rawItem.supports_first_last_frame !== undefined) {
    hints.supports_first_last_frame = Boolean(rawItem.supports_first_last_frame);
  }
  return hints;
}

function isModelForMediaType(item, mediaType, knownIds, apiModelsAllMap) {
  const id = String(item?.id || item?.model || item?.model_id || "").trim();
  if (!id) return false;
  if (knownIds.has(id)) return true;

  const knownDoc = apiModelsAllMap.get(id);
  if (knownDoc) return knownDoc.media_type === mediaType;

  const declared = String(item?.media_type || item?.type || item?.category || "").toLowerCase();
  if (declared) {
    if (mediaType === "image" && /image/.test(declared)) return true;
    if (mediaType === "video" && /video/.test(declared)) return true;
    if (/chat|text|embedding|rerank|audio/.test(declared)) return false;
  }

  const caps = Array.isArray(item?.capabilities)
    ? item.capabilities.join(" ").toLowerCase()
    : item?.capabilities && typeof item.capabilities === "object"
      ? JSON.stringify(item.capabilities).toLowerCase()
      : "";
  if (caps) {
    if (mediaType === "image" && /image/.test(caps) && !/video/.test(caps)) return true;
    if (mediaType === "video" && /video/.test(caps)) return true;
  }

  if (mediaType === "image") {
    return /(gpt-image|dall-e|imagen|flux|seedream|qwen[-_]?image|grok-imagine-image|flash-image|nano-?banana|gemini-nano-banana|recraft|ideogram|midjourney)/i.test(id)
      && !/video/i.test(id);
  }
  if (mediaType === "video") {
    return /(seedance|minimax-h|hailuo|omni|veo|sora|kling|happywan|muse-video|wan[-_0-9]|runway|luma|pika|vidu|grok-imagine-video)/i.test(id);
  }
  return false;
}

function formatSecondsRange(tiers) {
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const nums = tiers.flatMap((t) => (Array.isArray(t.allowed_seconds) ? t.allowed_seconds : []));
  if (!nums.length) return null;
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  return {
    min: unique[0],
    max: unique[unique.length - 1],
    values: unique
  };
}

function formatPricingString(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") return `¥${value}`;
  if (typeof value === "object") {
    return value.summary || value.display || JSON.stringify(value);
  }
  return String(value);
}

/**
 * Merge Relay capabilities + Relay /v1/models + public /model-api-reference.txt
 * + public /api-models.txt + local official/community profiles.
 */
export function mergeMediaCatalog({
  mediaType,
  relayCapabilities = null,
  relayModels = null,
  apiModelsDoc = null,
  apiReferenceDoc = null,
  profileDoc = null
}) {
  const refSection = apiReferenceDoc?.[mediaType] || { notes: [], models: [] };
  const refMap = new Map((refSection.models || []).map((m) => [m.id, m]));
  const allApiModelsMap = new Map((apiModelsDoc?.models || []).map((m) => [m.id, m]));
  const mediaApiModelsMap = new Map(
    (apiModelsDoc?.models || []).filter((m) => m.media_type === mediaType).map((m) => [m.id, m])
  );

  const relayCapItems = Array.isArray(relayCapabilities?.data)
    ? relayCapabilities.data
    : Array.isArray(relayCapabilities)
      ? relayCapabilities
      : [];
  const relayCapMap = new Map();
  for (const item of relayCapItems) {
    const id = String(item?.id || item?.model || item?.model_id || "").trim();
    if (id) relayCapMap.set(id, item);
  }

  const relayModelItems = Array.isArray(relayModels?.data)
    ? relayModels.data
    : Array.isArray(relayModels)
      ? relayModels
      : [];
  const relayModelMap = new Map();
  const knownMediaIds = new Set([...relayCapMap.keys(), ...refMap.keys(), ...mediaApiModelsMap.keys()]);
  for (const item of relayModelItems) {
    const id = String(item?.id || item?.model || item?.model_id || "").trim();
    if (!id) continue;
    if (isModelForMediaType(item, mediaType, knownMediaIds, allApiModelsMap)) {
      relayModelMap.set(id, item);
    }
  }

  const hasRelayCapResponse = Array.isArray(relayCapabilities?.data) || Array.isArray(relayCapabilities);
  const hasRelayData = hasRelayCapResponse || relayModelMap.size > 0;
  const orderedIds = [];
  const seen = new Set();
  const pushId = (id) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  };

  if (hasRelayData) {
    for (const id of relayCapMap.keys()) pushId(id);
    for (const id of relayModelMap.keys()) pushId(id);
  } else {
    for (const id of refMap.keys()) pushId(id);
    for (const id of mediaApiModelsMap.keys()) pushId(id);
  }

  const models = orderedIds.map((id) => {
    const relayCap = relayCapMap.get(id) || null;
    const relayModel = relayModelMap.get(id) || null;
    const relayHints = extractRelayCapabilityHints(relayCap);
    const refModel = refMap.get(id) || null;
    const apiModel = mediaApiModelsMap.get(id) || null;
    const { match: profile_match, profile } = resolveModelProfile(id, profileDoc);

    const available = relayCap
      ? relayCap.available !== false
      : relayModel
        ? relayModel.available !== false
        : apiModel
          ? apiModel.available
          : true;

    const display_name =
      relayHints.display_name ||
      refModel?.display_name ||
      apiModel?.display_name ||
      profile?.display_name ||
      id;

    const provider =
      relayHints.provider ||
      refModel?.provider ||
      apiModel?.provider ||
      profile?.provider ||
      relayModel?.owned_by ||
      "";

    const pricing =
      formatPricingString(relayHints.pricing) ||
      refModel?.pricing ||
      apiModel?.pricing_summary ||
      null;

    const endpoints =
      (Array.isArray(relayHints.endpoints) && relayHints.endpoints.length ? relayHints.endpoints : null) ||
      (Array.isArray(refModel?.endpoints) && refModel.endpoints.length ? refModel.endpoints : null) ||
      (mediaType === "image"
        ? (relayHints.operations?.includes("edit") || apiModel?.capabilities_zh?.includes("图片编辑"))
          ? ["POST /v1/images/generations", "POST /v1/images/edits", "POST /v1/images/jobs"]
          : ["POST /v1/images/generations", "POST /v1/images/jobs"]
        : ["POST /v1/videos", "GET /v1/videos/{id}"]);

    const entry = {
      id,
      media_type: mediaType,
      display_name,
      provider,
      available,
      pricing,
      endpoints,
      notes: refModel?.notes || [],
      profile_match,
      profile,
      live_capability: relayCap || relayModel || null
    };

    if (mediaType === "image") {
      const refParams = Array.isArray(refModel?.parameters)
        ? refModel.parameters.map(normalizeImageParameterDescriptor).filter(Boolean)
        : [];
      const refParamMap = new Map(refParams.map((p) => [p.name, p]));
      let mergedParams;
      if (Array.isArray(relayHints.parameters) && relayHints.parameters.length) {
        mergedParams = relayHints.parameters.map((param) => {
          const refMatch = refParamMap.get(param.name);
          if (!refMatch) return param;
          return {
            ...param,
            behavior: param.behavior || refMatch.behavior || (param.enforced ? "严格生效" : "按能力卡透传"),
            values_text: param.values_text || refMatch.values_text || ""
          };
        });
      } else {
        mergedParams = refParams;
      }
      entry.parameters = mergedParams;
      const shortcuts = extractImageParamShortcuts(mergedParams);
      entry.supported_param_names = shortcuts.supported_param_names;
      if (relayHints.sizes || shortcuts.sizes) entry.sizes = relayHints.sizes || shortcuts.sizes;
      if (relayHints.qualities || shortcuts.qualities) entry.qualities = relayHints.qualities || shortcuts.qualities;
      if (relayHints.output_formats || shortcuts.output_formats) entry.output_formats = relayHints.output_formats || shortcuts.output_formats;
      if (relayHints.backgrounds || shortcuts.backgrounds) entry.backgrounds = relayHints.backgrounds || shortcuts.backgrounds;
      if (relayHints.aspect_ratios || shortcuts.aspect_ratios) entry.aspect_ratios = relayHints.aspect_ratios || shortcuts.aspect_ratios;
      if (relayHints.max_n !== undefined || shortcuts.max_n !== undefined) entry.max_n = relayHints.max_n ?? shortcuts.max_n;
      entry.supports_edit =
        relayHints.supports_edit ??
        refModel?.supports_edit ??
        Boolean(apiModel?.capabilities_zh?.includes("图片编辑") || endpoints.some((e) => String(e).includes("edits")));
      entry.supports_mask = relayHints.supports_mask ?? false;
      entry.supports_transparent =
        relayHints.supports_transparent ??
        (Array.isArray(entry.backgrounds) ? entry.backgrounds.includes("transparent") : undefined) ??
        refModel?.supports_transparent ??
        profile?.routing_signals?.supports_transparent ??
        null;
    } else {
      let tiers = Array.isArray(relayHints.tiers) && relayHints.tiers.length
        ? relayHints.tiers
        : Array.isArray(refModel?.tiers)
          ? refModel.tiers
          : [];
      if (!tiers.length && (
        Array.isArray(relayHints.resolutions) ||
        Array.isArray(relayHints.allowed_seconds) ||
        Array.isArray(relayHints.aspect_ratios) ||
        relayHints.max_images !== undefined ||
        relayHints.max_videos !== undefined ||
        relayHints.max_audios !== undefined ||
        relayHints.supports_first_last_frame !== undefined
      )) {
        const resList = Array.isArray(relayHints.resolutions) && relayHints.resolutions.length
          ? relayHints.resolutions
          : [null];
        tiers = resList.map((res) => ({
          tier: res ? String(res) : "默认",
          resolution: res ? String(res) : null,
          allowed_seconds: Array.isArray(relayHints.allowed_seconds)
            ? relayHints.allowed_seconds.map(Number).filter(Number.isFinite)
            : null,
          duration_fixed: false,
          duration_fixed_label: null,
          aspect_ratios: Array.isArray(relayHints.aspect_ratios) ? relayHints.aspect_ratios.map(String) : null,
          max_images: relayHints.max_images ?? null,
          max_videos: relayHints.max_videos ?? null,
          max_audios: relayHints.max_audios ?? (relayHints.supports_audio === false ? 0 : null),
          supports_first_last_frame: relayHints.supports_first_last_frame ?? null,
          first_last_frame_pair_required: false,
          mutually_exclusive_with_references: false,
          input_profiles: [],
          optional_controls: [],
          notes: [],
          parameters: []
        }));
      }
      entry.tiers = tiers;
      entry.tier_names = tiers.map((t) => t.tier);
      entry.seconds_summary = formatSecondsRange(tiers);
      entry.has_fixed_duration_only = tiers.length > 0 && tiers.every((t) => t.duration_fixed === true);
      entry.optional_controls = [...new Set(tiers.flatMap((t) => (Array.isArray(t.optional_controls) ? t.optional_controls : [])))];
      if (relayHints.billing_mode) entry.billing_mode = relayHints.billing_mode;
      if (relayHints.typical_seconds) entry.typical_seconds = relayHints.typical_seconds;
      const anyAudioMeasured = tiers.some((t) => t.max_audios !== null && t.max_audios !== undefined);
      entry.supports_audio_reference =
        relayHints.max_audios !== undefined
          ? relayHints.max_audios > 0
          : relayHints.supports_audio !== undefined
            ? relayHints.supports_audio
            : tiers.some((t) => (t.max_audios ?? 0) > 0)
              ? true
              : anyAudioMeasured
                ? false
                : null;
      const anyFlfTrue = tiers.some((t) => t.supports_first_last_frame === true);
      const anyFlfMeasured = tiers.some((t) => t.supports_first_last_frame !== null && t.supports_first_last_frame !== undefined);
      entry.supports_first_last_frame =
        relayHints.supports_first_last_frame ??
        (anyFlfTrue ? true : anyFlfMeasured ? false : null);
    }

    return entry;
  });

  return {
    media_type: mediaType,
    source: {
      relay_capabilities: relayCapMap.size > 0,
      relay_models: relayModelMap.size > 0,
      station_reference: Boolean(apiReferenceDoc),
      station_models: Boolean(apiModelsDoc),
      station_models_generated_at: apiModelsDoc?.generated_at || null
    },
    station_notes: refSection.notes || [],
    data: models,
    models
  };
}

function escapeCell(value) {
  return String(value ?? "—")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatSecondsCompact(secondsList) {
  if (!Array.isArray(secondsList) || !secondsList.length) return "—";
  const sorted = [...new Set(secondsList)].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
      continue;
    }
    ranges.push(start === prev ? `${start}` : `${start}..${prev}`);
    start = sorted[i];
    prev = sorted[i];
  }
  ranges.push(start === prev ? `${start}` : `${start}..${prev}`);
  return `${ranges.join(", ")}s`;
}

/**
 * Render a merged media catalog into a clean Markdown report containing:
 * 1) Live model selection matrix (strengths & pitfalls)
 * 2) Live parameter interface table (including per-tier video capabilities)
 * 3) Official prompting formula & community tips
 */
export function formatCapabilitiesTable(catalog) {
  const mediaType = catalog?.media_type === "video" ? "video" : "image";
  const models = Array.isArray(catalog?.models) ? catalog.models : Array.isArray(catalog?.data) ? catalog.data : [];
  const lines = [];

  lines.push(mediaType === "image" ? "# 星算实时生图模型与参数接口表" : "# 星算实时视频模型与参数接口表");
  lines.push("");

  const src = catalog?.source || {};
  const sourceLabels = [
    src.relay_capabilities ? "Relay 账户实时能力卡" : null,
    src.relay_models ? "Relay 模型列表" : null,
    src.station_reference ? "主站实时参数参考" : null,
    src.station_models ? `主站实时目录${src.station_models_generated_at ? ` (${src.station_models_generated_at})` : ""}` : null
  ].filter(Boolean);
  lines.push(`- 数据来源：${sourceLabels.length ? sourceLabels.join(" + ") : "本地画像基线"}`);
  lines.push(`- 当前模型数量：${models.length}`);
  if (Array.isArray(catalog?.station_notes) && catalog.station_notes.length) {
    lines.push("");
    lines.push("## 站内全局重要说明");
    for (const note of catalog.station_notes) lines.push(`- ${note}`);
  }

  lines.push("");
  lines.push("## 一、模型特长与选型对照表");
  lines.push("");

  if (mediaType === "image") {
    lines.push("| 模型 ID | 厂商 | 参考计费 | 状态 | 画像匹配 | 核心定位与擅长场景 | 避坑提醒 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const m of models) {
      const strengths = m.profile?.best_for?.slice(0, 2).join("；") || m.profile?.strengths?.slice(0, 2).join("；") || "见实时能力";
      const positioning = m.profile?.positioning ? `${m.profile.positioning}（${strengths}）` : strengths;
      const avoid = m.profile?.avoid_when?.slice(0, 2).join("；") || m.profile?.weaknesses?.slice(0, 2).join("；") || "—";
      lines.push(
        `| \`${escapeCell(m.id)}\` | ${escapeCell(m.provider)} | ${escapeCell(m.pricing)} | ${m.available ? "可用" : "不可用"} | ${escapeCell(m.profile_match)} | ${escapeCell(positioning)} | ${escapeCell(avoid)} |`
      );
    }

    lines.push("");
    lines.push("## 二、生图 CLI 与主站参数接口表");
    lines.push("");
    lines.push("| CLI 参数 | API 字段 | 适用命令 | 取值说明 |");
    lines.push("| --- | --- | --- | --- |");
    lines.push("| `--prompt` | `prompt` *(必填)* | `generate` / `edit` | 按模型官方结构写好的提示词（原样直达模型） |");
    lines.push("| `--model` | `model` | `generate` / `edit` | 省略或 `auto` 时按实时能力与特长自动选型 |");
    lines.push("| `--n` | `n` | `generate` / `edit` | `1..10` 整数（按模型上限校验），直接决定扣费张数 |");
    lines.push("| `--size` | `size` | `generate` / `edit` | 尺寸（如 `1024x1024` 或 `16:9`），按实时能力卡校验 |");
    lines.push("| `--aspect-ratio` | 映射为 `size`（仅明确支持时透传 `aspect_ratio`） | `generate` / `edit` | 画幅比例，自动映射为当前模型合法 `size`，避免误发 400 |");
    lines.push("| `--quality` | `quality` | `generate` / `edit` | 按模型自动对齐（如 `low/medium/high` 或 `1k/2k/4k/8k`） |");
    lines.push("| `--background` | `background` | `generate` / `edit` | `auto` / `transparent` / `opaque`（透明底需配 `png`/`webp`） |");
    lines.push("| `--output-format` | `output_format` | `generate` / `edit` | `png` / `jpeg` / `webp` |");
    lines.push("| `--input-fidelity` | `input_fidelity` | `edit` | `low` / `high`（仅图生图原图保真度） |");
    lines.push("| `--thinking-level` | `thinking_level` | `generate` / `edit` | 仅声明支持的模型（如 `gemini-nano-banana-3`: `minimal/medium/high`） |");
    lines.push("| `--layer` / `--layer-max-count` | `layer` / `layer_max_count` | `generate` / `edit` | 仅声明支持的模型（图层拆解 `1..6`） |");
    lines.push("| `--extra-param` | 自定义声明字段 | `generate` / `edit` | `key=value`（可重复），用于透传模型新声明字段 |");
    lines.push("| `--input` / `--image` | `image[]` | `edit` | 本地图片路径（可多次传入或逗号分隔多张参考图） |");
    lines.push("| `--async` / `--wait` / `--timeout` / `--initial-delay` | `POST /v1/images/jobs` + 轮询 | `generate` / `edit` | 异步任务，加 `--wait` 自动轮询；超时不重投 |");
    lines.push("| `--output` | 本地落盘路径 | `generate` / `edit` / `watch` / `download` | 一步保存 `url` 或 `b64_json` 结果到本地（支持多图编号） |");

    for (const m of models) {
      lines.push("");
      lines.push(`### \`${m.id}\` 参数详情（${m.display_name}）`);
      lines.push(`- 端点：${(m.endpoints || []).map((e) => `\`${e}\``).join("、") || "—"}`);
      if (Array.isArray(m.parameters) && m.parameters.length) {
        lines.push("");
        lines.push("| API 字段 | 必填 | 取值 | 站点生效说明 |");
        lines.push("| --- | --- | --- | --- |");
        for (const p of m.parameters) {
          const fieldName = p.field || p.name || "";
          const valuesStr = p.values_text || (Array.isArray(p.values) ? p.values.join(" | ") : p.values) || "—";
          const behaviorStr = p.behavior || p.description || (p.enforced ? "严格生效" : "按能力卡透传");
          lines.push(`| \`${escapeCell(fieldName)}\` | ${p.required ? "是" : "否"} | ${escapeCell(valuesStr)} | ${escapeCell(behaviorStr)} |`);
        }
      } else {
        lines.push("- 参数表：主站参数参考暂未单列该模型字段，按实时能力卡与兼容端点参数提交。");
      }
      if (Array.isArray(m.notes) && m.notes.length) {
        for (const note of m.notes) lines.push(`- 注意：${note}`);
      }
    }
  } else {
    lines.push("| 模型 ID | 厂商 | 参考价格 | 时长范围 | 分辨率档位 | 状态 | 核心定位与擅长场景 | 避坑提醒 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const m of models) {
      const secSummary = m.seconds_summary ? `${m.seconds_summary.min}–${m.seconds_summary.max}s` : "见能力卡";
      const tierNames = (m.tier_names || []).join("/") || "—";
      const strengths = m.profile?.best_for?.slice(0, 2).join("；") || m.profile?.strengths?.slice(0, 2).join("；") || "见实时能力";
      const positioning = m.profile?.positioning ? `${m.profile.positioning}（${strengths}）` : strengths;
      const avoid = m.profile?.avoid_when?.slice(0, 2).join("；") || m.profile?.weaknesses?.slice(0, 2).join("；") || "—";
      lines.push(
        `| \`${escapeCell(m.id)}\` | ${escapeCell(m.provider)} | ${escapeCell(m.pricing)} | ${escapeCell(secSummary)} | ${escapeCell(tierNames)} | ${m.available ? "可用" : "不可用"} | ${escapeCell(positioning)} | ${escapeCell(avoid)} |`
      );
    }

    lines.push("");
    lines.push("## 二、视频 CLI 参数映射与分档参数矩阵");
    lines.push("");
    lines.push("| CLI 参数 | API 字段 | 适用命令 | 说明 |");
    lines.push("| --- | --- | --- | --- |");
    lines.push("| `--prompt` | `prompt` *(必填)* | `create` | 按模型官方结构写好的分镜/动作提示词（原样直达模型） |");
    lines.push("| `--model` | `model` | `create` | 省略或 `auto` 时按实时能力、时长与素材约束自动选型 |");
    lines.push("| `--seconds` / `--duration` | `seconds`（兼容 `duration`） | `create` | 整数秒（默认 8；超过 8 秒须传 `--confirm-spend`） |");
    lines.push("| `--resolution` | `resolution` | `create` | 分辨率档位（自动规范大小写如 `720P`、`1080P`、`768P`） |");
    lines.push("| `--aspect-ratio` | `aspect_ratio` | `create` | 画幅比例（`16:9` / `9:16` / `1:1` / `4:3` / `3:4` / `21:9` / `adaptive` / `auto`，视模型而定） |");
    lines.push("| `--images` | `images` | `create` | 参考图片（本地路径先传 `/v1/files`，上限按档位） |");
    lines.push("| `--videos` | `videos` | `create` | 参考视频（本地路径先传 `/v1/files`，上限按档位） |");
    lines.push("| `--audios` | `audios` | `create` | 参考音频（本地路径先传 `/v1/files`，注意 `omni` 不支持） |");
    lines.push("| `--first-frame` / `--last-frame` | `first_image_url` / `last_image_url` | `create` | 首尾帧（部分模型/档位不支持，或与参考素材互斥） |");
    lines.push("| `--generate-audio`（兼容 `--audio`） | `generate_audio` | `create` | 布尔字面量，仅部分档位支持 |");
    lines.push("| `--seed` | `seed` | `create` | 整数随机种子，仅部分档位支持 |");
    lines.push("| `--negative-prompt` | `negative_prompt` | `create` | 负向提示词（按模型档位支持） |");
    lines.push("| `--camera-movement` | `camera_movement` | `create` | 运镜控制（如 `muse-video-*`） |");
    lines.push("| `--style` / `--style-preset` / `--custom-style` | 同名下划线字段 | `create` | 风格预设与自定义风格（按模型档位支持） |");
    lines.push("| `--skill-preset` / `--custom-skill` | 同名下划线字段 | `create` | 调度技能预设（按模型档位支持） |");
    lines.push("| `--mute-voice` / `--prompt-extend` / `--watermark` | 同名下划线字段 | `create` | 布尔控制项（按模型档位支持） |");
    lines.push("| `--previous-video` | `previous_video` | `create` | 续写源视频（仅允许公网 `https://` 地址） |");
    lines.push("| `--extra-param` | 自定义声明字段 | `create` | `key=value`（可重复），透传新声明控制参数 |");
    lines.push("| `--output` | 本地落盘路径 | `create --wait` / `watch` / `download` | 完成后一步下载视频到本地 |");

    lines.push("");
    lines.push("### 全模型分档位实时参数表");
    lines.push("");
    lines.push("| 模型 ID | 档位 | `resolution` 传值 | 允许 `seconds` | 画幅 `aspect_ratio` | `images` 上限 | `videos` 上限 | `audios` 上限 | 首尾帧 | 可选控制项 / 特殊约束 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");

    for (const m of models) {
      if (!Array.isArray(m.tiers) || !m.tiers.length) {
        lines.push(`| \`${escapeCell(m.id)}\` | 默认 | — | — | — | — | — | — | — | 见实时能力卡 |`);
        continue;
      }
      for (const t of m.tiers) {
        const resVal = t.resolution ? `\`${t.resolution}\`` : "不传";
        const secStr = t.duration_fixed
          ? `固定 ${t.duration_fixed_label || "不可调"}`
          : formatSecondsCompact(t.allowed_seconds);
        const ratios = Array.isArray(t.aspect_ratios) ? t.aspect_ratios.join("/") : "—";
        const imgMax = t.max_images === 0 ? "不支持" : t.max_images ?? "—";
        const vidMax = t.max_videos === 0 ? "不支持" : t.max_videos ?? "—";
        const audMax = t.max_audios === 0 ? "不支持" : t.max_audios ?? "—";
        const profiles = Array.isArray(t.input_profiles) ? t.input_profiles : [];
        const onlyFirstFrame = profiles.length > 0 && profiles.every((p) => p?.frames === "first" || p?.frames === "none") && profiles.some((p) => p?.frames === "first");
        const flf = t.supports_first_last_frame === false
          ? "不支持"
          : onlyFirstFrame
            ? "仅支持首帧"
            : t.first_last_frame_pair_required
              ? "支持（需成对）"
              : t.supports_first_last_frame === true
                ? "支持"
                : "—";
        const extraBits = [];
        if (t.price) extraBits.push(t.price);
        if (Array.isArray(t.optional_controls) && t.optional_controls.length) {
          extraBits.push(`控制:${t.optional_controls.join(",")}`);
        }
        const totalLimits = [...new Set(profiles.map((p) => Number(p?.totalItemsMax)).filter((n) => Number.isFinite(n) && n > 0))];
        if (totalLimits.length) extraBits.push(`素材总数≤${Math.max(...totalLimits)}`);
        if (profiles.some((p) => p?.audioRequiresVisual)) extraBits.push("音频须配图或视频");
        if (profiles.some((p) => p?.audioRequiresVideo)) extraBits.push("音频须配视频");
        if (t.notes?.length) extraBits.push(...t.notes);
        else if (t.mutually_exclusive_with_references) extraBits.push("首尾帧与参考素材二选一");
        const noteText = extraBits.length ? extraBits.join("；") : "—";
        lines.push(
          `| \`${escapeCell(m.id)}\` | ${escapeCell(t.tier)} | ${escapeCell(resVal)} | ${escapeCell(secStr)} | ${escapeCell(ratios)} | ${escapeCell(imgMax)} | ${escapeCell(vidMax)} | ${escapeCell(audMax)} | ${escapeCell(flf)} | ${escapeCell(noteText)} |`
        );
      }
    }
  }

  lines.push("");
  lines.push("## 三、官方用法公式与社区真实反馈");
  for (const m of models) {
    if (!m.profile) continue;
    lines.push("");
    lines.push(`### \`${m.id}\`（${m.display_name}）`);
    if (m.profile.official_usage_logic?.prompt_formula) {
      lines.push(`- 官方提示词公式：\`${m.profile.official_usage_logic.prompt_formula}\``);
    } else if (m.profile.prompt_strategy) {
      lines.push(`- 提示词写法：${m.profile.prompt_strategy}`);
    }
    if (Array.isArray(m.profile.official_usage_logic?.key_rules) && m.profile.official_usage_logic.key_rules.length) {
      lines.push(`- 官方关键规则：${m.profile.official_usage_logic.key_rules.join("；")}`);
    }
    if (Array.isArray(m.profile.community_feedback?.praised) && m.profile.community_feedback.praised.length) {
      lines.push(`- 社区好评点：${m.profile.community_feedback.praised.join("；")}`);
    }
    if (Array.isArray(m.profile.community_feedback?.pitfalls) && m.profile.community_feedback.pitfalls.length) {
      lines.push(`- 社区常见坑：${m.profile.community_feedback.pitfalls.join("；")}`);
    }
    if (Array.isArray(m.profile.community_feedback?.pro_tips) && m.profile.community_feedback.pro_tips.length) {
      lines.push(`- 社区实战技巧：${m.profile.community_feedback.pro_tips.join("；")}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
