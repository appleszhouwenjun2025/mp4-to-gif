/* 纯函数回归断言：node test/pure.test.js；不依赖 Electron / 真机，云端可直接运行。 */
const assert = require("assert");
const path = require("path");
const pure = require("../lib/pure.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("  ✓ " + name);
}

test("clamp 收敛到上下界", function () {
  assert.strictEqual(pure.clamp(15, 1, 10), 10);
  assert.strictEqual(pure.clamp(-3, 1, 10), 1);
  assert.strictEqual(pure.clamp(5, 1, 10), 5);
});

test("safeBaseName 去扩展名 / 清洗非法字符 / 截断 / 兜底", function () {
  assert.strictEqual(pure.safeBaseName("剪辑片段.mp4"), "剪辑片段");
  assert.strictEqual(pure.safeBaseName('a/b\\c:d*e?f"g<h>i|j'), "a_b_c_d_e_f_g_h_i_j");
  assert.strictEqual(pure.safeBaseName(""), "output");
  assert.strictEqual(pure.safeBaseName("x".repeat(100)).length, 80);
});

test("timeToSeconds 解析时分秒与空值", function () {
  assert.strictEqual(pure.timeToSeconds("01:30"), 90);
  assert.strictEqual(pure.timeToSeconds("2:03:05"), 2 * 3600 + 3 * 60 + 5);
  assert.strictEqual(pure.timeToSeconds(""), 0);
  assert.strictEqual(pure.timeToSeconds(null), 0);
});

test("isVideoFile 识别视频扩展名", function () {
  assert.strictEqual(pure.isVideoFile("a.MP4"), true);
  assert.strictEqual(pure.isVideoFile("a.webm"), true);
  assert.strictEqual(pure.isVideoFile("a.txt"), false);
  assert.strictEqual(pure.isVideoFile(""), false);
});

test("formatSize 三档单位", function () {
  assert.strictEqual(pure.formatSize(512), "512 B");
  assert.strictEqual(pure.formatSize(2048), "2.0 KB");
  assert.ok(/MB$/.test(pure.formatSize(3 * 1024 * 1024)));
  assert.strictEqual(pure.formatSize(undefined), "-");
});

test("ditherArg 按开关 / 快速档 / 抖动模式 / 质量档选择", function () {
  assert.strictEqual(pure.ditherArg({ dither: false }), "dither=none");
  assert.strictEqual(pure.ditherArg({ dither: true, fast: true }), "dither=bayer:bayer_scale=5");
  assert.strictEqual(pure.ditherArg({ dither: true, ditherMode: "fs" }), "dither=sierra2_4a");
  assert.strictEqual(pure.ditherArg({ dither: true, noiseQuality: 90 }), "dither=bayer:bayer_scale=2");
  assert.strictEqual(pure.ditherArg({ dither: true, noiseQuality: 50 }), "dither=bayer:bayer_scale=5");
});

test("statsMode 实拍 full，其余 diff", function () {
  assert.strictEqual(pure.statsMode({ contentType: "photo" }), "full");
  assert.strictEqual(pure.statsMode({ contentType: "screen" }), "diff");
  assert.strictEqual(pure.statsMode({}), "diff");
});

test("parseProbe 解析编码 / 尺寸 / 色空间 / 范围，缺字段为 null", function () {
  const stderr = "Stream #0:0: Video: h264 (High), yuv420p, 1920x1080 [SAR 1:1 DAR 16:9], 30 fps, color space: bt709, color range: tv";
  const m = pure.parseProbe(stderr);
  assert.strictEqual(m.codec, "h264");
  assert.strictEqual(m.pixFmt, "yuv420p");
  assert.strictEqual(m.w, 1920);
  assert.strictEqual(m.h, 1080);
  assert.strictEqual(m.colorspace, "bt709");
  assert.strictEqual(m.range, "tv");
  // 括号式元数据（部分静态 ffmpeg 构建）：yuv420p(tv, bt709, progressive)
  const br = pure.parseProbe("Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 2046x1080, 4918 kb/s, 60 fps");
  assert.strictEqual(br.codec, "h264");
  assert.strictEqual(br.pixFmt, "yuv420p");
  assert.strictEqual(br.w, 2046);
  assert.strictEqual(br.h, 1080);
  assert.strictEqual(br.colorspace, "bt709");
  assert.strictEqual(br.range, "tv");
  const empty = pure.parseProbe("");
  assert.strictEqual(empty.codec, null);
  assert.strictEqual(empty.w, 0);
  assert.strictEqual(empty.colorspace, null);
});

test("archiveDir 五规则与默认平铺", function () {
  const base = "/out";
  assert.strictEqual(pure.archiveDir(base, {}, "gif"), base);
  assert.strictEqual(pure.archiveDir(base, { archiveMode: "by-format" }, "apng"), require("path").join(base, "apng"));
  assert.strictEqual(pure.archiveDir(base, { archiveMode: "by-name", name: "片段" }, "gif").endsWith("片段"), true);
  const sep = require("path").sep;
  assert.strictEqual(pure.archiveDir(base, { archiveMode: "by-date" }, "gif").split(sep).length, 3);
  assert.strictEqual(pure.archiveDir(base, { archiveMode: "by-date-name", name: "x" }, "webp").split(sep).length, 4);
});

test("detectImageSequence 识别连续序号图片，忽略非序号与不足帧", function () {
  const seq = pure.detectImageSequence(["frame_001.png", "frame_002.png", "frame_003.png", "说明.txt"]);
  assert.ok(seq);
  assert.strictEqual(seq.count, 3);
  assert.strictEqual(seq.start, 1);
  assert.strictEqual(seq.pattern, "frame_%03d.png");
  assert.strictEqual(seq.files.length, 3);
  assert.strictEqual(pure.detectImageSequence(["single.png"]), null);
  assert.strictEqual(pure.detectImageSequence(["a1.png", "a3.png"]), null); // 不连续
});

