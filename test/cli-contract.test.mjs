// image 技能与 video 技能共用同一份 runtime，坑也同源。这里锁住：
//   1. 含空格/中文路径下入口守卫仍然命中（静默失效回归）；
//   2. --wait=false / --async=false 不会被当成真值；
//   3. --n 参加本地整数校验（张数直接决定扣费）。
// 全部只读：不访问网络、不读取真实授权状态。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { buildImageRequest, chooseImageModel, parseImageArgs } from "../scripts/image.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    assert.match(result.stdout, /xsai-image auth\|models\|generate/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("普通路径下 CLI 也要正常输出", () => {
  const result = runCli(ROOT, ["help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /xsai-image auth\|models\|generate/);
});

test("--wait=false / --async=false 必须是假值", () => {
  assert.equal(parseImageArgs(["--wait=false"]).wait, false);
  assert.equal(parseImageArgs(["--async=false"]).async, false);
  assert.equal(parseImageArgs(["--async"]).async, true);
  assert.equal(parseImageArgs(["--wait"]).wait, true);
});

// --async 以前完全没写进 SKILL.md，但代码里是唯一能绕开 30 秒同步超时的路径。
// 这里既锁行为，也顺带说明它为什么存在。
test("--async 能切到异步任务接口的参数识别", () => {
  const args = parseImageArgs(["generate", "--prompt", "x", "--async"]);
  assert.equal(args.command, "generate");
  assert.equal(args.async, true);
});

test("--n 必须是 1～8 的整数", () => {
  for (const value of ["abc", "0", "9", "2.5", "-1"]) {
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
  assert.equal(buildImageRequest({ prompt: "x", n: 8 }, { profiles: [] }).n, 8);
});

test("内部凭据参数一律拒绝", () => {
  for (const key of ["api-key", "api_key", "group-id", "provider-id"]) {
    assert.throws(
      () => buildImageRequest({ prompt: "x", [key]: "leak" }, { profiles: [] }),
      (error) => error.code === "unsupported_option"
    );
  }
});

// 模型路由是正则兜底，不是语义判断。锁住当前映射，避免无声漂移。
test("模型路由正则保持稳定", () => {
  assert.equal(chooseImageModel({ prompt: "做一张海报，标题写在上面" }).model, "gpt-image-2");
  assert.equal(chooseImageModel({ prompt: "写实产品摄影图" }).model, "gemini-3.1-flash-image");
  assert.equal(chooseImageModel({ prompt: "随便来点创意画面" }).model, "grok-imagine-image-2.0");
  assert.equal(chooseImageModel({ prompt: "海报", model: "custom-x" }).model, "custom-x");
});

test("自动档使用真实首选模型，手动档保持指定值", () => {
  const prompt = "fixture";
  assert.equal(buildImageRequest({ prompt, model: "auto" }).model, buildImageRequest({ prompt }).model);
  assert.notEqual(buildImageRequest({ prompt, model: "auto" }).model, "auto");
  assert.equal(buildImageRequest({ prompt, model: "manual" }).model, "manual");
});
