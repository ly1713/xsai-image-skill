import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createExternalSkillRuntime,
  isFatalAuthError,
  isNewerVersion,
  isScopeError,
  parseScopes
} from "../runtime/runtime.mjs";
import { SKILL_VERSION, main as imageMain, normalizeImageError } from "../scripts/image.mjs";

function makeTempDir(prefix = "xsai-image-auth-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRuntime(stateDir, overrides = {}) {
  return createExternalSkillRuntime({
    clientId: "xsai-external-skills",
    consumerClientId: "xsai-image-skill",
    cliCommand: "node scripts/image.mjs",
    defaultBaseUrl: "https://api.xsai5.xyz",
    defaultAuthBaseUrl: "https://xsai5.xyz",
    stateEnv: overrides.stateEnv || "XSAI_AUTH_RUNTIME_TEST_DIR",
    stateName: "xsai",
    defaultScopes: ["media.list_models", "media.read_capabilities", "media.generate"],
    ...overrides
  });
}

async function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

async function captureStdout(fn) {
  const orig = process.stdout.write.bind(process.stdout);
  let captured = "";
  process.stdout.write = (chunk, ...rest) => {
    captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    const res = await fn();
    return { res, stdout: captured };
  } finally {
    process.stdout.write = orig;
  }
}

test("parseScopes 支持数组、空格与逗号并去重", () => {
  assert.deepEqual(
    parseScopes("media.list_models, media.generate  media.list_models"),
    ["media.list_models", "media.generate"]
  );
  assert.deepEqual(parseScopes(["a,b", "b c"]), ["a", "b", "c"]);
});