test("resolveConflictPath 覆盖 / 改名 / 跳过三策略", function () {
  const dir = path.sep === "\\" ? "\\out" : "/out";
  const exists = new Set([path.join(dir, "clip.gif")]);
  const ex = function (p) { return exists.has(p); };
  assert.strictEqual(pure.resolveConflictPath(dir, "clip", "gif", "overwrite", ex), path.join(dir, "clip.gif"));
  assert.strictEqual(pure.resolveConflictPath(dir, "clip", "gif", "skip", ex), null);
  assert.strictEqual(pure.resolveConflictPath(dir, "clip", "gif", "rename", ex), path.join(dir, "clip-1.gif"));
  exists.add(path.join(dir, "clip-1.gif"));
  assert.strictEqual(pure.resolveConflictPath(dir, "clip", "gif", "rename", ex), path.join(dir, "clip-2.gif"));
  assert.strictEqual(pure.resolveConflictPath(dir, "new", "gif", "rename", ex), path.join(dir, "new.gif"));
});

test("paramSignature 排序归一、等价参数同签名、剔除空值", function () {
  const a = pure.paramSignature({ fps: 12, crop: 2, name: "x", empty: "" });
  const b = pure.paramSignature({ name: "x", empty: null, crop: 2, fps: 12 });
  assert.strictEqual(a, b);
  assert.ok(a.indexOf("empty") < 0);
  assert.strictEqual(pure.paramSignature({ on: true }).indexOf("1") >= 0, true);
});

test("alignToKeyframe 对齐到不晚于起点的最近关键帧", function () {
  const kf = [0, 5.2, 11.8, 20.0];
  assert.strictEqual(pure.alignToKeyframe(7.0, kf), 5.2);
  assert.strictEqual(pure.alignToKeyframe(0, kf), 0);
  assert.strictEqual(pure.alignToKeyframe(1.0, kf), 0);
  assert.strictEqual(pure.alignToKeyframe(30, kf), 20.0);
  assert.strictEqual(pure.alignToKeyframe(7.0, []), 7.0);
});

test("isAnimFile 识别动图扩展名", function () {
  assert.strictEqual(pure.isAnimFile("a.gif"), true);
  assert.strictEqual(pure.isAnimFile("b.webp"), true);
  assert.strictEqual(pure.isAnimFile("c.apng"), true);
  assert.strictEqual(pure.isAnimFile("d.txt"), false);
});

test("parseScenePoints 解析去重升序的切换时间点", function () {
  const log = "frame:0    pts:0       pts_time:0\n" +
    "frame:120  pts:120     pts_time:4.0\n" +
    "frame:210  pts:210     pts_time:7.02\n" +
    "frame:211  pts:211     pts_time:7.03\n" +
    "frame:360  pts:360     pts_time:12.0\n";
  const pts = pure.parseScenePoints(log);
  assert.deepStrictEqual(pts, [4.0, 7.02, 12.0]);
  assert.deepStrictEqual(pure.parseScenePoints(""), []);
});

test("buildSegments 按场景点切分并合并过短片段", function () {
  const segs = pure.buildSegments(20, [4.0, 7.02, 12.0], 1);
  assert.strictEqual(segs.length, 4);
  assert.strictEqual(segs[0].start, 0);
  assert.strictEqual(segs[0].end, 4.0);
  assert.strictEqual(segs[3].end, 20);
  // 过短片段并入前一段
  const short = pure.buildSegments(10, [0.3, 6.0], 1);
  short.forEach(function (s) { assert.ok(s.end - s.start >= 1 - 1e-6); });
  assert.deepStrictEqual(pure.buildSegments(0, [1], 1), []);
});

test("estimateEta 按历史中位倍率估算耗时，样本不足返回 null", function () {
  const hist = [{ dur: 10, sec: 5 }, { dur: 20, sec: 11 }, { dur: 30, sec: 14 }];
  const eta = pure.estimateEta(20, hist);
  assert.ok(eta != null && eta > 0);
  assert.strictEqual(pure.estimateEta(20, []), null);
  assert.strictEqual(pure.estimateEta(20, [{ dur: 0, sec: 0 }]), null);
});

test("courseGifTiers 逐级降质且宽高为偶数，上限为 20MB、达标线 18MB", function () {
  assert.strictEqual(pure.COURSE_GIF_MAX_BYTES, 20 * 1024 * 1024);
  assert.strictEqual(pure.COURSE_GIF_TARGET_BYTES, 18 * 1024 * 1024);
  const tiers = pure.courseGifTiers(640, 360, 10, 128);
  assert.strictEqual(tiers.length, 5);
  for (let i = 0; i < tiers.length; i++) {
    assert.strictEqual(tiers[i].width % 2, 0);
    assert.strictEqual(tiers[i].height % 2, 0);
    assert.ok(tiers[i].colorCount >= 2 && tiers[i].colorCount <= 256);
    assert.ok(tiers[i].fps >= 1 && tiers[i].fps <= 30);
  }
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(tiers[i].width <= tiers[i - 1].width);
    assert.ok(tiers[i].fps <= tiers[i - 1].fps);
    assert.ok(tiers[i].colorCount <= tiers[i - 1].colorCount);
  }
  assert.strictEqual(tiers[2].colorCount, 32);
  assert.strictEqual(tiers[4].colorCount, 16);
  assert.strictEqual(tiers[4].fps, 3);
});

console.log("\n纯函数测试通过：" + passed + " 组断言。");
