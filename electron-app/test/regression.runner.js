/* 真机样例回归 runner 骨架（不依赖 Electron，可在 node 下 require 做结构校验）。
 *
 * 用法（本机 Windows 便携包 / 开发态）：
 *   const { runRegression } = require("./test/regression.runner.js");
 *   runRegression({ samplesDir, api, probe }).then(report => console.log(report));
 *
 * - samplesDir: 样例目录，内含 S01–S11 对应视频 / 动图 / 字幕 / 水印图。
 * - api: 主进程桥接（convert / probeScenes / extractAudio / checkDiskSpace 等），缺项时降级为占位。
 * - probe: 可选探测函数 path -> Promise<{w,h,duration,hasAudio}>；缺项时跳过探测断言。
 *
 * 云端无 Electron / 真机，本 runner 只做编排骨架，不实际出片；通过标准见 regression-checklist.md。
 */
const fs = require("fs");
const path = require("path");

const SAMPLE_EXT = [".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".flv", ".wmv", ".ts", ".gif", ".apng", ".webp", ".png"];

function scanSamples(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  entries.forEach(function (en) {
    const full = path.join(dir, en.name);
    try {
      if (en.isDirectory()) out.push.apply(out, scanSamples(full));
      else if (SAMPLE_EXT.indexOf(path.extname(en.name).toLowerCase()) >= 0) out.push(full);
    } catch (e) {}
  });
  return out.sort(function (a, b) { return path.basename(a).localeCompare(path.basename(b), "zh-Hans-CN", { numeric: true }); });
}

/* 单项回归：探测 → 按当前参数转码 → 记录状态。api 缺方法时记 skipped，不抛错。 */
async function runOne(file, ctx) {
  const name = path.basename(file);
  const rec = { name: name, status: "skipped", note: "", output: null, size: 0 };
  try {
    if (ctx.probe) {
      const meta = await ctx.probe(file);
      rec.meta = meta;
    }
    if (ctx.api && typeof ctx.api.convert === "function") {
      const payload = Object.assign({ inputPath: file, format: "gif", fps: 10, estimateBytes: 0 }, ctx.baseParams || {});
      const res = await ctx.api.convert(payload);
      rec.status = "ok";
      rec.output = res && res.outputPath;
      rec.size = (res && res.size) || 0;
    } else {
      rec.note = "api.convert 不可用（非 Electron 环境），跳过出片断言";
    }
  } catch (err) {
    rec.status = "error";
    rec.note = (err && err.message) || String(err);
  }
  return rec;
}

async function runRegression(opts) {
  opts = opts || {};
  const samplesDir = opts.samplesDir || "";
  const files = scanSamples(samplesDir);
  const ctx = { api: opts.api, probe: opts.probe, baseParams: opts.baseParams };
  const segments = [];
  for (const f of files) segments.push(await runOne(f, ctx));
  const ok = segments.filter(function (s) { return s.status === "ok"; }).length;
  const err = segments.filter(function (s) { return s.status === "error"; }).length;
  return {
    total: segments.length,
    ok: ok,
    failed: err,
    skipped: segments.length - ok - err,
    segments: segments,
    passed: err === 0 && segments.length > 0
  };
}

module.exports = { scanSamples: scanSamples, runRegression: runRegression };