test("login 复用旧令牌遇 invalid_grant / 401 时一遍自愈直接弹出新设备授权", async () => {
  const dir = makeTempDir();
  const rt = makeRuntime(dir);
  await withEnv("XSAI_AUTH_RUNTIME_TEST_DIR", dir, async () => {
    await rt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_dead",
      scopes: ["media.list_models", "media.read_capabilities", "media.generate"]
    });

    const calls = [];
    const mockFetch = async (url, init = {}) => {
      const href = String(url);
      calls.push({ href, body: String(init.body || "") });
      if (href.endsWith("/api/external/v1/device/token") && String(init.body).includes("grant_type=refresh_token")) {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), { status: 400 });
      }
      if (href.endsWith("/api/external/v1/device/authorize")) {
        return new Response(
          JSON.stringify({
            device_code: "dev_ok_1",
            verification_uri: "https://xsai5.xyz/device",
            user_code: "ABCD-1234",
            expires_in: 300,
            interval: 1
          }),
          { status: 200 }
        );
      }
      if (href.endsWith("/api/external/v1/device/token") && String(init.body).includes("device_code=dev_ok_1")) {
        return new Response(
          JSON.stringify({
            access_token: "at_fresh",
            refresh_token: "rt_fresh",
            scope: "media.list_models media.read_capabilities media.generate",
            expires_in: 3600
          }),
          { status: 200 }
        );
      }
      throw new Error(`unexpected url: ${href}`);
    };

    const { res, stdout } = await captureStdout(() => rt.login({}, mockFetch, { sleep: async () => {} }));
    assert.equal(res.status, "authorized");
    assert.match(stdout, /ABCD-1234/);
    const authReq = calls.find((c) => c.href.endsWith("/device/authorize"));
    assert.ok(authReq, "必须自动切入新设备授权而不逼用户跑第二遍");
    assert.doesNotMatch(authReq.body, /rt_dead/, "已标记恢复后不能把死令牌再送去 authorize");
    const saved = await rt.readState();
    assert.equal(saved.refresh_token, "rt_fresh");
    assert.equal(saved.auth_recovery_required, undefined);
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("401 authentication_error (code=null) 与非权限 403 精确区分", async () => {
  const dir = makeTempDir();
  const rt = makeRuntime(dir);
  await withEnv("XSAI_AUTH_RUNTIME_TEST_DIR", dir, async () => {
    await rt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_ok",
      scopes: ["media.generate"]
    });

    const fetch401 = async (url) => {
      const href = String(url);
      if (href.endsWith("/device/token")) {
        return new Response(JSON.stringify({ access_token: "at_1", refresh_token: "rt_2", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: null, message: "缺少 API 密钥", type: "authentication_error" } }), { status: 401 });
    };

    await assert.rejects(
      () => rt.apiRequest("/v1/images/capabilities", { token: "bad", fetchImpl: fetch401 }),
      (err) => {
        assert.equal(isFatalAuthError(err), true);
        const norm = normalizeImageError(err);
        assert.equal(norm.code, "auth_recovery_required");
        assert.match(norm.message, /node scripts\/image\.mjs auth login/);
        return true;
      }
    );

    const fetchRisk403 = async () =>
      new Response(JSON.stringify({ error: { code: "account_suspended", message: "账户风控拦截" } }), { status: 403 });
    await assert.rejects(
      () => rt.apiRequest("/v1/images/generations", { token: "ok", fetchImpl: fetchRisk403 }),
      (err) => {
        assert.equal(isScopeError(err), false);
        assert.equal(err.code, "account_suspended");
        return true;
      }
    );

    const fetchScope403 = async () =>
      new Response(JSON.stringify({ error: { code: "permission_error", message: "missing scope" } }), { status: 403 });
    await assert.rejects(
      () => rt.apiRequest("/v1/images/generations", { token: "ok", fetchImpl: fetchScope403 }),
      (err) => err.code === "scope_required"
    );
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("跨环境不同源时绝不把旧环境 refresh_token 发给新服务", async () => {
  const dir = makeTempDir();
  const prodRt = makeRuntime(dir, { defaultAuthBaseUrl: "https://xsai5.xyz", defaultBaseUrl: "https://api.xsai5.xyz" });
  const devRt = makeRuntime(dir, { defaultAuthBaseUrl: "http://192.168.2.7:3080", defaultBaseUrl: "http://192.168.2.7:3080" });
  await withEnv("XSAI_AUTH_RUNTIME_TEST_DIR", dir, async () => {
    await prodRt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_prod_secret",
      scopes: ["media.list_models", "media.read_capabilities", "media.generate"]
    });

    const status = await devRt.getAuthStatus();
    assert.equal(status.status, "env_mismatch");

    const sentBodies = [];
    const mockDevFetch = async (url, init = {}) => {
      const href = String(url);
      sentBodies.push({ href, body: String(init.body || "") });
      if (href === "http://192.168.2.7:3080/api/external/v1/device/authorize") {
        return new Response(JSON.stringify({ device_code: "dev_local", verification_uri: "http://192.168.2.7:3080/d", user_code: "LOC-1", interval: 1 }), { status: 200 });
      }
      if (href === "http://192.168.2.7:3080/api/external/v1/device/token") {
        return new Response(JSON.stringify({ access_token: "at_dev", refresh_token: "rt_dev", scope: "media.list_models media.read_capabilities media.generate", expires_in: 3600 }), { status: 200 });
      }
      throw new Error(`unexpected url: ${href}`);
    };

    const { res } = await captureStdout(() => devRt.login({}, mockDevFetch, { sleep: async () => {} }));
    assert.equal(res.status, "authorized");
    for (const item of sentBodies) {
      assert.doesNotMatch(item.body, /rt_prod_secret/, "禁止把生产站 refresh_token 泄漏给测试服");
    }
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("长短锁分离与空锁/僵尸锁自愈", async () => {
  const dir = makeTempDir();
  const rt = makeRuntime(dir);
  await withEnv("XSAI_AUTH_RUNTIME_TEST_DIR", dir, async () => {
    await rt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_1",
      scopes: ["media.list_models"]
    });

    // 1. 0 字节空锁且已超过 1 秒时应自动清理
    const lockFile = rt.lockPath();
    fs.writeFileSync(lockFile, "");
    const past = new Date(Date.now() - 5_000);
    fs.utimesSync(lockFile, past, past);

    const token1 = await rt.tokenFromRefresh(await rt.readState(), async () =>
      new Response(JSON.stringify({ access_token: "at_1", refresh_token: "rt_2", expires_in: 3600 }), { status: 200 })
    );
    assert.equal(token1, "at_1");

    // 2. 即使锁中记录当前存活 PID，只要超过 TTL 依然会清理自愈
    fs.writeFileSync(lockFile, `${process.pid} ${Date.now() - 60_000}\n`);
    const stalePast = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, stalePast, stalePast);
    const token2 = await rt.tokenFromRefresh(await rt.readState(), async () =>
      new Response(JSON.stringify({ access_token: "at_2", refresh_token: "rt_3", expires_in: 3600 }), { status: 200 })
    );
    assert.equal(token2, "at_2");

    // 3. 登录流程等浏览器期间（占用 .login.lock）不阻塞并行 tokenFromRefresh（.auth.lock）
    let releaseLogin;
    const loginPending = new Promise((resolve) => { releaseLogin = resolve; });
    const mockSlowLoginFetch = async (url) => {
      const href = String(url);
      if (href.endsWith("/device/authorize")) {
        return new Response(JSON.stringify({ device_code: "d1", verification_uri: "https://xsai5.xyz/d", user_code: "U1", interval: 1 }), { status: 200 });
      }
      await loginPending;
      return new Response(JSON.stringify({ access_token: "at_login", refresh_token: "rt_login", expires_in: 3600 }), { status: 200 });
    };

    const loginTask = captureStdout(() => rt.login({ scope: "media.list_models,media.generate" }, mockSlowLoginFetch, { sleep: async () => {} }));
    await new Promise((r) => setTimeout(r, 30));
    const concurrentToken = await rt.tokenFromRefresh(await rt.readState(), async () =>
      new Response(JSON.stringify({ access_token: "at_concurrent", refresh_token: "rt_4", expires_in: 3600 }), { status: 200 })
    );
    assert.equal(concurrentToken, "at_concurrent");
    releaseLogin();
    await loginTask;
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("崩溃残留 refresh_in_flight 安全截断，瞬时断网不毒化状态，login 保留 grant_id 与他技能权限", async () => {
  const dir = makeTempDir();
  const rt = makeRuntime(dir);
  await withEnv("XSAI_AUTH_RUNTIME_TEST_DIR", dir, async () => {
    // 1. 残留 refresh_in_flight 必须拦截并返回 auth_recovery_required
    await rt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_maybe_replayed",
      refresh_in_flight: { started_at: new Date().toISOString(), pid: 99999 },
      scopes: ["media.list_models"]
    });
    const statusInterrupted = await rt.getAuthStatus();
    assert.equal(statusInterrupted.status, "auth_recovery_required");
    assert.equal(statusInterrupted.reason, "interrupted_refresh");

    await assert.rejects(
      async () => rt.tokenFromRefresh(await rt.readState(), async () => { throw new Error("should not call network"); }),
      (err) => err.code === "auth_recovery_required"
    );

    // 2. 普通网络超时不毒化状态，access_expires_at 取 latest 值
    await rt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_good",
      access_expires_at: "2026-12-31T00:00:00.000Z",
      scopes: "media.list_models,media.generate"
    });
    await assert.rejects(
      async () => rt.tokenFromRefresh(await rt.readState(), async () => { const e = new Error("abort"); e.name = "TimeoutError"; throw e; }),
      (err) => err.code === "timeout"
    );
    const afterTimeout = await rt.getAuthStatus();
    assert.equal(afterTimeout.status, "configured");
    assert.deepEqual(afterTimeout.missing_scopes, ["media.read_capabilities"]);

    // 3. login 轮询遇瞬时 502 后自动重试并合并保存 grant_id 与其他技能权限
    await rt.writeState({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      grant_id: "grant_shared_1",
      grant_permissions: { "xsai-video-skill": { scopes: ["media.generate"] } },
      created_at: "2026-01-01T00:00:00.000Z",
      refresh_token: "rt_good",
      auth_recovery_required: true,
      scopes: ["media.list_models"]
    });
    let tokenPollCount = 0;
    const pollFetch = async (url) => {
      const href = String(url);
      if (href.endsWith("/device/authorize")) {
        return new Response(JSON.stringify({ device_code: "d_poll", verification_uri: "https://xsai5.xyz/d", user_code: "P-1", interval: 1 }), { status: 200 });
      }
      tokenPollCount += 1;
      if (tokenPollCount === 1) return new Response(JSON.stringify({ error: "bad_gateway" }), { status: 502 });
      return new Response(JSON.stringify({
        access_token: "at_merged",
        refresh_token: "rt_merged",
        scope: "media.list_models media.read_capabilities media.generate",
        expires_in: 3600
      }), { status: 200 });
    };
    const { res } = await captureStdout(() => rt.login({}, pollFetch, { sleep: async () => {} }));
    assert.equal(res.status, "authorized");
    const finalState = await rt.readState();
    assert.equal(finalState.grant_id, "grant_shared_1");
    assert.equal(finalState.created_at, "2026-01-01T00:00:00.000Z");
    assert.deepEqual(finalState.grant_permissions["xsai-video-skill"], { scopes: ["media.generate"] });
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("downloadFile 双向镜像放行、开发服 HTTP 同源放行、以及 image download 不双刷令牌", async () => {
  const dir = makeTempDir();
  const hkRt = makeRuntime(dir, { defaultBaseUrl: "https://api-hk.xsai5.xyz" });
  const devRt = makeRuntime(dir, { defaultBaseUrl: "http://192.168.2.7:3080", defaultAuthBaseUrl: "http://192.168.2.7:3080" });
  await withEnv("XSAI_AUTH_RUNTIME_TEST_DIR", dir, async () => {
    const out1 = await hkRt.downloadFile("https://la.api.xsai5.xyz/v1/media/pic.png", path.join(dir, "pic.png"), {
      fetchImpl: async () => new Response("imgdata", { status: 200 })
    });
    assert.ok(fs.existsSync(out1));

    const out2 = await devRt.downloadFile("http://192.168.2.7:3080/v1/media/dev.png", path.join(dir, "dev.png"), {
      fetchImpl: async () => new Response("devdata", { status: 200 })
    });
    assert.ok(fs.existsSync(out2));

    await assert.rejects(
      () => hkRt.downloadFile("http://api-hk.xsai5.xyz/v1/media/downgrade.png", path.join(dir, "bad.png")),
      (err) => err.code === "invalid_request"
    );
    await assert.rejects(
      () => hkRt.downloadFile("https://evil.example/v1/media/x.png", path.join(dir, "bad2.png")),
      (err) => err.code === "invalid_request"
    );
  });

  // 验证 image.mjs download 只刷新一次 refresh_token 且无子命令 auth 直接报 invalid_request
  const cliDir = makeTempDir("xsai-img-cli-dl-");
  await withEnv("XSAI_IMAGE_STATE_DIR", cliDir, async () => {
    await assert.rejects(() => imageMain(["auth"]), (err) => err.code === "invalid_request");

    fs.writeFileSync(path.join(cliDir, "auth.json"), JSON.stringify({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_dl_1",
      auth_recovery_required: true,
      scopes: ["media.list_models"]
    }));
    const badStatus = await withEnv("XSAI_DISABLE_UPDATE_CHECK", "1", () => imageMain(["auth", "status"]));
    assert.equal(badStatus.status, "auth_recovery_required");

    fs.writeFileSync(path.join(cliDir, "auth.json"), JSON.stringify({
      auth_base_url: "https://xsai5.xyz",
      base_url: "https://api.xsai5.xyz",
      refresh_token: "rt_dl_1",
      scopes: ["media.jobs.read", "media.files.download"]
    }));
    let refreshCount = 0;
    const dlFetch = async (url) => {
      const href = String(url);
      if (href.endsWith("/api/external/v1/device/token")) {
        refreshCount += 1;
        return new Response(JSON.stringify({ access_token: "at_dl", refresh_token: "rt_dl_2", expires_in: 3600 }), { status: 200 });
      }
      if (href.endsWith("/v1/images/jobs/job_1")) {
        return new Response(JSON.stringify({ data: [{ url: "https://api.xsai5.xyz/v1/media/res.png" }] }), { status: 200 });
      }
      if (href === "https://api.xsai5.xyz/v1/media/res.png") {
        return new Response("pngbytes", { status: 200 });
      }
      throw new Error(`unexpected url: ${href}`);
    };
    const dlRes = await imageMain(["download", "job_1", "--output", path.join(cliDir, "out.png")], dlFetch);
    assert.equal(dlRes.job_id, "job_1");
    assert.equal(refreshCount, 1, "download 命令只能刷新一次令牌");
  });

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cliDir, { recursive: true, force: true });
});

test("命令行 24 小时无感版本提醒：新版提示、表格文本追加、缓存复用、超时静默与开关关闭", async () => {
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const catalog = JSON.parse(fs.readFileSync(path.join(rootDir, "plugin-catalog.json"), "utf8"));
  assert.equal(SKILL_VERSION, pkg.version);
  assert.equal(catalog.version, pkg.version);
  assert.equal(catalog.runtime_version, "0.8.0");
  assert.equal(isNewerVersion("1.7.0", "1.6.0"), true);
  assert.equal(isNewerVersion("v1.6.1", "1.6.0"), true);
  assert.equal(isNewerVersion("1.6.0", "1.6.0"), false);
  assert.equal(isNewerVersion("1.0.0", "1.6.0"), false);

  const dir = makeTempDir("xsai-img-update-");
  let clock = 1_700_000_000_000;
  let calls = 0;
  const rt = createExternalSkillRuntime({
    clientId: "xsai-external-skills",
    consumerClientId: "xsai-image-skill",
    skillId: "xsai-image-skill",
    skillVersion: "1.5.1",
    skillRepository: "ly1713/xsai-image-skill",
    updateCheckTtlMs: 24 * 60 * 60 * 1000,
    updateCheckTimeoutMs: 120,
    defaultBaseUrl: "https://api.xsai5.xyz",
    defaultAuthBaseUrl: "https://xsai5.xyz",
    stateEnv: "XSAI_IMAGE_UPDATE_TEST_DIR",
    stateName: "xsai",
    now: () => clock
  });

  await withEnv("XSAI_IMAGE_UPDATE_TEST_DIR", dir, async () => {
    await withEnv("XSAI_DISABLE_UPDATE_CHECK", undefined, async () => {
      // 1. 远端有新版时附加 update_notice（JSON 与表格文本两种输出）
      const newFetch = async (url, init) => {
        calls += 1;
        assert.equal(String(url), "https://xsai5.xyz/api/desktop/v1/plugins/check-updates");
        assert.equal(init.method, "POST");
        return new Response(JSON.stringify({
          updates: [{ plugin_id: "xsai-image-skill", current_version: "1.5.1", latest_version: "1.6.0" }]
        }), { status: 200 });
      };
      const attachedJson = await rt.attachUpdateNotice({ models: [] }, { fetchImpl: newFetch, force: true });
      assert.equal(attachedJson.update_notice.current_version, "1.5.1");
      assert.equal(attachedJson.update_notice.latest_version, "1.6.0");
      assert.equal(attachedJson.update_notice.release_url, "https://github.com/ly1713/xsai-image-skill/releases/tag/v1.6.0");
      assert.equal(calls, 1);

      // 2. 非 force 调用 checkForUpdate 使用 24 小时缓存（0 次网络请求），force 附加表格文本提示
      const cachedNotice = await rt.checkForUpdate({
        fetchImpl: async () => { throw new Error("24h 内不应重连网络"); }
      });
      assert.equal(cachedNotice.latest_version, "1.6.0");

      const attachedText = await rt.attachUpdateNotice({ _rawText: "| col |\n" }, {
        force: true,
        fetchImpl: newFetch
      });
      assert.match(attachedText._rawText, /xsai-image-skill 有新版本 v1\.6\.0/);

      // 24 小时内传 custom fetchImpl 且无 force，attachUpdateNotice 默认放行不打扰严格单测 mock
      const skipped = await rt.attachUpdateNotice({ models: ["a"] }, {
        fetchImpl: async () => { throw new Error("non-global fetch without force"); }
      });
      assert.equal(skipped.update_notice, undefined);

      // 3. 超过 24 小时重新拉取，若远端停留在更旧版本（如 1.0.0）绝不催降级
      clock += 24 * 60 * 60 * 1000 + 10;
      const oldRemoteNotice = await rt.checkForUpdate({
        fetchImpl: async () => new Response(JSON.stringify({
          updates: [{ plugin_id: "xsai-image-skill", current_version: "1.5.1", latest_version: "1.0.0" }]
        }), { status: 200 })
      });
      assert.equal(oldRemoteNotice, null);

      // 4. force 超时、500、断网静默返回 null，绝不抛异常阻塞主流程
      const timeoutRes = await rt.checkForUpdate({
        force: true,
        fetchImpl: () => new Promise(() => {})
      });
      assert.equal(timeoutRes, null);
      const http500Res = await rt.checkForUpdate({
        force: true,
        fetchImpl: async () => new Response("oops", { status: 500 })
      });
      assert.equal(http500Res, null);

      // 5. XSAI_DISABLE_UPDATE_CHECK=1 直接跳过检查
      await withEnv("XSAI_DISABLE_UPDATE_CHECK", "1", async () => {
        const disabled = await rt.checkForUpdate({
          force: true,
          fetchImpl: async () => { throw new Error("disabled"); }
        });
        assert.equal(disabled, null);
      });

      assert.equal(typeof rt.checkUpdateStatus, "function");
      assert.equal(typeof rt.upgradeSkill, "function");
      const checkRes = await rt.checkUpdateStatus({
        fetchImpl: async () => new Response(JSON.stringify({
          updates: [{ plugin_id: "xsai-image-skill", current_version: "1.5.1", latest_version: "1.6.0" }]
        }), { status: 200 })
      });
      assert.equal(checkRes.status, "update_available");
      assert.equal(checkRes.upgrade_command, "xsai-skill upgrade");
    });
  });
  fs.rmSync(dir, { recursive: true, force: true });
});
