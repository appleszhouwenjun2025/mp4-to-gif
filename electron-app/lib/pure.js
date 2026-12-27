/* 无 Electron / 进程依赖的纯函数单一实现：既供主进程引用，也供云端纯函数单测直接加载。
   改动规则时只改这里，避免主进程与测试副本漂移。 */
const path = require("path");
const fs = require("fs");

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function safeBaseName(name) {
  var base = (name || "output").replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]/g, "_");
  if (base.length > 80) base = base.slice(0, 80);
  return base || "output";
}

function timeToSeconds(str) {
  if (str == null || str === "") return 0;
  var parts = String(str).split(":");
  var s = 0;
  for (var i = 0; i < parts.length; i++) s = s * 60 + (parseFloat(parts[i]) || 0);
  return s;
}

var VIDEO_EXT = [".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".flv", ".wmv", ".ts", ".m2ts"];
function isVideoFile(name) {
  return VIDEO_EXT.indexOf(path.extname(String(name || "")).toLowerCase()) >= 0;
}

function formatSize(bytes) {
  if (bytes == null || isNaN(bytes)) return "-";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

function ditherArg(p) {
  if (!p.dither) return "dither=none";
  if (p.fast) return "dither=bayer:bayer_scale=5";
  if (p.ditherMode === "fs") return "dither=sierra2_4a";
  var nq = p.noiseQuality == null ? 80 : p.noiseQuality;
  var bs = nq >= 80 ? 2 : nq >= 60 ? 3 : 5;
  return "dither=bayer:bayer_scale=" + bs;
}

function statsMode(p) {
  if (p.contentType === "photo") return "full";
  return "diff";
}

/* 解析 ffmpeg -i stderr：编码、像素格式、分辨率、源色空间与色域范围；解析不到的字段为 null，不臆测。
   兼容两种输出：文本式 "yuv420p, 1920x1080, ... color space: bt709, color range: tv"；
   括号式（部分静态构建）"yuv420p(tv, bt709, progressive), 2046x1080"。 */
function parseProbe(stderr) {
  var codec = (stderr.match(/Video:\s*([a-zA-Z0-9_]+)/) || [])[1] || null;
  var dim = stderr.match(/,\s*(\d+)x(\d+)/);
  var pixMatch = stderr.match(/Video:.*?,\s*([a-z0-9_]+)(?:\s*\(|\s*,)/);
  var pix = pixMatch ? pixMatch[1] : null;
  var cs = (stderr.match(/color space:\s*([a-z0-9]+)/i) || [])[1] || null;
  var cr = (stderr.match(/color range:\s*([a-z]+)/i) || [])[1] || null;
  // 兜底：像素格式括号内元数据，如 yuv420p(tv, bt709, progressive)
  var bracket = stderr.match(/[a-z0-9_]+\(([^)]*)\)/);
  if (bracket) {
    var parts = bracket[1].split(",").map(function (s) { return s.trim().toLowerCase(); });
    var RG = ["tv", "mpeg", "limited", "pc", "jpeg", "full"];
    var CS = ["bt709", "bt601", "smpte170m", "bt2020narrow", "bt2020", "rgb"];
    parts.forEach(function (x) {
      if (!cr && RG.indexOf(x) >= 0) cr = x;
      if (!cs && CS.indexOf(x) >= 0) cs = x;
    });
  }
  return { codec: codec, pixFmt: pix, w: dim ? parseInt(dim[1], 10) : 0, h: dim ? parseInt(dim[2], 10) : 0, colorspace: cs, range: cr };
}

function archiveDir(base, payload, ext) {
  var mode = (payload && payload.archiveMode) || "flat";
  var today = new Date().toISOString().slice(0, 10);
  var name = safeBaseName((payload && payload.name) || "output");
  if (mode === "by-date") return path.join(base, today);
  if (mode === "by-name") return path.join(base, name);
  if (mode === "by-format") return path.join(base, ext);
  if (mode === "by-date-name") return path.join(base, today, name);
  return base;
}

var IMG_EXT = [".png", ".jpg", ".jpeg", ".webp", ".bmp"];
function isImageFile(name) {
  return IMG_EXT.indexOf(path.extname(String(name || "")).toLowerCase()) >= 0;
}

/* 动图格式：可作为普通源进入二次压缩瘦身管线，也可作为互转 / 反向导出输入 */
var ANIM_EXT = [".gif", ".apng", ".png", ".webp"];
function isAnimFile(name) {
  return ANIM_EXT.indexOf(path.extname(String(name || "")).toLowerCase()) >= 0;
}

/* 从文件名列表识别连续序号图片序列（如 frame_001.png … frame_010.png）。
   返回 { prefix, ext, pad, start, count, files, pattern }；不足 2 帧或无连续段返回 null。 */
function detectImageSequence(names) {
  var parsed = [];
  (names || []).forEach(function (n) {
    var base = path.basename(String(n || ""));
    var m = base.match(/^(.*?)(\d+)(\.[a-zA-Z0-9]+)$/);
    if (!m) return;
    parsed.push({ name: n, prefix: m[1], num: parseInt(m[2], 10), digits: m[2].length, ext: m[3].toLowerCase() });
  });
  if (parsed.length < 2) return null;
  var groups = {};
  parsed.forEach(function (p) {
    var key = p.prefix.toLowerCase() + "|" + p.ext;
    (groups[key] = groups[key] || []).push(p);
  });
  var best = null;
  Object.keys(groups).forEach(function (key) {
    var arr = groups[key].slice().sort(function (a, b) { return a.num - b.num; });
    var uniq = [];
    arr.forEach(function (p) { if (!uniq.length || uniq[uniq.length - 1].num !== p.num) uniq.push(p); });
    var segs = [], cur = [uniq[0]];
    for (var i = 1; i < uniq.length; i++) {
      if (uniq[i].num === uniq[i - 1].num + 1) cur.push(uniq[i]);
      else { segs.push(cur); cur = [uniq[i]]; }
    }
    segs.push(cur);
    segs.sort(function (a, b) { return b.length - a.length; });
    var seg = segs[0];
    if (seg.length < 2) return;
    if (!best || seg.length > best.files.length) {
      var pad = seg.reduce(function (mx, p) { return Math.max(mx, p.digits); }, 0);
      best = {
        prefix: seg[0].prefix, ext: seg[0].ext, pad: pad,
        start: seg[0].num, count: seg.length,
        files: seg.map(function (p) { return p.name; }),
        pattern: seg[0].prefix + "%0" + pad + "d" + seg[0].ext
      };
    }
  });
  return best;
}

/* 输出重名冲突解析：overwrite 沿用原路径；skip 已存在返回 null；rename 追加 -1/-2。
   existsFn 可注入便于单测，默认走 fs.existsSync。 */
function resolveConflictPath(dir, baseName, ext, policy, existsFn) {
  policy = policy || "rename";
  existsFn = existsFn || function (p) { try { return fs.existsSync(p); } catch (e) { return false; } };
  var base = safeBaseName(baseName);
  var candidate = path.join(dir, base + "." + ext);
  if (policy === "overwrite") return candidate;
  if (!existsFn(candidate)) return candidate;
  if (policy === "skip") return null;
  var i = 1;
  while (true) {
    candidate = path.join(dir, base + "-" + i + "." + ext);
    if (!existsFn(candidate)) return candidate;
    i++;
  }
}

/* 参数稳定签名：键名排序、剔除空值、布尔归一，等价参数得到同一签名，供结果缓存 / 去重复用。 */
function paramSignature(params) {
  var out = {};
  Object.keys(params || {}).sort().forEach(function (k) {
    var v = params[k];
    if (v === null || v === undefined || v === "") return;
    if (typeof v === "boolean") v = v ? 1 : 0;
    out[k] = v;
  });
  return JSON.stringify(out);
}

/* 切片起点对齐到不晚于 start 的最近关键帧；关键帧列表缺省时保持原起点。 */
function alignToKeyframe(start, keyframes) {
  if (!Array.isArray(keyframes) || !keyframes.length) return start;
  var kf = keyframes.slice().sort(function (a, b) { return a - b; });
  var prev = null;
  for (var i = 0; i < kf.length; i++) {
    if (kf[i] <= start + 1e-6) prev = kf[i]; else break;
  }
  return prev == null ? start : prev;
}

/* 从场景检测日志（showinfo 的 pts_time）解析去重、升序的切换时间点；解析不到返回空数组。 */
function parseScenePoints(stderr) {
  var times = [], re = /pts_time:([\d.]+)/g, m;
  while ((m = re.exec(stderr))) times.push(parseFloat(m[1]));
  times = times.filter(function (t) { return isFinite(t) && t > 0; }).sort(function (a, b) { return a - b; });
  var uniq = [];
  times.forEach(function (t) { if (!uniq.length || t - uniq[uniq.length - 1] > 0.05) uniq.push(t); });
  return uniq;
}

/* 按场景点把整段时长切成片段；minDur 以下的过短片段向相邻段合并（优先前一段，首段并入后一段），避免碎帧。返回 [{start,end}]。 */
function buildSegments(duration, points, minDur) {
  duration = parseFloat(duration) || 0;
  if (duration <= 0) return [];
  minDur = parseFloat(minDur) || 1;
  var cuts = (points || []).filter(function (t) { return t > 0.05 && t < duration - 0.05; });
  var marks = [0].concat(cuts).concat([duration]);
  var segs = [];
  for (var i = 1; i < marks.length; i++) segs.push({ start: marks[i - 1], end: marks[i] });
  for (var j = 0; j < segs.length; j++) {
    if (segs[j].end - segs[j].start < minDur) {
      if (j > 0) { segs[j - 1].end = segs[j].end; segs.splice(j, 1); j--; }
      else if (segs.length > 1) { segs[1].start = segs[0].start; segs.splice(0, 1); j--; }
    }
  }
  return segs;
}

/* 动态耗时估算：history 为历史转码样本 {dur, sec}（源片时长秒 / 实际耗时秒）。
   取中位数倍率，估算新片段耗时；样本不足返回 null 由调用方走匀速兜底。 */
function estimateEta(duration, history) {
  var ratios = (history || []).filter(function (h) {
    return h && h.dur > 0 && h.sec > 0;
  }).map(function (h) { return h.sec / h.dur; });
  if (!ratios.length) return null;
  ratios.sort(function (a, b) { return a - b; });
  var med = ratios[Math.floor(ratios.length / 2)];
  return Math.max(1, Math.round((duration || 0) * med));
}

/* 课程切段单段 GIF 体积上限：20MB（告警线，超过即标注尽力压缩仍超限）。
   达标线留 2MB 余量：压到 18MB 以内即视为达标，避免边界抖动。 */
var COURSE_GIF_MAX_BYTES = 20 * 1024 * 1024;
var COURSE_GIF_TARGET_BYTES = 18 * 1024 * 1024;

/* 课程切段 GIF 超限降质阶梯：逐级降帧率 / 减色 / 缩尺寸，宽高保持偶数与原始比例。
   返回 [{width,height,fps,colorCount}, …]，按顺序重编码，达标即停；末两级为兜底强压。 */
function courseGifTiers(baseW, baseH, baseFps, baseColors) {
  baseW = Math.max(2, Math.round(baseW) || 640);
  baseH = Math.max(2, Math.round(baseH) || 360);
  var fps0 = clamp(parseInt(baseFps, 10) || 10, 1, 30);
  var colors0 = clamp(parseInt(baseColors, 10) || 128, 2, 256);
  var even = function (v) { v = Math.max(2, Math.round(v)); return v + (v % 2); };
  var ratio = baseH / baseW;
  function mk(w, fps, colors) {
    var ww = even(w);
    return { width: ww, height: even(ww * ratio), fps: clamp(fps, 1, 30), colorCount: clamp(colors, 2, 256) };
  }
  return [
    mk(baseW, Math.max(5, fps0 - 2), Math.min(colors0, 96)),
    mk(baseW * 0.75, Math.max(4, fps0 - 4), 64),
    mk(baseW * 0.6, 5, 32),
    mk(baseW * 0.5, 4, 24),
    mk(baseW * 0.4, 3, 16)
  ];
}

module.exports = {
  clamp, safeBaseName, timeToSeconds, isVideoFile, isImageFile, isAnimFile, formatSize,
  ditherArg, statsMode, parseProbe, archiveDir,
  detectImageSequence, resolveConflictPath, paramSignature, alignToKeyframe,
  parseScenePoints, buildSegments, estimateEta,
  COURSE_GIF_MAX_BYTES, COURSE_GIF_TARGET_BYTES, courseGifTiers
};
