import fs from "node:fs/promises";
import { createWriteStream, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import crypto from "node:crypto";

/**
 * 安装器写在技能根目录里的运行时配置。
 *
 * 它存在的唯一理由：授权状态目录是 `sha256(auth_base_url + "\n" + base_url)` 的
 * 前 24 位十六进制。客户端（星算助手）写授权时用的是**它当时连着的那对地址**，
 * 而技能以前只会用写死的生产地址去算 —— 开发实例里客户端连 `192.168.2.7:3080`
 * 写进 A 目录，技能按 `xsai5.xyz` 去 B 目录找，两个目录永远碰不上。用户看到的是
 * 「明明授权过了，用的时候还让我再授权一次」。
 *
 * 所以安装器把这对地址随技能一起落盘，技能按它算目录，两边就落在同一处。
 * 文件名以 `.` 开头：各家技能的扫描器都跳过隐藏文件，它不会污染技能的文件清单，
 * 也不会被算成「装了一半」缺的那个文件。
 */
export const RUNTIME_CONFIG_FILE = ".xsai-runtime.json";

const OFFICIAL_MEDIA_ORIGINS = new Set([
  "https://api.xsai5.xyz",
  "https://la.api.xsai5.xyz",
  "https://api-hk.xsai5.xyz"
]);

const FATAL_AUTH_CODES = new Set([
  "invalid_grant",
  "invalid_client",
  "access_denied",
  "expired_token",
  "unauthorized",
  "auth_recovery_required",
  "http_401",
  "authentication_error"
]);

const SCOPE_ERROR_CODES = new Set([
  "scope_required",
  "invalid_scope",
  "insufficient_scope",
  "permission_error"
]);

const TRANSIENT_POLL_CODES = new Set([
  "network_error",
  "timeout",
  "http_408",
  "http_429",
  "http_502",
  "http_503",
  "http_504"
]);

export function parseSemver(value) {
  const cleaned = String(value || "").trim().replace(/^v/i, "").replace(/[-+].*$/, "");
  if (!cleaned) return null;
  const parts = cleaned.split(".");
  if (parts.length < 2 || parts.length > 4) return null;
  const numbers = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
  return numbers.every((num) => Number.isInteger(num) && num >= 0) ? numbers : null;
}

export function sanitizeErrorMessage(message, fallback = "请求失败") {
  const raw = String(message ?? "").trim();
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, "Bearer [已脱敏]")
    .replace(/xsai_(?:ext_)?(?:at|rt|dc|sk)_[A-Za-z0-9_\-]+/gi, "[已脱敏]")
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}/g, "[已脱敏]")
    .replace(/\bghp_[A-Za-z0-9]{16,}/g, "[已脱敏]")
    .replace(/(?:\/(?:home|Users|tmp|var|www|etc|root|opt)\/[^\s"'`,;)}\]]+|[A-Za-z]:\\[^\s"'`,;)}\]]+)/g, "[路径已隐藏]")
    .replace(/\{[^{}]*"(?:api_?key|token|secret|password|authorization|provider_secret|credential)"[^{}]*\}/gi, "[已脱敏]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, 300) : fallback;
}

export function isNewerVersion(latest, current) {
  const left = parseSemver(latest);
  const right = parseSemver(current);
  if (!left || !right) return false;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

export function parseScopes(raw) {
  const parts = Array.isArray(raw)
    ? raw.flatMap((item) => String(item || "").split(/[\s,]+/))
    : String(raw || "").split(/[\s,]+/);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

// 只有这些错误才说明授权本身真的不可用、必须重新走一次授权。其余（断网、
// 超时、5xx、限流、响应损坏）都是暂时性故障：曾经把它们一并当成"状态损坏"，
// 结果一次网络抖动就把技能永久锁死 —— 连 auth login 都进不去，只能手删状态文件。
export function isFatalAuthError(error) {
  const code = String(error?.code || "");
  if (code === "invalid_scope" || code === "scope_required") return false;
  if (Number(error?.status) === 401) return true;
  if (FATAL_AUTH_CODES.has(code)) return true;
  return String(error?.errorType || "") === "authentication_error";
}

export function isScopeError(error) {
  const code = String(error?.code || "");
  const errorType = String(error?.errorType || "");
  if (SCOPE_ERROR_CODES.has(code) || SCOPE_ERROR_CODES.has(errorType)) return true;
  if (Number(error?.status) === 403) {
    return /scope|权限不足|缺少.*权限/i.test(String(error?.message || ""));
  }
  return false;
}

function cleanBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

/**
 * 把 `{ auth_base_url, base_url }` 收敛成两个**只有源**的地址。
 *
 * 读不到、不是 JSON、字段缺失或不合法都返回 null —— 一个坏掉的配置文件不该让
 * 技能整个起不来，回落到写死的生产默认值即可（那正是它今天的行为）。
 */
function readRuntimeConfig(configDir) {
  if (!configDir) return null;
  try {
    const parsed = JSON.parse(readFileSync(path.join(configDir, RUNTIME_CONFIG_FILE), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const auth = originOnly(parsed.auth_base_url);
    const api = originOnly(parsed.base_url);
    return auth && api ? { authBaseUrl: auth, baseUrl: api } : null;
  } catch { return null; }
}

function originOnly(value) {
  const candidate = cleanBaseUrl(value);
  if (!candidate) return "";
  try {
    const url = new URL(candidate);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") return "";
    return url.origin;
  } catch { return ""; }
}

function trustedBaseUrl(value, configured) {
  const candidate = cleanBaseUrl(value || configured);
  try {
    const candidateUrl = new URL(candidate);
    const configuredUrl = new URL(cleanBaseUrl(configured));
    if (!/^https?:$/.test(candidateUrl.protocol) || candidateUrl.origin !== configuredUrl.origin || candidateUrl.username || candidateUrl.password || candidateUrl.search || candidateUrl.hash || candidateUrl.pathname !== "/") throw new Error("untrusted base url");
    return candidateUrl.origin;
  } catch {
    throw Object.assign(new Error("授权服务地址不受信任"), { code: "invalid_request" });
  }
}

function endpoint(baseUrl, pathname) {
  const pathPart = String(pathname || "");
  if (!pathPart.startsWith("/") || pathPart.startsWith("//") || pathPart.includes("\\")) throw Object.assign(new Error("请求路径无效"), { code: "invalid_request" });
  return `${cleanBaseUrl(baseUrl)}${pathPart}`;
}

function stateRoot(envName, defaultName) {
  return path.resolve(process.env[envName] || process.env.XSAI_AUTH_STATE_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), defaultName));
}

function namespaceFor(authUrl, apiUrl) {
  return crypto.createHash("sha256").update(`${authUrl}\n${apiUrl}`).digest("hex").slice(0, 24);
}

export function createExternalSkillRuntime({
  clientId,
  consumerClientId = clientId,
  cliCommand = "xsai-skill",
  skillId = "",
  skillVersion = "",
  skillRepository = "",
  updateCheckTtlMs = 24 * 60 * 60 * 1000,
  updateCheckTimeoutMs = 1500,
  defaultBaseUrl,
  defaultAuthBaseUrl = defaultBaseUrl,
  configDir,
  stateEnv,
  stateName,
  defaultScopes = [],
  now = Date.now
}) {
  // 安装器注入的地址优先，但没有它就是今天的老行为（写死的生产默认值）——
  // 手抄安装的技能、老版本装的技能都不会因此变砖。
  //
  // 注入值只要求「合法且只有源」：这份文件是我们自己的安装器写进技能目录的，
  // 而技能目录本身就是用户可写的（用户能直接改 scripts/），它不构成新的信任边界。
  // 真正的防护在下一层 —— 之后每个来自**状态文件**的地址都要和这里定下的值同源。
  const injected = readRuntimeConfig(configDir);
  const configuredBaseUrl = originOnly(injected?.baseUrl) || trustedBaseUrl(defaultBaseUrl, defaultBaseUrl);
  const configuredAuthBaseUrl = originOnly(injected?.authBaseUrl) || trustedBaseUrl(defaultAuthBaseUrl, defaultAuthBaseUrl);
  const normalizedDefaultScopes = parseScopes(defaultScopes);
  const stateDir = () => {
    const configuredState = stateEnv && process.env[stateEnv];
    const sharedStateRoot = stateRoot(stateEnv, stateName);
    return configuredState ? path.resolve(configuredState) : path.join(sharedStateRoot, namespaceFor(configuredAuthBaseUrl, configuredBaseUrl));
  };
  const statePath = () => path.join(stateDir(), "auth.json");
  const lockPath = () => path.join(stateDir(), ".auth.lock");
  const loginLockPath = () => path.join(stateDir(), ".login.lock");
  const updateCachePath = () => path.join(stateDir(), "update-check.json");
  let cachedAccessToken = null;
  let cachedAccessExpiresAt = 0;
  let cachedStateKey = null;

  function cacheKeyFor(state) {
    if (!state?.refresh_token) return null;
    return `${statePath()}::${state.auth_base_url || ""}::${state.refresh_token}::${state.updated_at || ""}`;
  }

  function clearMemoryCache() {
    cachedAccessToken = null;
    cachedAccessExpiresAt = 0;
    cachedStateKey = null;
  }

  async function readState() {
    try {
      const state = JSON.parse(await fs.readFile(statePath(), "utf8"));
      return state && typeof state === "object" ? state : null;
    } catch { return null; }
  }

  async function writeState(state) {
    await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const temporary = `${statePath()}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    let renamed = false;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      await fs.chmod(temporary, 0o600);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await fs.rename(temporary, statePath());
          renamed = true;
          break;
        } catch (error) {
          if ((error.code === "EPERM" || error.code === "EBUSY") && attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
      await fs.chmod(statePath(), 0o600);
    } finally {
      if (!renamed) await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  async function acquireFileLock(targetLockPath) {
    const tmp = `${targetLockPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const payload = `${process.pid} ${now()}\n`;
    try {
      await fs.writeFile(tmp, payload, { mode: 0o600 });
      try {
        await fs.link(tmp, targetLockPath);
        return;
      } catch (error) {
        if (error.code === "EEXIST") throw error;
        if (!["EPERM", "EXDEV", "ENOSYS", "ENOTSUP", "EINVAL"].includes(error.code)) throw error;
      }
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
    const handle = await fs.open(targetLockPath, "wx", 0o600);
    try {
      await handle.writeFile(payload);
    } finally {
      await handle.close();
    }
  }

  async function withFileLock(targetLockPath, fn, { wait = true, waitTimeoutMs = 1_500, staleMs = 35_000 } = {}) {
    await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const started = Date.now();
    while (true) {
      try {
        await acquireFileLock(targetLockPath);
        try { return await fn(); } finally { await fs.rm(targetLockPath, { force: true }).catch(() => {}); }
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        let stale = false;
        try {
          const [raw, stat] = await Promise.all([
            fs.readFile(targetLockPath, "utf8"),
            fs.stat(targetLockPath)
          ]);
          const trimmed = String(raw || "").trim();
          const parts = trimmed.split(/\s+/);
          const pid = Number(parts[0]);
          const lockTs = Number(parts[1]);
          let ownerAlive = null;
          if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, 0); ownerAlive = true; }
            catch (killErr) { ownerAlive = killErr.code === "ESRCH" ? false : null; }
          }
          const emptyStale = trimmed === "" && (Date.now() - stat.mtimeMs) > 1_000;
          const tsExpired = Number.isFinite(lockTs) && lockTs > 0 && (now() - lockTs) > staleMs;
          const mtimeExpired = (Date.now() - stat.mtimeMs) > staleMs;
          stale = ownerAlive === false || emptyStale || tsExpired || mtimeExpired;
        } catch (inspectErr) {
          if (inspectErr.code === "ENOENT") continue;
        }
        if (stale) {
          await fs.rm(targetLockPath, { force: true }).catch(() => {});
          continue;
        }
        if (!wait || (Date.now() - started) > waitTimeoutMs) {
          throw Object.assign(new Error("授权操作正在进行，请稍后重试"), { code: "auth_busy" });
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  function withAuthLock(fn, options = {}) {
    return withFileLock(lockPath(), fn, { staleMs: 35_000, ...options });
  }

  function withLoginLock(fn, options = {}) {
    return withFileLock(loginLockPath(), fn, { wait: false, staleMs: 660_000, ...options });
  }

  async function removeState() {
    return withAuthLock(async () => {
      clearMemoryCache();
      await fs.rm(statePath(), { force: true });
    }, { wait: true });
  }

  async function fetchJson(url, options = {}, fetchImpl = globalThis.fetch) {
    const { timeoutMs = 30_000, ...fetchOptions } = options;
    const resolvedTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : 30_000;
    let response;
    let text;
    try {
      response = await fetchImpl(url, {
        ...fetchOptions,
        redirect: "error",
        signal: fetchOptions.signal || AbortSignal.timeout(resolvedTimeoutMs)
      });
      text = await response.text();
    } catch (error) {
      throw Object.assign(new Error("网络请求失败"), { code: error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" : "network_error" });
    }
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!response.ok) {
      const hasStructuredJson = Boolean(body && typeof body === "object");
      const source = typeof body?.error === "string"
        ? { code: body.error, error: body.error, error_description: body.error_description }
        : body?.error || body || {};
      const errorType = source?.type ? String(source.type) : undefined;
      const rawCode = source?.code || source?.error || errorType || `http_${response.status}`;
      const param = source?.param || source?.parameter ? String(source.param || source.parameter) : undefined;
      const requestId = response.headers?.get?.("x-nexai-request-id")
        || (body?.request_id ? String(body.request_id) : undefined);
      throw Object.assign(new Error(String(source.message || source.error_description || "请求失败")), {
        code: String(rawCode),
        errorType,
        status: response.status,
        hasStructuredJson,
        ...(param ? { param } : {}),
        ...(requestId ? { requestId } : {}),
        retryAfterMs: Number(response.headers?.get?.("retry-after") || 0) * 1000 || undefined
      });
    }
    if (!body || typeof body !== "object") throw Object.assign(new Error("服务响应格式无效"), { code: "invalid_response" });
    return body;
  }

  async function tokenFromRefresh(state, fetchImpl = globalThis.fetch, signal) {
    if (!state?.refresh_token) {
      throw Object.assign(new Error("请先完成设备授权"), { code: "auth_required" });
    }
    trustedBaseUrl(state.auth_base_url, configuredAuthBaseUrl);
    return withAuthLock(async () => {
      const latest = await readState();
      if (!latest?.refresh_token) throw Object.assign(new Error("请先完成设备授权"), { code: "auth_required" });
      if (latest.auth_recovery_required) throw Object.assign(new Error("授权状态需要恢复，请运行 auth login 重新授权"), { code: "auth_recovery_required" });
      if (latest.refresh_in_flight) {
        await writeState({
          ...latest,
          refresh_in_flight: undefined,
          auth_recovery_required: true,
          recovery_reason: "interrupted_refresh"
        });
        throw Object.assign(new Error("上次令牌刷新意外中断，为避免重放风险请运行 auth login 重新授权"), { code: "auth_recovery_required" });
      }
      await writeState({
        ...latest,
        refresh_in_flight: { started_at: new Date(now()).toISOString(), pid: process.pid }
      });
      const body = new URLSearchParams({
        client_id: clientId,
        consumer_client_id: consumerClientId,
        grant_type: "refresh_token",
        refresh_token: latest.refresh_token
      });
      let token;
      try {
        token = await fetchJson(
          endpoint(trustedBaseUrl(latest.auth_base_url, configuredAuthBaseUrl), "/api/external/v1/device/token"),
          {
            method: "POST",
            signal,
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body
          },
          fetchImpl
        );
      } catch (error) {
        const next = { ...latest, refresh_in_flight: undefined };
        if (isFatalAuthError(error)) {
          next.auth_recovery_required = true;
          next.recovery_reason = String(error.code || "unauthorized");
        }
        await writeState(next);
        throw error;
      }
      if (!token?.access_token) {
        await writeState({ ...latest, refresh_in_flight: undefined });
        throw Object.assign(new Error("授权刷新失败"), { code: "auth_required" });
      }
      const scopes = parseScopes(token.scope ?? latest.scopes);
      const updatedState = {
        ...latest,
        refresh_token: token.refresh_token || latest.refresh_token,
        scopes,
        grant_permissions: token.grant_permissions || latest.grant_permissions,
        grant_id: token.grant_id || latest.grant_id,
        refresh_in_flight: undefined,
        auth_recovery_required: undefined,
        recovery_reason: undefined,
        access_expires_at: token.expires_in
          ? new Date(now() + Number(token.expires_in) * 1000).toISOString()
          : latest.access_expires_at,
        updated_at: new Date(now()).toISOString()
      };
      await writeState(updatedState);
      cachedAccessToken = token.access_token;
      cachedAccessExpiresAt = token.expires_in ? now() + Number(token.expires_in) * 1000 : now() + 60_000;
      cachedStateKey = cacheKeyFor(updatedState);
      return token.access_token;
    }, { wait: true });
  }

  // 服务端对"授权里没有这个 scope"的响应是 403 + permission_error/insufficient_scope。它是**可修复**的:
  // 用户重新跑一次 auth login 拿到完整权限即可。把它原样抛成 http_403,用户只会看到
  // 一句看不出下一步的失败;这里只对真正的权限类 403 映射成 scope_required，避免风控/WAF 403 误导用户重登。
  function scopeHintFor(pathname) {
    return `权限不足:当前授权不包含该操作。请重新运行 ${cliCommand} auth login 申请完整权限后重试(${pathname})`;
  }

  async function apiRequest(pathname, { method = "GET", token, body, headers = {}, signal, timeoutMs, fetchImpl = globalThis.fetch } = {}) {
    const requestHeaders = { accept: "application/json", ...headers, authorization: `Bearer ${token}` };
    let payload = body;
    if (body && typeof body === "object" && !(typeof FormData !== "undefined" && body instanceof FormData)) {
      requestHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const state = await readState();
    try {
      return await fetchJson(endpoint(trustedBaseUrl(state?.base_url, configuredBaseUrl), pathname), {
        method,
        signal,
        timeoutMs,
        headers: requestHeaders,
        body: payload
      }, fetchImpl);
    } catch (error) {
      if (Number(error?.status) === 403 && isScopeError(error)) {
        throw Object.assign(new Error(scopeHintFor(pathname)), { code: "scope_required", status: 403 });
      }
      throw error;
    }
  }

  async function authorizedRequest(pathname, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const state = await readState();
    const stateKey = cacheKeyFor(state);
    const usedCache = Boolean(
      state &&
      !state.auth_recovery_required &&
      !state.refresh_in_flight &&
      cachedAccessToken &&
      stateKey &&
      cachedStateKey === stateKey &&
      cachedAccessExpiresAt > now() + 30_000
    );
    const token = usedCache
      ? cachedAccessToken
      : await tokenFromRefresh(state, fetchImpl, options.signal);
    try {
      return await apiRequest(pathname, { ...options, token, fetchImpl });
    } catch (error) {
      if (Number(error?.status) === 401 || isFatalAuthError(error)) {
        clearMemoryCache();
        if (usedCache) {
          const freshToken = await tokenFromRefresh(await readState(), fetchImpl, options.signal);
          return apiRequest(pathname, { ...options, token: freshToken, fetchImpl });
        }
      }
      throw error;
    }
  }

  async function downloadFile(url, output, { fetchImpl = globalThis.fetch } = {}) {
    let targetUrl;
    try {
      targetUrl = new URL(String(url));
      const configuredUrl = new URL(configuredBaseUrl);
      const allowedOrigins = new Set([configuredUrl.origin]);
      if (OFFICIAL_MEDIA_ORIGINS.has(configuredUrl.origin)) {
        for (const origin of OFFICIAL_MEDIA_ORIGINS) allowedOrigins.add(origin);
      }
      if (
        !allowedOrigins.has(targetUrl.origin) ||
        targetUrl.protocol !== configuredUrl.protocol ||
        targetUrl.username ||
        targetUrl.password ||
        !targetUrl.pathname.startsWith("/v1/media/")
      ) {
        throw new Error("untrusted download url");
      }
    } catch {
      throw Object.assign(new Error("下载地址不受信任"), { code: "invalid_request" });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300_000);
    let temporary;
    try {
      const response = await fetchImpl(targetUrl.href, { redirect: "error", signal: controller.signal });
      if (!response.ok || !response.body) throw Object.assign(new Error("结果下载失败"), { code: `http_${response.status}` });
      let target = path.resolve(output);
      await fs.mkdir(path.dirname(target), { recursive: true });
      try {
        await fs.access(target);
        const extension = path.extname(target);
        target = `${extension ? target.slice(0, -extension.length) : target}-${crypto.randomBytes(3).toString("hex")}${extension}`;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      temporary = `${target}.part-${crypto.randomBytes(6).toString("hex")}`;
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal: controller.signal });
      await fs.link(temporary, target);
      return target;
    } finally {
      clearTimeout(timer);
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  async function login(args = {}, fetchImpl = globalThis.fetch, { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    const requestedRaw = args.scope && args.scope !== true ? args.scope : normalizedDefaultScopes;
    const requested = parseScopes(requestedRaw);
    const authBaseUrl = configuredAuthBaseUrl;
    const existing = await readState();
    const granted = parseScopes(existing?.scopes);
    const sameAuthOrigin = !existing?.auth_base_url || originOnly(existing.auth_base_url) === authBaseUrl;
    const reusable =
      sameAuthOrigin &&
      Boolean(existing?.refresh_token) &&
      !existing?.auth_recovery_required &&
      !existing?.refresh_in_flight;

    if (reusable && requested.every((scope) => granted.includes(scope))) {
      try {
        await tokenFromRefresh(existing, fetchImpl);
        const refreshed = await readState();
        return {
          status: "authorized",
          reused: true,
          scopes: parseScopes(refreshed?.scopes ?? granted)
        };
      } catch (error) {
        // 授权已失效、权限不足或状态标记需要恢复时，直接继续走一次完整设备授权实现「一遍自愈」。
        if (!isFatalAuthError(error) && !isScopeError(error) && error.code !== "auth_recovery_required") {
          throw error;
        }
      }
    }

    return withLoginLock(async () => {
      const latest = await readState();
      const latestSameOrigin = !latest?.auth_base_url || originOnly(latest.auth_base_url) === authBaseUrl;
      const body = new URLSearchParams({
        client_id: clientId,
        consumer_client_id: consumerClientId,
        scope: requested.join(" ")
      });
      // 状态标记为需要恢复、刷新中断或不同源环境时，绝不递交旧 refresh_token（避免触发 replay 或跨环境泄漏）。
      if (latestSameOrigin && latest?.refresh_token && !latest.auth_recovery_required && !latest.refresh_in_flight) {
        body.set("refresh_token", latest.refresh_token);
      }
      const device = await fetchJson(endpoint(authBaseUrl, "/api/external/v1/device/authorize"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body
      }, fetchImpl);
      if (!device?.device_code || !device?.verification_uri || !device?.user_code) {
        throw Object.assign(new Error("设备授权响应缺少必要字段"), { code: "invalid_response" });
      }
      process.stdout.write(`${JSON.stringify({
        status: "awaiting_browser",
        verification_uri: device.verification_uri,
        user_code: device.user_code,
        expires_in: device.expires_in
      })}\n`);
      const expiresAt = Date.now() + Math.max(1, Number(device.expires_in) || 600) * 1000;
      let interval = Math.max(1, Number(device.interval) || 5);
      let transientErrors = 0;
      const maxTransientErrors = 5;

      while (Date.now() < expiresAt) {
        await sleep(interval * 1000);
        try {
          const token = await fetchJson(endpoint(authBaseUrl, "/api/external/v1/device/token"), {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              client_id: clientId,
              consumer_client_id: consumerClientId,
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              device_code: device.device_code
            })
          }, fetchImpl);
          transientErrors = 0;
          if (!token?.refresh_token) {
            throw Object.assign(new Error("授权响应缺少刷新令牌"), { code: "auth_required" });
          }
          const finalScopes = parseScopes(token.scope ?? requested);
          await withAuthLock(async () => {
            const current = await readState();
            const preserveCurrent = current && (!current.auth_base_url || originOnly(current.auth_base_url) === authBaseUrl);
            const mergedPermissions = {
              ...(preserveCurrent && current?.grant_permissions && typeof current.grant_permissions === "object" ? current.grant_permissions : {}),
              ...(token.grant_permissions && typeof token.grant_permissions === "object"
                ? token.grant_permissions
                : { [consumerClientId]: { scopes: finalScopes } })
            };
            const nextLoginState = {
              auth_base_url: authBaseUrl,
              base_url: configuredBaseUrl,
              client_id: clientId,
              consumer_client_id: consumerClientId,
              refresh_token: token.refresh_token,
              scopes: finalScopes,
              grant_permissions: mergedPermissions,
              ...(token.grant_id || (preserveCurrent && current?.grant_id) ? { grant_id: token.grant_id || current.grant_id } : {}),
              access_expires_at: token.expires_in
                ? new Date(now() + Number(token.expires_in) * 1000).toISOString()
                : null,
              created_at: (preserveCurrent && current?.created_at) || new Date(now()).toISOString(),
              updated_at: new Date(now()).toISOString()
            };
            await writeState(nextLoginState);
            if (token.access_token) {
              cachedAccessToken = token.access_token;
              cachedAccessExpiresAt = token.expires_in ? now() + Number(token.expires_in) * 1000 : now() + 60_000;
              cachedStateKey = cacheKeyFor(nextLoginState);
            } else {
              clearMemoryCache();
            }
          }, { wait: true });
          return { status: "authorized", scopes: finalScopes };
        } catch (error) {
          if (error.code === "authorization_pending") { transientErrors = 0; continue; }
          if (error.code === "slow_down") { transientErrors = 0; interval += 5; continue; }
          const isTransient =
            Number(error?.status) >= 500 ||
            TRANSIENT_POLL_CODES.has(String(error?.code || ""));
          if (isTransient) {
            transientErrors += 1;
            if (transientErrors <= maxTransientErrors) continue;
          }
          throw error;
        }
      }
      throw Object.assign(new Error("设备授权已过期"), { code: "timeout" });
    }, { wait: false, staleMs: 660_000 });
  }

  async function getAuthStatus() {
    const state = await readState();
    if (!state || !state.refresh_token) {
      return {
        status: "signed_out",
        base_url: configuredBaseUrl,
        auth_base_url: configuredAuthBaseUrl
      };
    }
    const scopes = parseScopes(state.scopes);
    const missingScopes = normalizedDefaultScopes.filter((s) => !scopes.includes(s));
    const stateAuthOrigin = state.auth_base_url ? originOnly(state.auth_base_url) : configuredAuthBaseUrl;
    if (!stateAuthOrigin || stateAuthOrigin !== configuredAuthBaseUrl) {
      return {
        status: "env_mismatch",
        scopes,
        missing_scopes: missingScopes,
        base_url: state.base_url || configuredBaseUrl,
        auth_base_url: state.auth_base_url || null,
        expected_auth_base_url: configuredAuthBaseUrl
      };
    }
    if (state.auth_recovery_required || state.refresh_in_flight) {
      return {
        status: "auth_recovery_required",
        reason: state.recovery_reason || (state.refresh_in_flight ? "interrupted_refresh" : "recovery_required"),
        scopes,
        missing_scopes: missingScopes,
        base_url: state.base_url || configuredBaseUrl,
        auth_base_url: stateAuthOrigin
      };
    }
    return {
      status: "configured",
      scopes,
      missing_scopes: missingScopes,
      base_url: state.base_url || configuredBaseUrl,
      auth_base_url: stateAuthOrigin,
      ...(state.grant_id ? { grant_id: state.grant_id } : {}),
      ...(state.access_expires_at ? { access_expires_at: state.access_expires_at } : {})
    };
  }

  function buildUpdateNotice(latestVersion) {
    const cleanLatest = String(latestVersion || "").trim().replace(/^v/i, "");
    if (!isNewerVersion(cleanLatest, skillVersion)) return null;
    return {
      current_version: skillVersion,
      latest_version: cleanLatest,
      release_url: skillRepository
        ? `https://github.com/${skillRepository}/releases/tag/v${cleanLatest}`
        : `${configuredAuthBaseUrl}/plugin/${encodeURIComponent(skillId)}`,
      upgrade_command: `${cliCommand} upgrade`,
      upgrade_hint: `可在星算助手「工具管理 / 已安装技能」点一次重新注入或更新，或征得用户同意后运行 ${cliCommand} upgrade 一键升级本地技能文件。`
    };
  }

  async function readUpdateCache() {
    try {
      const parsed = JSON.parse(await fs.readFile(updateCachePath(), "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  async function writeUpdateCache(cache) {
    const target = updateCachePath();
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    let renamed = false;
    try {
      await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
      await fs.chmod(temporary, 0o600);
      await fs.rename(temporary, target);
      renamed = true;
      await fs.chmod(target, 0o600);
    } catch {
      // 缓存写盘失败绝不影响主流程
    } finally {
      if (!renamed) await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  async function checkForUpdate({ fetchImpl = globalThis.fetch, force = false } = {}) {
    if (!skillId || !skillVersion || /^(1|true|yes|on)$/i.test(String(process.env.XSAI_DISABLE_UPDATE_CHECK || "").trim())) {
      return null;
    }
    const existingCache = await readUpdateCache();
    const cachedEntry = existingCache?.[skillId];
    if (!force && cachedEntry && typeof cachedEntry === "object") {
      const checkedAt = Number(cachedEntry.checked_at);
      const currentTime = now();
      if (Number.isFinite(checkedAt) && currentTime >= checkedAt && currentTime - checkedAt < updateCheckTtlMs) {
        return buildUpdateNotice(cachedEntry.latest_version);
      }
    }
    const controller = new AbortController();
    const waitMs = Math.max(100, Number(updateCheckTimeoutMs) || 1500);
    let timer;
    try {
      const response = await Promise.race([
        fetchImpl(endpoint(configuredAuthBaseUrl, "/api/desktop/v1/plugins/check-updates"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json"
          },
          redirect: "error",
          signal: controller.signal,
          body: JSON.stringify({
            installed: [{ plugin_id: skillId, version: skillVersion }]
          })
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("update_check_timeout"));
          }, waitMs);
          timer.unref?.();
        })
      ]);
      if (!response?.ok) return null;
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.updates)) return null;
      const match = data.updates.find((item) => String(item?.plugin_id || "") === skillId);
      const latestVersion = String(match?.latest_version || skillVersion).trim();
      await writeUpdateCache({
        ...existingCache,
        [skillId]: { checked_at: now(), latest_version: latestVersion }
      });
      return buildUpdateNotice(latestVersion);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function checkUpdateStatus({ fetchImpl = globalThis.fetch } = {}) {
    if (!skillId || !skillVersion) {
      throw Object.assign(new Error("当前技能未配置版本信息"), { code: "invalid_request" });
    }
    const existingCache = await readUpdateCache();
    const controller = new AbortController();
    let timer;
    try {
      const response = await Promise.race([
        fetchImpl(endpoint(configuredAuthBaseUrl, "/api/desktop/v1/plugins/check-updates"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json"
          },
          redirect: "error",
          signal: controller.signal,
          body: JSON.stringify({
            installed: [{ plugin_id: skillId, version: skillVersion }]
          })
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("update_check_timeout"));
          }, 5_000);
          timer.unref?.();
        })
      ]);
      if (!response?.ok) {
        return {
          status: "check_failed",
          skill_id: skillId,
          current_version: skillVersion,
          message: "暂无法检查最新版本，请稍后重试"
        };
      }
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.updates)) {
        return {
          status: "check_failed",
          skill_id: skillId,
          current_version: skillVersion,
          message: "暂无法检查最新版本，请稍后重试"
        };
      }
      const match = data.updates.find((item) => String(item?.plugin_id || "") === skillId);
      const latestVersion = String(match?.latest_version || skillVersion).trim().replace(/^v/i, "") || skillVersion;
      await writeUpdateCache({
        ...existingCache,
        [skillId]: { checked_at: now(), latest_version: latestVersion }
      });
      if (isNewerVersion(latestVersion, skillVersion)) {
        return {
          status: "update_available",
          skill_id: skillId,
          current_version: skillVersion,
          latest_version: latestVersion,
          release_url: skillRepository
            ? `https://github.com/${skillRepository}/releases/tag/v${latestVersion}`
            : `${configuredAuthBaseUrl}/plugin/${encodeURIComponent(skillId)}`,
          upgrade_command: `${cliCommand} upgrade`,
          upgrade_hint: `可在星算助手「工具管理 / 已安装技能」点一次重新注入或更新，或征得用户同意后运行 ${cliCommand} upgrade 一键升级本地技能文件。`
        };
      }
      return {
        status: "up_to_date",
        skill_id: skillId,
        current_version: skillVersion,
        latest_version: latestVersion
      };
    } catch {
      return {
        status: "check_failed",
        skill_id: skillId,
        current_version: skillVersion,
        message: "暂无法检查最新版本，请稍后重试"
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function assertSafeUpgradeRelativePath(rootDir, rawRel) {
    const rel = String(rawRel || "").trim();
    if (!rel || rel.startsWith("/") || rel.startsWith(".") || rel.includes("\\") || rel.includes("..")) {
      throw Object.assign(new Error(`升级清单包含非法文件路径：${JSON.stringify(rawRel)}`), { code: "invalid_response" });
    }
    if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(rel)) {
      throw Object.assign(new Error(`升级清单包含不支持的文件路径：${JSON.stringify(rawRel)}`), { code: "invalid_response" });
    }
    const segments = rel.split("/");
    if (segments.some((seg) => !seg || seg.startsWith(".") || seg === ".git" || seg === "node_modules")) {
      throw Object.assign(new Error(`升级清单包含禁止覆盖的路径：${JSON.stringify(rawRel)}`), { code: "invalid_response" });
    }
    if (rel === RUNTIME_CONFIG_FILE || rel === "auth.json") {
      throw Object.assign(new Error(`升级清单禁止覆盖本地配置文件：${rel}`), { code: "invalid_response" });
    }
    const target = path.resolve(rootDir, rel);
    if (!target.startsWith(`${rootDir}${path.sep}`)) {
      throw Object.assign(new Error(`升级文件路径越界：${rel}`), { code: "invalid_response" });
    }
    return { rel, target };
  }

  async function upgradeSkill({ force = false, fetchImpl = globalThis.fetch } = {}) {
    if (!configDir || !skillId || !skillVersion || !skillRepository) {
      throw Object.assign(new Error("当前技能缺少自动升级所需的元数据配置"), { code: "invalid_request" });
    }
    const rootDir = path.resolve(configDir);
    const payload = await fetchJson(
      endpoint(configuredAuthBaseUrl, `/api/desktop/v1/plugins/${encodeURIComponent(skillId)}`),
      { method: "GET", timeoutMs: 15_000 },
      fetchImpl
    );
    const item = payload?.item && typeof payload.item === "object" ? payload.item : payload;
    const latestVersion = String(item?.version || "").trim().replace(/^v/i, "");
    if (!parseSemver(latestVersion)) {
      throw Object.assign(new Error("官方插件版本号无效，已中止升级"), { code: "invalid_response" });
    }
    const installPayload = item?.install_payload && typeof item.install_payload === "object" ? item.install_payload : {};
    const repo = String(installPayload.repo || "").trim();
    if (repo !== skillRepository) {
      throw Object.assign(new Error("官方插件仓库与当前技能不匹配，已中止升级"), { code: "invalid_response" });
    }
    const ref = String(installPayload.ref || "").trim();
    if (!/^v\d+\.\d+\.\d+$/.test(ref)) {
      throw Object.assign(new Error("官方插件发布标签格式无效，已中止升级"), { code: "invalid_response" });
    }
    const rawFiles = Array.isArray(installPayload.files)
      ? installPayload.files.map((f) => String(f || "").trim()).filter(Boolean)
      : [];
    if (!rawFiles.length || !rawFiles.includes("SKILL.md")) {
      throw Object.assign(new Error("官方插件安装清单不完整，已中止升级"), { code: "invalid_response" });
    }
    const validatedFiles = [];
    const seenRel = new Set();
    for (const rawRel of rawFiles) {
      const checked = assertSafeUpgradeRelativePath(rootDir, rawRel);
      if (seenRel.has(checked.rel)) continue;
      seenRel.add(checked.rel);
      validatedFiles.push(checked);
    }

    const existingCache = await readUpdateCache();
    if (!force && !isNewerVersion(latestVersion, skillVersion)) {
      await writeUpdateCache({
        ...existingCache,
        [skillId]: { checked_at: now(), latest_version: latestVersion }
      });
      return {
        status: "up_to_date",
        skill_id: skillId,
        current_version: skillVersion,
        latest_version: latestVersion
      };
    }

    const subPath = String(installPayload.path || "").trim().replace(/^\.\/?/, "").replace(/\/+$/, "");
    if (subPath && (subPath.startsWith("/") || subPath.includes("..") || subPath.includes("\\"))) {
      throw Object.assign(new Error("官方插件目录路径无效，已中止升级"), { code: "invalid_response" });
    }
    const preferMirror = configuredAuthBaseUrl === "https://xsai5.xyz";
    const staged = [];
    const sourcesUsed = new Set();

    for (const fileInfo of validatedFiles) {
      const repoPath = subPath ? `${subPath}/${fileInfo.rel}` : fileInfo.rel;
      const mirrorUrl = `https://dl.xsai5.xyz/ghraw/${repo}/${ref}/${repoPath}`;
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${ref}/${repoPath}`;
      const candidates = preferMirror
        ? [{ source: "mirror", url: mirrorUrl }, { source: "github", url: rawUrl }]
        : [{ source: "github", url: rawUrl }, { source: "mirror", url: mirrorUrl }];
      let downloaded = null;
      for (const candidate of candidates) {
        try {
          const response = await fetchImpl(candidate.url, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(30_000)
          });
          if (!response?.ok) continue;
          const bytes = Buffer.from(await response.arrayBuffer());
          if (!bytes.length || bytes.length > 5 * 1024 * 1024) continue;
          downloaded = { bytes, source: candidate.source };
          break;
        } catch {
          // try fallback source
        }
      }
      if (!downloaded) {
        throw Object.assign(
          new Error(`下载升级文件失败（${fileInfo.rel}），已保留本地原有文件未做修改`),
          { code: "network_error" }
        );
      }
      sourcesUsed.add(downloaded.source);
      staged.push({ ...fileInfo, bytes: downloaded.bytes });
    }

    const tmpPaths = [];
    try {
      for (const entry of staged) {
        await fs.mkdir(path.dirname(entry.target), { recursive: true });
        const tmp = `${entry.target}.upgrade-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
        tmpPaths.push(tmp);
        await fs.writeFile(tmp, entry.bytes);
        await fs.chmod(tmp, entry.rel.startsWith("scripts/") ? 0o755 : 0o644);
        await fs.rename(tmp, entry.target);
      }
    } catch (error) {
      await Promise.all(tmpPaths.map((p) => fs.rm(p, { force: true }).catch(() => {})));
      throw Object.assign(new Error("写入升级文件失败，请检查目录权限或重新在星算助手注入"), { code: error?.code || "upgrade_write_failed" });
    }

    await writeUpdateCache({
      ...existingCache,
      [skillId]: { checked_at: now(), latest_version: latestVersion }
    });

    const usedSource = sourcesUsed.size === 1 ? [...sourcesUsed][0] : "mixed";
    return {
      status: "upgraded",
      skill_id: skillId,
      from_version: skillVersion,
      to_version: latestVersion,
      ref,
      files_updated: staged.length,
      files: staged.map((entry) => entry.rel),
      source: usedSource,
      release_url: `https://github.com/${repo}/releases/tag/${ref}`
    };
  }

  async function attachUpdateNotice(result, { fetchImpl = globalThis.fetch, force = false } = {}) {
    if (!force && fetchImpl !== globalThis.fetch) return result;
    const notice = await checkForUpdate({ fetchImpl, force });
    if (!notice) return result;
    if (result && typeof result === "object" && typeof result._rawText === "string") {
      const line = `\n> 💡 提示：${skillId} 有新版本 v${notice.latest_version}（当前 v${notice.current_version}），${notice.upgrade_hint} 更新说明：${notice.release_url}\n`;
      const base = result._rawText.endsWith("\n") ? result._rawText : `${result._rawText}\n`;
      return { ...result, _rawText: `${base}${line}` };
    }
    if (result && typeof result === "object" && !Array.isArray(result)) {
      return { ...result, update_notice: notice };
    }
    return result;
  }

  async function handleAuthCommand(args = {}, fetchImpl = globalThis.fetch) {
    const sub = String(args.subcommand || "").trim().toLowerCase();
    if (sub === "login") return login(args, fetchImpl);
    if (sub === "status") return attachUpdateNotice(await getAuthStatus(), { fetchImpl });
    if (sub === "logout") {
      await removeState();
      return { status: "signed_out" };
    }
    throw Object.assign(new Error("未知 auth 子命令，仅支持 login / status / logout"), { code: "invalid_request" });
  }

  function normalizeAuthError(error) {
    const code = String(error?.code || "");
    if (code === "auth_required") {
      return {
        code: "auth_required",
        message: `未登录星算账户。请运行 ${cliCommand} auth login 完成设备授权后重试`
      };
    }
    if (isFatalAuthError(error)) {
      return {
        code: "auth_recovery_required",
        message: `星算授权已失效，请运行 ${cliCommand} auth login 重新授权`
      };
    }
    if (code === "scope_required" || code === "invalid_scope" || code === "auth_busy" || code === "authorization_pending") {
      return {
        code,
        message: String(error?.message || "授权请求失败")
      };
    }
    return null;
  }

  return {
    stateDir,
    statePath,
    lockPath,
    loginLockPath,
    updateCachePath,
    // 生效的地址（可能是安装器注入的）。脚本要拼请求 URL 时必须用这两个，
    // 否则会和授权状态目录用的地址不是同一对。
    readState,
    writeState,
    removeState,
    endpoint,
    fetchJson,
    tokenFromRefresh,
    apiRequest,
    authorizedRequest,
    downloadFile,
    login,
    getAuthStatus,
    handleAuthCommand,
    checkForUpdate,
    checkUpdateStatus,
    upgradeSkill,
    attachUpdateNotice,
    isNewerVersion,
    normalizeAuthError,
    isFatalAuthError,
    isScopeError,
    parseScopes,
    sanitizeErrorMessage,
    baseUrl: () => configuredBaseUrl,
    authBaseUrl: () => configuredAuthBaseUrl
  };
}
