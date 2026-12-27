const { app, BrowserWindow, Menu, ipcMain, dialog, shell, Notification, clipboard, net } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const {
  clamp, safeBaseName, timeToSeconds, isVideoFile, isImageFile, isAnimFile, formatSize,
  ditherArg, statsMode, parseProbe, archiveDir,
  detectImageSequence, resolveConflictPath, paramSignature, alignToKeyframe,
  parseScenePoints, buildSegments, estimateEta,
  COURSE_GIF_MAX_BYTES, COURSE_GIF_TARGET_BYTES, courseGifTiers
} = require("./lib/pure.js");
const ziputil = require("./lib/ziputil.js");

const APP_VERSION = "1.17.1";

/* 可导入的视频扩展名（目录批量导入 / CLI 复用） */
var VIDEO_EXT = [".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".flv", ".wmv", ".ts", ".m2ts"];

/* ===== GitHub 更新模块配置 ===== */
// 默认指向已发布的公开仓库；也可在「更新」面板临时改 owner/repo
const UPDATE_DEFAULTS = { owner: "appleszhouwenjun2025", repo: "mp4-to-gif", mirrorId: "official", autoCheck: true };
// 下载加速镜像前缀（"" 为官方直连）；按选择优先、其余兜底，全部失败再回退官方
const UPDATE_MIRRORS = [
  { id: "official", label: "官方直连", prefix: "" },
  { id: "ghproxy-net", label: "ghproxy.net", prefix: "https://ghproxy.net/" },
  { id: "gh-proxy", label: "gh-proxy.com", prefix: "https://gh-proxy.com/" },
  { id: "ghfast", label: "ghfast.top", prefix: "https://ghfast.top/" },
  { id: "mirror-ghproxy", label: "mirror.ghproxy.com", prefix: "https://mirror.ghproxy.com/" }
];

function updatesDir() {
  var d = path.join(app.getPath("userData"), "updates");
  try { fs.mkdirSync(d, { recursive: true }); } catch (e) {}
  return d;
}

/* 内置镜像 + 用户自定义代理（settings.customMirrors: [{id,label,prefix}]） */
function allMirrors() {
  var custom = (loadSettings().customMirrors || []).filter(function (m) { return m && m.prefix; });
  return UPDATE_MIRRORS.concat(custom);
}

function mirrorById(id) {
  return allMirrors().find(function (m) { return m.id === id; }) || UPDATE_MIRRORS[1];
}

/* 下载兜底顺序：首选源 → 官方直连 → 其余代理镜像（官方不再垫底，避免卡在死代理上） */
function mirrorOrder(preferId) {
  var mirrors = allMirrors();
  var prefer = mirrorById(preferId);
  var rest = mirrors.filter(function (m) { return m.id !== prefer.id; });
  var official = rest.find(function (m) { return m.id === "official"; });
  var proxies = rest.filter(function (m) { return m.id !== "official"; });
  var order = [prefer];
  if (official && prefer.id !== "official") order.push(official);
  return order.concat(proxies);
}

function mirrorUrl(url, prefix) {
  if (!prefix) return url;
  // objects.githubusercontent.com 临时直链通常不被镜像代理，保持官方
  if (/objects\.githubusercontent\.com/i.test(url)) return url;
  return prefix + url;
}

/* 语义化版本比对：a>b 返回正数 */
function parseVer(v) {
  return String(v || "").replace(/^v/i, "").split(/[.\-+]/).map(function (n) { return parseInt(n, 10) || 0; });
}
function compareVer(a, b) {
  var A = parseVer(a), B = parseVer(b);
  for (var i = 0; i < 3; i++) { if ((A[i] || 0) !== (B[i] || 0)) return (A[i] || 0) - (B[i] || 0); }
  return 0;
}

function ffmpegBin() {
  var candidates = [
    path.join(process.resourcesPath || __dirname, "ffmpeg", "ffmpeg.exe"),
    path.join(__dirname, "resources", "ffmpeg", "ffmpeg.exe")
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return candidates[0];
}

/* gifsicle 后置优化器（Win x64 静态包）；缺失时返回 null，主流程自动跳过后置瘦身 */
function gifsicleBin() {
  var candidates = [
    path.join(process.resourcesPath || __dirname, "gifsicle", "gifsicle.exe"),
    path.join(__dirname, "resources", "gifsicle", "gifsicle.exe")
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return null;
}

/* 递归目录大小（字节），容错 */
function dirSize(dir) {
  var total = 0;
  var entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return 0; }
  entries.forEach(function (en) {
    var full = path.join(dir, en.name);
    try {
      if (en.isDirectory()) total += dirSize(full);
      else total += fs.statSync(full).size;
    } catch (e) {}
  });
  return total;
}

/* yt-dlp 网页视频下载器：优先随包内置的 Windows exe；Linux 开发环境回退系统 PATH 的 yt-dlp。
   找不到内置包时返回 "yt-dlp"，由 spawn 触发系统命令；系统也缺失时在 IPC 内报错引导。 */
function ytdlpBin() {
  var exe = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
  var candidates = [
    path.join(process.resourcesPath || __dirname, "ydlp", exe),
    path.join(__dirname, "resources", "ydlp", exe)
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return "yt-dlp";
}

function ffmpegDir() { return path.dirname(ffmpegBin()); }

/* ===== 持久化设置（上次输出目录等） ===== */
function settingsPath() { return path.join(app.getPath("userData"), "settings.json"); }
function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), "utf8")); } catch (e) { return {}; }
}
function saveSettings(obj) {
  try {
    var cur = {};
    try { cur = JSON.parse(fs.readFileSync(settingsPath(), "utf8")); } catch (e) {}
    fs.writeFileSync(settingsPath(), JSON.stringify(Object.assign({}, cur, obj)));
  } catch (e) {}
}

function buildFilters(p) {
  var filters = [];
  var sw = p.srcW || 0, sh = p.srcH || 0;
  var sf = p.fast ? "bilinear" : "lanczos"; // 快速档用双线性重采样，省缩放耗时

  // 裁剪黑边 / 水印
  var cx = clamp(p.cropLeft || 0, 0, Math.max(0, sw - 1));
  var cy = clamp(p.cropTop || 0, 0, Math.max(0, sh - 1));
  var cw = Math.max(1, sw - cx - clamp(p.cropRight || 0, 0, sw - cx));
  var ch = Math.max(1, sh - cy - clamp(p.cropBottom || 0, 0, sh - cy));
  if (sw && (cw < sw || ch < sh)) filters.push("crop=" + cw + ":" + ch + ":" + cx + ":" + cy);

  // 翻转
  if (p.flipH) filters.push("hflip");
  if (p.flipV) filters.push("vflip");

  // 旋转
  if (p.rotate === 90) filters.push("transpose=1");
  else if (p.rotate === 270) filters.push("transpose=2");
  else if (p.rotate === 180) { filters.push("transpose=2"); filters.push("transpose=2"); }

  // 缩放：自定义尺寸且指定填充色时，等比缩小后居中 pad 留边；否则直接缩放
  if (p.sizeMode === "custom") {
    if (p.padColor) {
      filters.push("scale=" + p.width + ":" + p.height + ":force_original_aspect_ratio=decrease:flags=" + sf);
      filters.push("pad=" + p.width + ":" + p.height + ":(ow-iw)/2:(oh-ih)/2:color=" + p.padColor);
    } else {
      filters.push("scale=" + p.width + ":" + p.height + ":flags=" + sf);
    }
  } else if (Math.abs((p.scale || 1) - 1) > 0.01) {
    filters.push("scale=iw*" + (p.scale || 1) + ":ih*" + (p.scale || 1) + ":flags=" + sf);
  }

  // 风格预设：灰度黑白 / 反色 / 怀旧 / 暖色 / 冷色；剪影黑白阈值单独参数化
  var styleFilters = {
    gray: "hue=s=0",
    neg: "negate",
    sepia: "colorchannelmixer=.393:.769:.189:.349:.686:.168:.272:.534:.131",
    warm: "colorbalance=rs=0.18:gs=0.06:bs=-0.12",
    cool: "colorbalance=rs=-0.1:gs=0.04:bs=0.16"
  };
  if (p.style === "bw") {
    // 高对比剪影黑白：暗部阈值 bwLow（默认 0.42）、亮部阈值 bwHigh（默认 0.58）可调
    var bwLow = clamp(parseFloat(p.bwLow), 0, 0.5) || 0.42;
    var bwHigh = clamp(parseFloat(p.bwHigh), 0.5, 1) || 0.58;
    filters.push("hue=s=0,curves=all='0/0 " + bwLow.toFixed(2) + "/0 " + bwHigh.toFixed(2) + "/1 1/1'");
  } else if (p.style && styleFilters[p.style]) {
    filters.push(styleFilters[p.style]);
  }

  // 降噪三档：轻 / 中 / 强（hqdn3d 空域+时域混合）；缺省兼容旧行为走中档
  if (p.denoise) {
    var dn = { light: "hqdn3d=1.5:1:2:1.5", medium: "hqdn3d=2:1:3:2", strong: "hqdn3d=3:2:4:3" };
    filters.push(dn[p.denoiseLevel] || dn.medium);
  }
  // 锐化：强度（0–200，默认 80）与半径（1–5，默认 3）分离，避免边缘过冲光晕
  if (p.sharpen) {
    var shAmt = clamp(parseFloat(p.sharpenAmount), 0, 200) || 80;
    var shRad = clamp(parseFloat(p.sharpenRadius), 1, 5) || 3;
    var amount = (shAmt / 100 * 0.8).toFixed(3);
    var radius = (shRad / 5 * 0.6).toFixed(3);
    filters.push("unsharp=5:5:" + amount + ":3:3:" + radius);
  }

  // 调色：中性（100/100/100/100）不插 eq，保持原色；gamma 控制中间调
  var brightness = p.brightness == null ? 100 : p.brightness;
  var contrast = p.contrast == null ? 100 : p.contrast;
  var saturation = p.saturation == null ? 100 : p.saturation;
  var gamma = p.gamma == null ? 100 : p.gamma;
  var neutral = brightness === 100 && contrast === 100 && saturation === 100 && gamma === 100;
  if (!neutral) {
    var b = ((brightness - 100) / 100).toFixed(3);
    var c = (contrast / 100).toFixed(3);
    var s = (saturation / 100).toFixed(3);
    var g = (gamma / 100).toFixed(3);
    filters.push("eq=brightness=" + b + ":contrast=" + c + ":saturation=" + s + ":gamma=" + g);
  }

  // 字幕 / 水印文本叠加（drawtext）：位置 top / bottom / bar，字号、颜色、描边
  if (p.textOverlay && p.textOverlay.text) {
    var ov = p.textOverlay;
    var t = String(ov.text).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/%/g, "\\%");
    var fs = clamp(parseInt(ov.fontSize, 10) || 24, 8, 120);
    var col = /^[a-zA-Z0-9#]+$/.test(ov.color || "") ? ov.color : "white";
    var bw = ov.stroke ? 2 : 0;
    var yExpr = ov.position === "top" ? "(text_h+8)" : ov.position === "bar" ? "(h-text_h)/2" : "(h-text_h-10)";
    filters.push("drawtext=text='" + t + "':fontsize=" + fs + ":fontcolor=" + col +
      ":borderw=" + bw + ":bordercolor=black:x=(w-text_w)/2:y=" + yExpr);
  }

  // 字幕烧录（subtitles 单输入滤镜）：路径经转义，文件不存在则跳过，避免滤镜报错
  if (p.subtitlePath) {
    try {
      if (fs.existsSync(p.subtitlePath) && fs.statSync(p.subtitlePath).isFile()) {
        var escSub = String(p.subtitlePath).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
        filters.push("subtitles='" + escSub + "'");
      }
    } catch (e) {}
  }

  // 变速
  if (p.speed && Math.abs(p.speed - 1) > 0.01) filters.push("setpts=PTS/" + p.speed);

  // 反向（需缓冲整段，长视频内存偏高）
  if (p.reverse) filters.push("reverse");

  // 帧率：跟随源且与源帧率一致时跳过 fps 滤镜，避免冗余重采样；否则统一帧率缓解 VFR 卡顿
  var fpsSameSource = p.followSource && p.sourceFps && Math.abs(p.fps - p.sourceFps) < 0.5;
  if (p.interpolate && p.fps) {
    // 可选运动补偿插帧（实验性，默认关）：minterpolate 提到目标帧率；开销大且运动剧烈处可能糊
    filters.push("minterpolate=fps=" + p.fps + ":mi_mode=mci:mc_mode=aobmc:me_mode=bidir");
  } else if (p.fps && !fpsSameSource) {
    filters.push("fps=" + p.fps);
  }

  // 首末帧淡入淡出（秒，0 表示关闭）；淡出起点按片段时长对齐
  var segDur = (p.end && p.end > p.start) ? (p.end - p.start) : (p.duration || 0);
  var fadeIn = parseFloat(p.fadeIn) || 0;
  var fadeOut = parseFloat(p.fadeOut) || 0;
  if (fadeIn > 0) filters.push("fade=t=in:st=0:d=" + fadeIn.toFixed(2));
  if (fadeOut > 0 && segDur > fadeOut) filters.push("fade=t=out:st=" + (segDur - fadeOut).toFixed(2) + ":d=" + fadeOut.toFixed(2));

  // 尺寸偶数对齐：规避 yuv420p / 部分编码器对奇数宽高的花屏
  filters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");

  return filters;
}

/* 往返循环（Ping-Pong）：基础链输出 split，一路 reverse 后与正路 concat，消除首尾跳变 */
function simplePingPongFc(filters) {
  var base = filters.length ? "[0:v]" + filters.join(",") + "[b0]" : "[0:v]";
  var src = filters.length ? "[b0]" : "[0:v]";
  var fc = base + ";" + src + "split[ppA][ppB];[ppB]reverse[ppR];[ppA][ppR]concat=n=2:v=1[vout]";
  return { fc: fc, map: "vout" };
}

/* GIF 双调色板滤镜图；启用 Ping-Pong 时先做往返拼接，再 split 生成调色板 */
function gifFilterComplex(p, filters) {
  var head, splitSrc;
  if (p.pingPong) {
    var base = filters.length ? "[0:v]" + filters.join(",") + "[b0]" : "[0:v]";
    var src = filters.length ? "[b0]" : "[0:v]";
    head = base + ";" + src + "split[ppA][ppB];[ppB]reverse[ppR];[ppA][ppR]concat=n=2:v=1[ppV]";
    splitSrc = "[ppV]";
  } else {
    head = filters.length ? "[0:v]" + filters.join(",") + "[v]" : "[0:v]";
    splitSrc = filters.length ? "[v]" : "[0:v]";
  }
  var colors = clamp(parseInt(p.colorCount, 10) || 256, 2, 256);
  // diff_mode=rectangle：只重编码每帧变化的矩形区域（脏矩形），与 transdiff 叠加进一步缩体积
  return head + ";" + splitSrc + "split[a][b];[a]scale=iw/2:ih/2[p0];[p0]palettegen=stats_mode=" + statsMode(p) + ":max_colors=" + colors + "[p];[b][p]paletteuse=" + ditherArg(p) + ":diff_mode=rectangle";
}

function cpuCores() {
  try { return clamp(os.cpus().length, 2, 8); } catch (e) { return 4; }
}
function threadCount() { return cpuCores(); }

/* 子进程优先级：low 后台让出 / normal 默认 / high 前台优先。
   Linux 走 os.setPriority（nice 值）；Windows 经 PowerShell 设 PriorityClass，失败静默不阻断转码。 */
function applyProcessPriority(proc, level) {
  if (!proc || !proc.pid) return;
  level = level || loadSettings().processPriority || "normal";
  try {
    if (process.platform === "win32") {
      var cls = level === "high" ? "High" : level === "low" ? "Idle" : "Normal";
      var ps = spawn("powershell", ["-NoProfile", "-Command", "(Get-Process -Id " + proc.pid + ").PriorityClass='" + cls + "'"], { windowsHide: true });
      ps.on("error", function () {});
      ps.on("close", function () {});
    } else {
      var prio = level === "high" ? -10 : level === "low" ? 15 : 0;
      os.setPriority(proc.pid, prio);
    }
  } catch (e) {}
}

var REVERSE_MAX_SEC = 30; // reverse 缓冲整段，超过该时长拦截
var SEGMENT_LEN_SEC = 10; // 每段目标时长
function segmentParts() { return cpuCores(); } // 分段并行路数随 CPU 核数自适应

function buildArgs(p, inputPath, outputPath, opts) {
  opts = opts || {};
  var filters = buildFilters(p);
  var threads = String(threadCount());
  var args = ["-y", "-hide_banner", "-nostats", "-progress", "pipe:1", "-threads", threads];
  // 硬件加速三档：auto 自动 / soft 强制软解（规避 GPU 解码帧格式与调色板滤镜不兼容出黑帧）/ direct 显存直通。
  // 课程切段等批量长任务经 opts.noHwaccel 强制软解，优先级最高。
  var hwMode = opts.noHwaccel ? "soft" : (p.hwaccelMode || (opts.direct ? "direct" : "auto"));
  if (hwMode !== "soft") {
    args.push("-hwaccel", "auto");
    if (hwMode === "direct") args.push("-hwaccel_output_format", "d3d11va");
  }

  var ss = opts.ss != null ? opts.ss : (p._alignedStart != null ? p._alignedStart : p.start);
  if (ss && ss > 0) args.push("-ss", String(ss));
  args.push("-i", inputPath);
  var segDur = opts.dur != null ? opts.dur : ((p.end && p.end > p.start) ? (p.end - p.start) : 0);
  if (segDur > 0) args.push("-t", String(segDur));

  if (p.format === "apng") {
    args.push("-plays", "0");
    if (p.pingPong) {
      var ppA = simplePingPongFc(filters);
      args.push("-filter_complex", ppA.fc, "-map", "[" + ppA.map + "]");
    } else if (filters.length) {
      args.push("-vf", filters.join(","));
    }
  } else if (p.format === "webp") {
    // -speed 4 偏向编码速度；-preset picture 适配静态/动图画面
    args.push("-loop", "0", "-q:v", "75", "-speed", "4", "-preset", "picture");
    if (p.pingPong) {
      var ppW = simplePingPongFc(filters);
      args.push("-filter_complex", ppW.fc, "-map", "[" + ppW.map + "]");
    } else if (filters.length) {
      args.push("-vf", filters.join(","));
    }
  } else {
    // repeat 0 = 永久循环，1/2/3 = 播放次数；transdiff 差分编码，只存每帧变化区域以缩体积
    args.push("-loop", String(p.repeat || 0));
    args.push("-gifflags", "transdiff");
    args.push("-filter_complex", gifFilterComplex(p, filters));
  }

  // 可选注释元数据（来源 / 参数版本），写入成品 comment 字段
  if (p.metaComment) {
    var mc = String(p.metaComment).replace(/[\r\n]/g, " ").slice(0, 200);
    if (mc) args.push("-metadata", "comment=" + mc);
  }

  // 显式对齐源色空间 / 色域范围（仅标记，不插色彩变换滤镜；解析不到则不写，避免臆测偏色）
  var CS = ["bt709", "bt601", "smpte170m", "bt2020narrow", "bt2020", "rgb"];
  if (p._srcColorspace && CS.indexOf(p._srcColorspace) >= 0) args.push("-colorspace", p._srcColorspace);
  var RG = ["tv", "mpeg", "limited", "pc", "jpeg", "full"];
  if (p._srcRange && RG.indexOf(p._srcRange) >= 0) args.push("-color_range", p._srcRange);

  args.push(outputPath);
  return args;
}

function classifyError(stderr, code, spawnErr, codec) {
  if (spawnErr) {
    var hint = /dll|DLL|module|not found|ENOENT/.test(spawnErr.message)
      ? "缺少运行时 DLL，请重新解压完整便携包；"
      : "可能被杀毒软件拦截，或运行时缺失；";
    return "无法启动 FFmpeg（" + hint + "）：" + spawnErr.message;
  }
  var tail = (stderr || "").split(/\r?\n/).slice(-10).join("\n");
  var codecNote = codec ? "（源编码：" + codec + "）" : "";
  if (/Unsupported codec|codec not supported|Unknown decoder|hevc|h265|av1/i.test(tail + " " + (codec||"")))
    return "源视频编码不支持" + codecNote + "，常见 H.265/HEVC / AV1，请改用 H.264 MP4";
  if (/Invalid data|moov atom not found|not a valid|could not find codec/i.test(tail))
    return "文件损坏或不是有效的视频文件";
  if (/Permission denied|Access denied/i.test(tail))
    return "写入被拒绝，请更换输出目录或关闭占用该文件的程序";
  if (/No space left|ENOSPC|disk full|There is not enough/i.test(tail + " " + (spawnErr ? spawnErr.message : "")))
    return "磁盘空间不足：半成品已清理，请更换空间充足的输出目录后重试";
  if (code !== 0) return "FFmpeg 转码失败（退出码 " + code + "）" + codecNote + "：" + tail;
  return "转码失败" + codecNote + "：" + tail;
}

/* 前置探测源视频编码（容错：探测失败不阻断转码）；解析规则见 lib/pure.js parseProbe */
function probeFull(inputPath) {
  return new Promise(function (resolve) {
    var done = false;
    var finish = function (m) { if (!done) { done = true; resolve(m || null); } };
    var proc;
    try { proc = spawn(ffmpegBin(), ["-hide_banner", "-i", inputPath], { windowsHide: true }); }
    catch (e) { finish(null); return; }
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function () { finish(null); });
    proc.on("close", function () { finish(parseProbe(stderr)); });
    setTimeout(function () { try { proc.kill(); } catch (e) {} finish(null); }, 8000);
  });
}

function probeCodec(inputPath) {
  return probeFull(inputPath).then(function (m) { return m ? m.codec : null; });
}

/* 探测源片关键帧（I 帧）时间点列表；探测失败 / 无结果返回空数组，对齐链路保持原起点不阻断。 */
function probeKeyframes(inputPath) {
  return new Promise(function (resolve) {
    var done = false;
    var finish = function (k) { if (!done) { done = true; resolve(k || []); } };
    var proc;
    try {
      proc = spawn(ffmpegBin(), ["-hide_banner", "-i", inputPath, "-vf", "select=eq(pict_type\\,I),showinfo", "-f", "null", "-"], { windowsHide: true });
    } catch (e) { finish([]); return; }
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function () { finish([]); });
    proc.on("close", function () {
      var times = [], re = /pts_time:([\d.]+)/g, m;
      while ((m = re.exec(stderr))) times.push(parseFloat(m[1]));
      finish(times);
    });
    setTimeout(function () { try { proc.kill(); } catch (e) {} finish([]); }, 10000);
  });
}

function writableDir(dir) {
  if (!dir) return false;
  try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch (e) { return false; }
}

// 默认成品目录：未指定输出目录时优先系统“下载”目录；下载目录不可写再回退临时目录
function defaultOutputDir() {
  var dl = "";
  try { dl = app.getPath("downloads"); } catch (e) { dl = ""; }
  if (writableDir(dl)) return dl;
  return fs.mkdtempSync(path.join(os.tmpdir(), "mp4gif-"));
}

function freeDiskBytes(dir) {
  try {
    var st = fs.statfsSync(dir);
    return st.bavail * st.bsize;
  } catch (e) { return Infinity; }
}

// 活跃进程集合：支持多实例；并发护栏限制同时运行的 FFmpeg 数量，避免 CPU / 内存超载
var activeProcs = new Set();
var running = 0;
var waitQueue = [];
var tempDirs = [];

/* 内存水位：按可用内存占比分级。ok 正常 / caution 偏紧（并发减半）/ low 吃紧（单路） */
function memoryPressure() {
  var totalMB = Math.round(os.totalmem() / 1048576);
  var freeMB = Math.round(os.freemem() / 1048576);
  var ratio = totalMB > 0 ? freeMB / totalMB : 1;
  var level = ratio > 0.35 ? "ok" : ratio > 0.18 ? "caution" : "low";
  return { totalMB: totalMB, freeMB: freeMB, level: level, ratio: +ratio.toFixed(2) };
}

/* 并发路数：设置可覆盖，默认随 CPU 核数自适应；内存偏紧时自动降级，避免 OOM 卡顿 */
function maxConcurrent() {
  var cfg = loadSettings();
  var n = parseInt(cfg.maxConcurrent, 10);
  var mem = memoryPressure();
  var cap = cpuCores();
  if (mem.level === "caution") cap = Math.max(1, Math.floor(cap / 2));
  if (mem.level === "low") cap = 1;
  if (!n || n < 1) return cap;
  return clamp(n, 1, cap);
}

/* 转码历史样本（源片时长 / 实际耗时，秒）：持久化最近 30 条供动态耗时预估；旧样本滚动淘汰 */
function recordHistorySample(dur, sec) {
  if (!(dur > 0) || !(sec > 0)) return;
  var cfg = loadSettings();
  var hist = Array.isArray(cfg.historySamples) ? cfg.historySamples : [];
  hist.push({ dur: +dur.toFixed(3), sec: +sec.toFixed(3) });
  if (hist.length > 30) hist = hist.slice(hist.length - 30);
  saveSettings({ historySamples: hist });
}

/* 历史样本中位数倍率估算片段耗时；样本不足返回 null（调用方走匀速兜底） */
function estimateSegmentEta(duration) {
  var hist = (loadSettings().historySamples) || [];
  return estimateEta(duration, hist);
}

function acquireSlot() {
  return new Promise(function (resolve) {
    if (running < maxConcurrent()) { running++; resolve(); }
    else waitQueue.push(resolve);
  });
}
function releaseSlot() {
  running--;
  while (waitQueue.length && running < maxConcurrent()) {
    running++;
    waitQueue.shift()();
  }
}

function removeTempDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

// 半成品清理：取消 / 失败后删除残留的最终文件与分段中间文件，避免输出目录堆积碎片
function cleanupPartial(outDir, outputPath, partPaths) {
  (partPaths || []).forEach(function (p) { try { fs.rmSync(p, { force: true }); } catch (e) {} });
  try { fs.rmSync(outputPath, { force: true }); } catch (e) {}
  removeTempDir(outDir);
}

/* 可重试错误：进程启动 / 占用 / 临时 IO 抖动；编码不支持、文件损坏、无音轨等确定性失败不重试 */
function isRetryableError(err) {
  var msg = (err && err.message) || String(err || "");
  if (/编码不支持|文件损坏|不是有效的视频|无音轨|无法读取视频时长|没有可用的片段|找不到源文件|空间不足|ENOSPC|Permission denied|Access denied/.test(msg)) return false;
  return /启动失败|占用|spawn|error|临时|失败|closed|ENOENT/i.test(msg);
}

/* 转码编排：并发护栏 + 失败指数退避自动重试（最多 2 次，间隔 1s / 2.5s）；确定性失败立即抛出 */
function convert(payload, sender, attempt) {
  attempt = attempt || 0;
  return acquireSlot().then(function () {
    return runConvert(payload, sender);
  }).then(function (r) {
    releaseSlot(); return r;
  }, function (err) {
    releaseSlot();
    if (attempt < 2 && isRetryableError(err)) {
      var backoff = [1000, 2500][attempt];
      return new Promise(function (res) { setTimeout(res, backoff); })
        .then(function () { return convert(payload, sender, attempt + 1); });
    }
    throw err;
  });
}

/* 单次 FFmpeg 执行：注册进程、收集 stderr、节流上报进度， resolve 体积 / reject 失败详情 */
function runFfmpeg(args, outputPath, duration, sender) {
  return new Promise(function (resolve, reject) {
    var proc = spawn(ffmpegBin(), args, { windowsHide: true });
    applyProcessPriority(proc);
    activeProcs.add(proc);
    var stderr = "";
    var lastFrame = 0;
    var lastSentAt = 0, lastSentRatio = -1;

    // 日志裁剪：长转码 stderr 可能很长，只保留尾部关键行，避免占用内存
    proc.stderr.on("data", function (d) {
      stderr += d.toString();
      if (stderr.length > 16000) stderr = stderr.slice(stderr.length - 12000);
    });
    proc.stdout.on("data", function (d) {
      var lines = d.toString().split(/\r?\n/);
      var time = 0, frame = 0;
      lines.forEach(function (line) {
        if (line.indexOf("time=") === 0) time = timeToSeconds(line.slice(5));
        if (line.indexOf("frame=") === 0) frame = parseInt(line.slice(6), 10) || lastFrame;
      });
      lastFrame = frame || lastFrame;
      var ratio = duration > 0 ? clamp(time / duration, 0, 0.99) : 0;
      var now = Date.now();
      if (now - lastSentAt < 150 && Math.abs(ratio - lastSentRatio) < 0.02) return;
      lastSentAt = now; lastSentRatio = ratio;
      sender.send("progress", {
        ratio: ratio, text: "转码中 " + Math.round(ratio * 100) + "%",
        frame: lastFrame, time: time, duration: duration
      });
    });

    proc.on("error", function (err) {
      activeProcs.delete(proc);
      reject({ code: null, stderr: stderr, spawnErr: err });
    });
    proc.on("close", function (code) {
      activeProcs.delete(proc);
      if (code === 0 && fs.existsSync(outputPath)) {
        probeOutput(outputPath).then(function (chk) {
          if (chk.ok) resolve({ size: chk.size, stderr: stderr, dim: { w: chk.w, h: chk.h } });
          else reject({ code: code, stderr: stderr + "\n成品校验：未检测到有效视频流", spawnErr: null });
        });
      } else {
        reject({ code: code, stderr: stderr, spawnErr: null });
      }
    });
  });
}

/* 成品校验：探测输出文件是否含可解码视频流、分辨率与时长，识别空壳 / 损坏文件 */
function probeOutput(outputPath) {
  return new Promise(function (resolve) {
    if (!fs.existsSync(outputPath)) return resolve({ ok: false });
    var size = 0;
    try { size = fs.statSync(outputPath).size; } catch (e) { return resolve({ ok: false }); }
    if (size < 64) return resolve({ ok: false, size: size });
    var proc;
    try { proc = spawn(ffmpegBin(), ["-hide_banner", "-i", outputPath], { windowsHide: true }); }
    catch (e) { return resolve({ ok: true, size: size }); } // 探测进程起不来不阻断已有文件
    var stderr = "", done = false;
    var finish = function (r) { if (!done) { done = true; resolve(r); } };
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function () { finish({ ok: true, size: size }); });
    proc.on("close", function () {
      var vline = stderr.match(/Video:.*$/m);
      var v = vline ? vline[0].match(/([0-9]{2,5})x([0-9]{2,5})/) : null;
      var dur = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      finish({ ok: !!v, w: v ? +v[1] : 0, h: v ? +v[2] : 0, size: size,
        duration: dur ? (+dur[1] * 3600 + +dur[2] * 60 + parseFloat(dur[3])) : 0 });
    });
    setTimeout(function () { try { proc.kill(); } catch (e) {} finish({ ok: true, size: size }); }, 3000);
  });
}

function looksLikeHwaccelFail(fail) {
  var text = (fail.stderr || "") + " " + (fail.spawnErr ? fail.spawnErr.message : "");
  return /d3d11va|hwaccel_output_format|hardware device|hwaccel device|failed to initialize hwaccel|vulkan device/i.test(text);
}

/* 单段转码：先尝试 GPU 帧直通，识别为直通不支持时自动去掉直通参数、软解重试一次 */
function singleConvert(payload, sender, codec, ext, outDir, outputPath, segDur) {
  var duration = payload.duration || 0;
  function attempt(direct, triedFallback) {
    var args = buildArgs(payload, payload.inputPath, outputPath, { direct: direct });
    return runFfmpeg(args, outputPath, duration, sender).then(function (r) {
      sender.send("progress", { ratio: 1, text: "完成", time: duration, duration: duration });
      return { outputPath: outputPath, size: r.size, format: ext, codec: codec };
    }).catch(function (fail) {
      if (direct && !triedFallback && looksLikeHwaccelFail(fail)) {
        return attempt(false, true); // 直通不兼容，回退内存帧软解
      }
      cleanupPartial(outDir, outputPath, null);
      throw new Error(classifyError(fail.stderr, fail.code, fail.spawnErr, codec));
    });
  }
  return attempt(true, false);
}

/* 分批并发：最多 limit 路同时执行，避免长片分段把 CPU / 内存打满；结果按原序返回 */
function mapLimit(items, limit, fn) {
  var idx = 0, results = [];
  limit = Math.max(1, Math.min(limit, items.length));
  function worker() {
    if (idx >= items.length) return Promise.resolve();
    var cur = idx++;
    return Promise.resolve(fn(items[cur], cur)).then(function (r) { results[cur] = r; return worker(); });
  }
  var workers = [];
  for (var w = 0; w < limit; w++) workers.push(worker());
  return Promise.all(workers).then(function () { return results; });
}

/* 长 GIF 分段并行：切片各自转码中间段，再用 concat filter 按序合并；APNG/WebP 不分段 */
function segmentConvert(payload, sender, codec, ext, outDir, outputPath, segDur) {
  var start = payload.start || 0;
  var parts = Math.min(segmentParts(), Math.max(2, Math.ceil(segDur / SEGMENT_LEN_SEC)));
  var partDur = segDur / parts;
  var partPaths = [];
  // 分段内部仍受并发护栏约束：批大小取全局并发上限，避免 N 段同时各开满线程
  var batch = Math.min(parts, maxConcurrent());

  var partJobs = [];
  for (var k = 0; k < parts; k++) {
    var ss = start + k * partDur;
    var partPath = path.join(outDir, "part" + k + ".gif");
    partPaths.push(partPath);
    var args = buildArgs(payload, payload.inputPath, partPath, { ss: ss, dur: partDur, direct: false });
    partJobs.push(runFfmpeg(args, partPath, payload.duration || 0, sender));
  }

  return mapLimit(partJobs, batch, function (job) { return job; }).then(function () {
    var concatArgs = ["-y", "-hide_banner", "-nostats"];
    partPaths.forEach(function (p) { concatArgs.push("-i", p); });
    var inputs = partPaths.map(function (_, i) { return "[" + i + ":v]"; }).join("");
    var fc = inputs + "concat=n=" + parts + ":v=1[v]";
    concatArgs.push("-filter_complex", fc, "-map", "[v]", outputPath);
    return runFfmpeg(concatArgs, outputPath, segDur, sender);
  }).then(function (r) {
    // 清理分段中间文件，仅保留最终合并结果
    partPaths.forEach(function (p) { try { fs.rmSync(p, { force: true }); } catch (e) {} });
    sender.send("progress", { ratio: 1, text: "完成", time: segDur, duration: segDur });
    return { outputPath: outputPath, size: r.size, format: ext, codec: codec };
  }).catch(function (fail) {
    cleanupPartial(outDir, outputPath, partPaths);
    throw new Error(classifyError(fail.stderr, fail.code, fail.spawnErr, codec));
  });
}

/* 双质量档归一化：noiseQuality 映射调色板色数（高=保留更多色，低=降色数换体积）；motionQuality 已由前端据此定帧率 */
function normalizeQuality(p) {
  if (p.noiseQuality != null && !p.colorCount) {
    p.colorCount = p.noiseQuality >= 80 ? 256 : p.noiseQuality >= 60 ? 128 : 64;
  }
  if (p.motionQuality != null && p.motionQuality >= 80) p.motionKeepMotion = true;
}

/* 速度档归一化：按片长与用户选择收敛帧率 / 尺寸 / 色数 / 重滤镜，控制总帧量以保证长片出片速度。
   mode: "quality" 画质优先（仅做帧数兜底）；"fast" 强制快速；"auto" 超 120 秒自动进快速档。 */
function applySpeedProfile(p, segDur) {
  var dur = segDur || p.duration || 0;
  var mode = p.speedMode || "auto";
  var fast = mode === "fast" || (mode === "auto" && dur > 120);
  p.fast = fast;

  // 总帧数兜底：按目标帧数反推帧率，避免超长片帧量 / 内存 / 耗时爆炸
  var maxFrames = fast ? 900 : 1800;
  var fpsCap = fast ? 8 : 15;
  var baseFps = clamp(parseInt(p.fps, 10) || fpsCap, 1, 30);
  if (dur > 0) {
    var byFrames = maxFrames / dur;
    p.fps = clamp(Math.min(baseFps, fpsCap, byFrames), 1, 30);
  } else {
    p.fps = clamp(Math.min(baseFps, fpsCap), 1, 30);
  }

  if (fast) {
    if (p.colorCount && p.colorCount > 128) p.colorCount = 128;
    // 宽幅收到 480 以内并保持等比
    if (p.sizeMode === "custom" && p.width > 480) {
      var ratio = 480 / p.width;
      p.width = 480;
      p.height = Math.round((p.height || 270) * ratio);
    }
    if (Math.abs((p.scale || 1) - 1) > 0.01 && p.scale > 0.5) p.scale = 0.5;
    // 重滤镜（降噪 / 锐化）在快速档关闭，省 CPU
    p.denoise = false;
    p.sharpen = false;
    // 快速档跳过 gifsicle -O3 后置（长 GIF 后置优化往往比编码还慢）
    p.skipPostOptimize = true;
  }
}

/* gifsicle 后置瘦身（等效 gifsicle -O3 多策略优化 + --lossy 颜色归并）；二进制缺失 / 失败均不阻断已有成品 */
function postOptimizeGif(outputPath, payload) {
  return new Promise(function (resolve) {
    var bin = gifsicleBin();
    if (!bin || !fs.existsSync(outputPath)) return resolve(null);
    var nq = payload.noiseQuality == null ? 80 : payload.noiseQuality;
    var lossy = nq >= 80 ? 20 : nq >= 60 ? 60 : 100; // 噪点质量越低，允许的颜色归并 lossiness 越高
    var colors = clamp(parseInt(payload.colorCount, 10) || 256, 2, 256);
    var tmpOut = outputPath + ".opt.gif";
    var args = ["-O3", "--lossy=" + lossy, "--colors=" + colors, "-o", tmpOut, outputPath];
    var proc = spawn(bin, args, { windowsHide: true });
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function () { resolve(null); });
    proc.on("close", function (code) {
      try {
        if (code === 0 && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size >= 64) {
          // 仅当优化后确实更小才替换，避免劣化体积
          if (fs.statSync(tmpOut).size < fs.statSync(outputPath).size) {
            fs.rmSync(outputPath, { force: true });
            fs.renameSync(tmpOut, outputPath);
            return resolve(fs.statSync(outputPath).size);
          }
          fs.rmSync(tmpOut, { force: true });
        } else {
          fs.rmSync(tmpOut, { force: true });
        }
      } catch (e) {}
      resolve(null);
    });
    setTimeout(function () { try { proc.kill(); } catch (e) {} resolve(null); }, 60000);
  });
}

/* 课程切段单段 GIF 体积上限 20MB：达标线 18MB 留余量。超限先 gifsicle 优化，再按阶梯逐级降质重编码，
   每级重编码后再优化一轮；任一步失败都保留当前最优成品，不阻断整段；resolve { size, reduced, overflow }。 */
function enforceCourseGifSize(inputPath, start, dur, gifPath, p, sender) {
  return new Promise(function (resolve) {
    var sizeOf = function () { try { return fs.existsSync(gifPath) ? fs.statSync(gifPath).size : 0; } catch (e) { return 0; } };
    var initial = sizeOf();
    if (initial <= COURSE_GIF_TARGET_BYTES) return resolve({ size: initial, reduced: false, overflow: false });

    postOptimizeGif(gifPath, p).then(function () {
      if (sizeOf() <= COURSE_GIF_TARGET_BYTES) return resolve({ size: sizeOf(), reduced: true, overflow: false });

      var tiers = courseGifTiers(p.width, p.height, p.fps, p.colorCount);
      var idx = 0;
      function nextTier() {
        if (idx >= tiers.length) {
          var sz = sizeOf();
          return resolve({ size: sz, reduced: true, overflow: sz > COURSE_GIF_MAX_BYTES });
        }
        var t = tiers[idx++];
        var np = Object.assign({}, p, { width: t.width, height: t.height, fps: t.fps, colorCount: t.colorCount, scale: 1, sizeMode: "custom" });
        var tmp = gifPath + ".re.gif";
        runFfmpeg(buildArgs(np, inputPath, tmp, { ss: start, dur: dur, noHwaccel: true }), tmp, dur, sender)
          .then(function () { return postOptimizeGif(tmp, np); })
          .then(function () {
            var newSize = 0; try { newSize = fs.statSync(tmp).size; } catch (e) {}
            var curSize = sizeOf();
            if (newSize >= 64 && newSize < curSize) {
              try { fs.rmSync(gifPath, { force: true }); fs.renameSync(tmp, gifPath); } catch (e) {}
            } else {
              try { fs.rmSync(tmp, { force: true }); } catch (e) {}
            }
            if (sizeOf() <= COURSE_GIF_TARGET_BYTES) resolve({ size: sizeOf(), reduced: true, overflow: false });
            else nextTier();
          })
          .catch(function () { try { fs.rmSync(tmp, { force: true }); } catch (e) {} nextTier(); });
      }
      nextTier();
    });
  });
}

function runConvert(payload, sender) {
  return new Promise(function (resolve, reject) {
    var segDur0 = (payload.end && payload.end > payload.start) ? (payload.end - payload.start) : (payload.duration || 0);
    normalizeQuality(payload);
    applySpeedProfile(payload, segDur0);
    var inputPath = payload.inputPath;
    if (!inputPath) return reject(new Error("未选择源文件"));

    function proceed() {
    var kfPromise = (payload.start > 0 && payload.alignKeyframes !== false)
      ? probeKeyframes(inputPath) : Promise.resolve([]);
    Promise.all([probeFull(inputPath), kfPromise]).then(function (res) {
      var meta = res[0], kf = res[1];
      var codec = meta ? meta.codec : null;
      if (meta) { payload._srcColorspace = meta.colorspace; payload._srcRange = meta.range; }
      // #16 切片起点对齐到不晚于起点的最近关键帧；无关键帧信息时保持原起点
      if (kf && kf.length) payload._alignedStart = alignToKeyframe(payload.start, kf);
      var ext = payload.format === "apng" ? "apng" : payload.format === "webp" ? "webp" : "gif";
      var segDur = (payload.end && payload.end > payload.start) ? (payload.end - payload.start) : (payload.duration || 0);

      // reverse 需缓冲整段帧，长片段内存/延迟偏高：超过阈值直接拦截并提示缩短
      if (payload.reverse && segDur > REVERSE_MAX_SEC) {
        return reject(new Error("反向播放仅建议用于 " + REVERSE_MAX_SEC + " 秒以内的短片段：长视频 reverse 需缓冲整段帧，内存占用过高，请缩短片段后重试"));
      }

      // 输出优先直写前端指定目录 / 上次目录（省去临时目录再复制一次的 IO）；不可写或为空时回退临时目录
      var prefDir = payload.outDir || loadSettings().lastDir;
      if (!payload.archiveMode) payload.archiveMode = loadSettings().archiveMode || "flat";
      var baseDir = writableDir(prefDir) ? prefDir : defaultOutputDir();
      if (baseDir.indexOf(os.tmpdir()) === 0) tempDirs.push(baseDir);
      var outDir = archiveDir(baseDir, payload, ext);
      if (outDir !== baseDir) { try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { outDir = baseDir; } }
      // #54 重名冲突策略：默认自动改名；overwrite 覆盖；skip 已存在则跳过不重转
      var conflictPolicy = payload.conflictPolicy || loadSettings().conflictPolicy || "rename";
      outputPath = resolveConflictPath(outDir, payload.name, ext, conflictPolicy);
      if (outputPath == null) {
        removeTempDir(outDir);
        return reject(new Error("输出文件已存在，按跳过策略未重转：" + path.join(outDir, safeBaseName(payload.name) + "." + ext)));
      }

      // 磁盘预检：按预估体积（字节）检查剩余空间，留 50MB 余量
      var estBytes = payload.estimateBytes || 0;
      var free = freeDiskBytes(outDir);
      if (isFinite(free) && free < estBytes + 50 * 1024 * 1024) {
        removeTempDir(outDir);
        return reject(new Error("磁盘空间不足：预估需要 " + formatSize(estBytes) + "，剩余约 " + formatSize(free)));
      }

      var useSegment = payload.format === "gif" && segDur > SEGMENT_LEN_SEC && !payload.reverse;
      var t0 = Date.now();
      var job = useSegment
        ? segmentConvert(payload, sender, codec, ext, outDir, outputPath, segDur)
        : singleConvert(payload, sender, codec, ext, outDir, outputPath, segDur);

      job.then(function (r) {
        var srcSize = 0; try { srcSize = fs.statSync(inputPath).size; } catch (_) {}
        r.sourceSize = srcSize;
        // 记录转码样本（片长 / 实际耗时），供动态耗时预估模型滚动学习
        recordHistorySample(segDur, (Date.now() - t0) / 1000);
        // GIF 成品后置 gifsicle -O3 瘦身；开关关闭 / 二进制缺失 / 快速档 / 失败均回退保留 FFmpeg 成品
        if (ext === "gif" && payload.optimizeGif !== false && !payload.skipPostOptimize) {
          return postOptimizeGif(outputPath, payload).then(function (ns) {
            if (ns != null) r.size = ns;
            resolve(r);
          });
        }
        resolve(r);
      }, reject);
    });
    }

    // 源文件存在性：先同步检查；文件可能刚解锁 / 路径瞬时占用，短暂重试一次后再判定失效
    if (fs.existsSync(inputPath)) {
      proceed();
    } else {
      setTimeout(function () {
        if (fs.existsSync(inputPath)) proceed();
        else reject(new Error("找不到源文件：" + path.basename(inputPath) + "（文件可能已被移动、删除或改名，请重新导入）"));
      }, 300);
    }
  });
}

function createWindow() {
  var winOpts = {
    width: 1280,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#10140c",
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, "preload.js")
    }
  };
  var iconPath = path.join(__dirname, "build", "icon.png");
  if (fs.existsSync(iconPath)) winOpts.icon = iconPath;
  var win = new BrowserWindow(winOpts);
  Menu.setApplicationMenu(null);
  win.webContents.on("did-finish-load", function () {
    console.log("[app] page loaded");
    win.webContents.executeJavaScript("!!window.api").then(function (v) {
      console.log("[app] api exposed:", v);
    });
  });
  win.webContents.on("did-fail-load", function (_e, code, desc) { console.error("[app] load failed", code, desc); });
  win.loadFile(path.join(__dirname, "app", "index.html"));
}

/* 最近使用文件（最多 12 条，去重置顶） */
function pushRecent(list) {
  if (!list || !list.length) return;
  var cur = loadSettings().recentFiles || [];
  list.forEach(function (f) {
    cur = cur.filter(function (x) { return x.path !== f.path; });
    cur.unshift({ path: f.path, name: f.name, time: Date.now() });
  });
  saveSettings({ recentFiles: cur.slice(0, 12) });
}

ipcMain.handle("pick-file", function () {
  var lastDir = (loadSettings().lastDir) || undefined;
  return dialog.showOpenDialog({
    defaultPath: lastDir,
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "视频 / 动图", extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v", "flv", "wmv", "ts", "gif", "apng", "webp", "png"] }
    ]
  }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    var list = res.filePaths.map(function (p) { return { path: p, name: path.basename(p) }; });
    saveSettings({ lastDir: path.dirname(res.filePaths[0]) });
    pushRecent(list);
    return list;
  });
});

/* 递归收集目录内视频文件，按文件名自然排序，去重 */
function collectVideos(dir, out) {
  out = out || [];
  var entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  entries.forEach(function (en) {
    var full = path.join(dir, en.name);
    try {
      if (en.isDirectory()) collectVideos(full, out);
      else if (isVideoFile(en.name) || /\.(gif|apng|webp)$/i.test(en.name)) {
        if (out.indexOf(full) < 0) out.push(full);
      }
    } catch (e) {}
  });
  return out;
}

/* 选择文件夹整包导入：递归收集视频，按文件名排序入队 */
ipcMain.handle("pick-folder", function () {
  var lastDir = (loadSettings().lastDir) || undefined;
  return dialog.showOpenDialog({
    defaultPath: lastDir,
    properties: ["openDirectory"]
  }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    var dir = res.filePaths[0];
    var files = collectVideos(dir).sort(function (a, b) {
      return path.basename(a).localeCompare(path.basename(b), "zh-Hans-CN", { numeric: true });
    });
    saveSettings({ lastDir: dir });
    var list = files.map(function (p) { return { path: p, name: path.basename(p) }; });
    pushRecent(list);
    return list;
  });
});

ipcMain.handle("list-recent", function () {
  return (loadSettings().recentFiles || []).map(function (f) {
    var exists = false;
    try { exists = fs.existsSync(f.path); } catch (e) {}
    return { path: f.path, name: f.name, time: f.time, exists: exists };
  });
});
ipcMain.handle("record-recent", function (_e, f) {
  if (f && f.path) pushRecent([{ path: f.path, name: f.name || path.basename(f.path) }]);
  return loadSettings().recentFiles || [];
});

ipcMain.handle("convert", function (event, payload) {
  return convert(payload, event.sender);
});

ipcMain.handle("cancel", function () {
  activeProcs.forEach(function (proc) { try { proc.kill(); } catch (e) {} });
  return true;
});

ipcMain.handle("save-file", function (_e, data) {
  var lastDir = (loadSettings().lastDir) || undefined;
  return dialog.showSaveDialog({ defaultPath: path.join(lastDir || "", data.defaultName) }).then(function (res) {
    if (res.canceled || !res.filePath) return false;
    fs.copyFileSync(data.srcPath, res.filePath);
    saveSettings({ lastDir: path.dirname(res.filePath) });
    return true;
  });
});

ipcMain.handle("app-info", function () {
  return {
    version: APP_VERSION,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node,
    ffmpeg: "内置 FFmpeg 静态包"
  };
});

/* 打开输出所在文件夹（文件则定位到其父目录） */
ipcMain.handle("open-path", function (_e, p) {
  if (!p) return { ok: false };
  try {
    var target = fs.existsSync(p)
      ? (fs.statSync(p).isDirectory() ? p : path.dirname(p))
      : p;
    shell.openPath(target);
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e) }; }
});

/* 选择输出目录并记为上次目录 */
ipcMain.handle("pick-output-dir", function () {
  return dialog.showOpenDialog({
    properties: ["openDirectory"],
    defaultPath: loadSettings().lastDir || undefined
  }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    var d = res.filePaths[0];
    saveSettings({ lastDir: d });
    return { dir: d };
  });
});

/* 通用应用设置：并发路数、完成通知 / 提示音 / 自动打开目录 */
ipcMain.handle("get-app-settings", function () {
  var s = loadSettings();
  return {
    maxConcurrent: parseInt(s.maxConcurrent, 10) || 0,
    cpuCores: cpuCores(),
    notifyOnDone: s.notifyOnDone !== false,
    notifySound: s.notifySound !== false,
    openDirOnDone: !!s.openDirOnDone,
    hwaccelMode: s.hwaccelMode || "auto",
    keepTemp: !!s.keepTemp,
    archiveMode: s.archiveMode || "flat",
    conflictPolicy: s.conflictPolicy || "rename",
    processPriority: s.processPriority || "normal"
  };
});
ipcMain.handle("save-app-settings", function (_e, cfg) {
  cfg = cfg || {};
  var patch = {};
  if (cfg.maxConcurrent != null) patch.maxConcurrent = clamp(parseInt(cfg.maxConcurrent, 10) || cpuCores(), 1, 8);
  if (cfg.notifyOnDone != null) patch.notifyOnDone = !!cfg.notifyOnDone;
  if (cfg.notifySound != null) patch.notifySound = !!cfg.notifySound;
  if (cfg.openDirOnDone != null) patch.openDirOnDone = !!cfg.openDirOnDone;
  if (cfg.hwaccelMode != null && ["auto", "soft", "direct"].indexOf(cfg.hwaccelMode) >= 0) patch.hwaccelMode = cfg.hwaccelMode;
  if (cfg.keepTemp != null) patch.keepTemp = !!cfg.keepTemp;
  var arch = ["flat","by-date","by-name","by-format","by-date-name"].indexOf(cfg.archiveMode) >= 0 ? cfg.archiveMode : "flat";
  patch.archiveMode = arch;
  if (cfg.conflictPolicy != null && ["overwrite", "skip", "rename"].indexOf(cfg.conflictPolicy) >= 0) patch.conflictPolicy = cfg.conflictPolicy;
  if (cfg.processPriority != null && ["low", "normal", "high"].indexOf(cfg.processPriority) >= 0) patch.processPriority = cfg.processPriority;
  saveSettings(patch);
  return loadSettings();
});

/* 桌面通知（批量完成 / 失败提醒）；不可用时静默降级 */
ipcMain.handle("notify", function (_e, data) {
  try {
    if (!Notification.isSupported()) return { ok: false, reason: "当前系统不支持桌面通知" };
    var n = new Notification({ title: (data && data.title) || "MP4ToGIF", body: (data && data.body) || "", silent: !(data && data.sound !== false) });
    n.show();
    return { ok: true };
  } catch (e) { return { ok: false, reason: String(e) }; }
});

/* 清理更新缓存与中间临时目录，返回释放字节数 */
ipcMain.handle("clear-cache", function () {
  var freed = 0;
  function sizeOf(p) { try { return fs.statSync(p).size; } catch (e) { return 0; } }
  // 1) updates 目录内残留分片与半成品安装包
  try {
    var ud = updatesDir();
    fs.readdirSync(ud).forEach(function (f) {
      var full = path.join(ud, f);
      try {
        if (/\.part\d*$/.test(f) || /\.(zip|exe)$/i.test(f)) { freed += sizeOf(full); fs.rmSync(full, { recursive: true, force: true }); }
      } catch (e) {}
    });
  } catch (e) {}
  // 2) 系统临时目录内本应用中间目录
  try {
    var tmp = os.tmpdir();
    fs.readdirSync(tmp).forEach(function (f) {
      if (/^mp4gif(-web|-course|-)?-/.test(f)) {
        var full = path.join(tmp, f);
        try {
          var st = fs.statSync(full);
          if (st.isDirectory()) {
            freed += dirSize(full);
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch (e) {}
      }
    });
  } catch (e) {}
  // 3) 解压导入与剪贴板落盘的临时文件
  ["imports", "clipboard"].forEach(function (sub) {
    try {
      var d = path.join(app.getPath("userData"), sub);
      if (fs.existsSync(d)) {
        fs.readdirSync(d).forEach(function (f) {
          var full = path.join(d, f);
          try { freed += dirSize(full); fs.rmSync(full, { recursive: true, force: true }); } catch (e) {}
        });
      }
    } catch (e) {}
  });
  return { freed: freed };
});

/* 常用输出目录收藏（最多 12 条） */
ipcMain.handle("list-fav-dirs", function () { return loadSettings().favDirs || []; });
ipcMain.handle("add-fav-dir", function (_e, dir) {
  if (!dir) return loadSettings().favDirs || [];
  var list = loadSettings().favDirs || [];
  if (list.indexOf(dir) < 0) list.push(dir);
  saveSettings({ favDirs: list.slice(-12) });
  return list;
});
ipcMain.handle("remove-fav-dir", function (_e, dir) {
  var list = (loadSettings().favDirs || []).filter(function (d) { return d !== dir; });
  saveSettings({ favDirs: list });
  return list;
});

/* 导出文本（错误日志 / 参数配置） */
ipcMain.handle("save-text", function (_e, data) {
  var lastDir = (loadSettings().lastDir) || undefined;
  return dialog.showSaveDialog({
    defaultPath: path.join(lastDir || "", data.defaultName || "log.txt"),
    filters: [{ name: "文本", extensions: ["txt"] }]
  }).then(function (res) {
    if (res.canceled || !res.filePath) return false;
    fs.writeFileSync(res.filePath, data.content || "", "utf8");
    saveSettings({ lastDir: path.dirname(res.filePath) });
    return true;
  });
});

/* 文件指纹（大小 + 首尾各 64KB 哈希）：入队去重用，避免整文件读入内存 */
function fileFingerprint(p) {
  try {
    var st = fs.statSync(p);
    var h = crypto.createHash("sha256");
    var fd = fs.openSync(p, "r");
    var headLen = Math.min(65536, st.size);
    var head = Buffer.alloc(headLen);
    fs.readSync(fd, head, 0, headLen, 0);
    h.update(head);
    if (st.size > 65536) {
      var tail = Buffer.alloc(65536);
      fs.readSync(fd, tail, 0, 65536, st.size - 65536);
      h.update(tail);
    }
    fs.closeSync(fd);
    h.update(String(st.size));
    return h.digest("hex").slice(0, 16);
  } catch (e) { return null; }
}
ipcMain.handle("file-fingerprints", function (_e, paths) {
  var list = Array.isArray(paths) ? paths : [];
  var out = {};
  list.forEach(function (p) { out[p] = fileFingerprint(p); });
  return out;
});

/* 运行 / 崩溃日志落盘：追加到 userData/logs/app.log，超出上限仅保留尾部 */
ipcMain.handle("write-log", function (_e, data) {
  try {
    var dir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(dir, { recursive: true });
    var lf = path.join(dir, "app.log");
    var entry = "[" + new Date().toLocaleString() + "] " + String((data && data.line) || "") + "\n";
    var cur = "";
    try { cur = fs.readFileSync(lf, "utf8"); } catch (e) {}
    cur += entry;
    if (cur.length > 64000) cur = cur.slice(cur.length - 32000);
    fs.writeFileSync(lf, cur, "utf8");
    return { ok: true, path: lf };
  } catch (e) { return { ok: false, error: String(e) }; }
});

/* 动图格式互转：GIF ↔ APNG ↔ 动画 WebP，读取已有动图直接转目标格式，复用成品校验 */
ipcMain.handle("convert-anim", function (_e, data) {
  return new Promise(function (resolve, reject) {
    var input = data && data.inputPath;
    var outFmt = data && data.format;
    if (!input || !fs.existsSync(input)) return reject(new Error("找不到源文件"));
    if (["gif", "apng", "webp"].indexOf(outFmt) < 0) return reject(new Error("不支持的目标格式"));
    var ext = outFmt;
    var prefDir = (data && data.outDir) || loadSettings().lastDir;
    var outDir = writableDir(prefDir) ? prefDir : defaultOutputDir();
    if (outDir.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir);
    var outPath = path.join(outDir, safeBaseName(path.basename(input)) + "." + ext);
    var args = ["-y", "-hide_banner", "-nostats", "-i", input];
    if (outFmt === "gif") {
      args.push("-loop", "0", "-gifflags", "transdiff");
    } else if (outFmt === "apng") {
      args.push("-plays", "0");
    } else {
      args.push("-loop", "0", "-q:v", "75", "-speed", "4", "-preset", "picture");
    }
    args.push(outPath);
    var proc;
    try { proc = spawn(ffmpegBin(), args, { windowsHide: true }); }
    catch (e) { return reject(new Error("无法启动 FFmpeg：" + e.message)); }
    activeProcs.add(proc);
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); if (stderr.length > 16000) stderr = stderr.slice(-12000); });
    proc.on("error", function (err) { activeProcs.delete(proc); reject(new Error("无法启动 FFmpeg：" + err.message)); });
    proc.on("close", function (code) {
      activeProcs.delete(proc);
      if (code === 0 && fs.existsSync(outPath)) {
        probeOutput(outPath).then(function (chk) {
          if (chk.ok) resolve({ outputPath: outPath, size: chk.size, format: ext, dim: { w: chk.w, h: chk.h } });
          else reject(new Error("互转成品校验失败：未检测到有效视频流"));
        });
      } else {
        cleanupPartial(outDir, outPath, null);
        reject(new Error(classifyError(stderr, code, null, null)));
      }
    });
  });
});

/* GIF / APNG / WebP 成品反向导出为现代视频（MP4 / WebM），体积通常小一个量级 */
ipcMain.handle("reverse-export", function (_e, data) {
  return new Promise(function (resolve, reject) {
    var input = data && data.inputPath;
    if (!input || !fs.existsSync(input)) return reject(new Error("找不到源文件"));
    var ext = data.format === "webm" ? "webm" : "mp4";
    var outDir = writableDir(data.outDir) ? data.outDir : defaultOutputDir();
    if (outDir.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir);
    var outPath = path.join(outDir, safeBaseName(path.basename(input)) + "." + ext);
    var args = ["-y", "-hide_banner", "-nostats", "-i", input];
    // yuv420p 需偶数尺寸，统一缩放取偶；WebM 走 VP9
    if (ext === "mp4") {
      args.push("-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-crf", "20", "-preset", "medium", "-movflags", "+faststart");
    } else {
      args.push("-c:v", "libvpx-vp9", "-b:v", "1M");
    }
    args.push(outPath);
    var proc;
    try { proc = spawn(ffmpegBin(), args, { windowsHide: true }); }
    catch (e) { return reject(new Error("无法启动 FFmpeg：" + e.message)); }
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function (err) { reject(new Error("无法启动 FFmpeg：" + err.message)); });
    proc.on("close", function (code) {
      if (code === 0 && fs.existsSync(outPath)) {
        probeOutput(outPath).then(function (chk) {
          if (chk.ok) resolve({ outputPath: outPath, size: chk.size, format: ext, dim: { w: chk.w, h: chk.h } });
          else reject(new Error("反向导出成品校验失败：未检测到有效视频流"));
        });
      } else {
        cleanupPartial(outDir, outPath, null);
        reject(new Error(classifyError(stderr, code, null, null)));
      }
    });
  });
});

/* ===== 管线增量：音轨提取 / 场景检测分段 / 多片段导出 / 图片水印 ===== */

/* 水印 / 字幕可选扩展名白名单，避免把任意可执行文件路径带进滤镜 */
function safeOverlayFile(p, exts) {
  if (!p || !fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
  var ext = path.extname(p).toLowerCase();
  return exts.indexOf(ext) >= 0 ? p : null;
}

ipcMain.handle("pick-logo-image", function () {
  var lastDir = loadSettings().lastDir || undefined;
  return dialog.showOpenDialog({
    defaultPath: lastDir,
    properties: ["openFile"],
    filters: [{ name: "图片水印", extensions: ["png", "jpg", "jpeg", "bmp", "webp"] }]
  }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    var p = res.filePaths[0];
    saveSettings({ lastDir: path.dirname(p) });
    return { path: p, name: path.basename(p) };
  });
});

ipcMain.handle("pick-subtitle-file", function () {
  var lastDir = loadSettings().lastDir || undefined;
  return dialog.showOpenDialog({
    defaultPath: lastDir,
    properties: ["openFile"],
    filters: [{ name: "字幕", extensions: ["srt", "ass"] }]
  }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    var p = res.filePaths[0];
    saveSettings({ lastDir: path.dirname(p) });
    return { path: p, name: path.basename(p) };
  });
});

/* 队列总量磁盘预检：汇总整队预估体积，对照输出目录剩余空间；返回是否足够与缺口字节 */
ipcMain.handle("check-disk-space", function (_e, data) {
  var dir = writableDir(data && data.dir) ? data.dir : (loadSettings().lastDir || os.tmpdir());
  var need = Math.max(0, parseInt(data && data.estimatedBytes, 10) || 0);
  var free = freeDiskBytes(dir);
  var enough = !isFinite(free) || free >= need + 50 * 1024 * 1024;
  return { dir: dir, free: free, need: need, enough: enough, gap: isFinite(free) ? Math.max(0, need - free) : 0 };
});

/* 当前内存水位与并发档位，供前端状态栏展示 */
ipcMain.handle("system-pressure", function () {
  var mem = memoryPressure();
  return { mem: mem, maxConcurrent: maxConcurrent(), cpuCores: cpuCores() };
});

/* 元数据持久化缓存：按文件指纹存 w/h/dur/codec，附带 size+mtime 校验；文件变更即失效。
   缓存落 userData/cache/meta.json，条目超 500 按更新时间滚动淘汰。 */
function metaCachePath() { return path.join(app.getPath("userData"), "cache", "meta.json"); }
function loadMetaCache() { try { return JSON.parse(fs.readFileSync(metaCachePath(), "utf8")); } catch (e) { return {}; } }
function saveMetaCache(c) {
  try {
    fs.mkdirSync(path.dirname(metaCachePath()), { recursive: true });
    fs.writeFileSync(metaCachePath(), JSON.stringify(c).slice(0, 240000));
  } catch (e) {}
}
function statSignature(p) {
  try {
    var st = fs.statSync(p);
    return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch (e) { return null; }
}
ipcMain.handle("meta-cache-get", function (_e, paths) {
  var list = Array.isArray(paths) ? paths : [];
  var cache = loadMetaCache();
  var out = {};
  list.forEach(function (p) {
    var fp = fileFingerprint(p);
    if (!fp || !cache[fp]) return;
    var entry = cache[fp];
    var sig = statSignature(p);
    if (!sig || entry.size !== sig.size || entry.mtimeMs !== sig.mtimeMs) return;
    out[p] = entry.meta;
  });
  return out;
});
ipcMain.handle("meta-cache-set", function (_e, entries) {
  var list = Array.isArray(entries) ? entries : [];
  var cache = loadMetaCache();
  var now = Date.now();
  list.forEach(function (en) {
    if (!en || !en.path) return;
    var fp = fileFingerprint(en.path);
    var sig = statSignature(en.path);
    if (!fp || !sig) return;
    cache[fp] = { size: sig.size, mtimeMs: sig.mtimeMs, updatedAt: now, meta: en.meta || {} };
  });
  var keys = Object.keys(cache);
  if (keys.length > 500) {
    keys.sort(function (a, b) { return (cache[a].updatedAt || 0) - (cache[b].updatedAt || 0); });
    keys.slice(0, keys.length - 500).forEach(function (k) { delete cache[k]; });
  }
  saveMetaCache(cache);
  return { ok: true };
});

/* 音轨单独提取：-vn 仅保留音频流；无对应音频流明确报错，不产出空壳 */
ipcMain.handle("extract-audio", function (_e, data) {
  return new Promise(function (resolve, reject) {
    var inputPath = data && data.inputPath;
    if (!inputPath || !fs.existsSync(inputPath)) return reject(new Error("找不到源文件"));
    var fmt = data && data.format === "aac" ? "aac" : "mp3";
    var outDir = writableDir(data && data.outDir) ? data.outDir : defaultOutputDir();
    if (outDir.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir);
    var outPath = path.join(outDir, safeBaseName(path.basename(inputPath, path.extname(inputPath))) + "." + fmt);

    probeHasAudio(inputPath).then(function (hasAudio) {
      if (!hasAudio) return reject(new Error("该文件没有音轨，无法提取音频"));
      var args = ["-y", "-hide_banner", "-nostats", "-i", inputPath, "-vn"];
      if (fmt === "mp3") args.push("-c:a", "libmp3lame", "-q:a", "4");
      else args.push("-c:a", "aac", "-b:a", "192k");
      args.push(outPath);
      var proc;
      try { proc = spawn(ffmpegBin(), args, { windowsHide: true }); }
      catch (e) { return reject(new Error("无法启动 FFmpeg：" + e.message)); }
      applyProcessPriority(proc);
      activeProcs.add(proc);
      var stderr = "";
      proc.stderr.on("data", function (d) { stderr += d.toString(); });
      proc.on("error", function (err) { activeProcs.delete(proc); reject(new Error("无法启动 FFmpeg：" + err.message)); });
      proc.on("close", function (code) {
        activeProcs.delete(proc);
        if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size >= 64) {
          resolve({ outputPath: outPath, size: fs.statSync(outPath).size, format: fmt });
        } else {
          try { fs.rmSync(outPath, { force: true }); } catch (e) {}
          reject(new Error(classifyError(stderr, code, null, null)));
        }
      });
    });
  });
});

/* 场景检测：select=gt(scene,阈值) 抓切换帧，showinfo 回传 pts_time；解析为场景点与片段列表 */
ipcMain.handle("probe-scenes", function (_e, data) {
  return new Promise(function (resolve, reject) {
    var inputPath = data && data.inputPath;
    if (!inputPath || !fs.existsSync(inputPath)) return reject(new Error("找不到源文件"));
    var threshold = clamp(parseFloat(data && data.threshold), 0, 1);
    if (!isFinite(threshold) || threshold <= 0) threshold = 0.35;
    var minDur = clamp(parseFloat(data && data.minDur) || 1, 0.2, 60);

    probeOutput(inputPath).then(function (probe) {
      if (!probe.ok) return reject(new Error("文件损坏或不是有效的视频文件"));
      var duration = probe.duration || 0;
      var vf = "select=gt(scene\\," + threshold.toFixed(3) + "),showinfo";
      var proc;
      try { proc = spawn(ffmpegBin(), ["-hide_banner", "-i", inputPath, "-vf", vf, "-f", "null", "-"], { windowsHide: true }); }
      catch (e) { return reject(new Error("无法启动 FFmpeg：" + e.message)); }
      var stderr = "";
      proc.stderr.on("data", function (d) { stderr += d.toString(); });
      proc.on("error", function () { reject(new Error("场景检测启动失败")); });
      proc.on("close", function () {
        var scenes = parseScenePoints(stderr);
        var segments = buildSegments(duration, scenes, minDur);
        resolve({ duration: duration, scenes: scenes, segments: segments });
      });
      setTimeout(function () { try { proc.kill(); } catch (e) {} reject(new Error("场景检测超时")); }, 15000);
    });
  });
});

/* 多片段导出：mode=split 逐段出多个成品；mode=merge 先分段编码再 concat 合并为一个成品。
   单段失败不阻塞其余段；任一段失败时 merge 不进入合并阶段并返回失败清单。 */
ipcMain.handle("export-segments", function (event, data) {
  return new Promise(function (resolve, reject) {
    var inputPath = data && data.inputPath;
    if (!inputPath || !fs.existsSync(inputPath)) return reject(new Error("找不到源文件"));
    var segments = Array.isArray(data && data.segments) ? data.segments : [];
    segments = segments.filter(function (s) { return s && s.end > s.start + 0.05; });
    if (!segments.length) return reject(new Error("没有可用的片段，请先检测场景或手动添加片段"));
    var baseName = safeBaseName((data && data.name) || path.basename(inputPath));
    var outDir0 = writableDir(data && data.outDir) ? data.outDir : defaultOutputDir();
    if (outDir0.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir0);
    var outDir = path.join(outDir0, baseName + "_片段导出");
    try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}
    var sender = event.sender;
    var mode = (data && data.mode) === "merge" ? "merge" : "split";
    var fmt = data && data.format === "apng" ? "apng" : data && data.format === "webp" ? "webp" : "gif";
    var g = (data && data.gifOpts) || {};

    probeOutput(inputPath).then(function (probe) {
      if (!probe.ok) return reject(new Error("文件损坏或不是有效的视频文件"));
      var srcW = probe.w || 0, srcH = probe.h || 0;

      function basePayload(start, end) {
        return {
          format: fmt, start: start, end: end, duration: end - start,
          srcW: srcW, srcH: srcH,
          fps: clamp(parseInt(g.fps, 10) || 10, 1, 30),
          colorCount: clamp(parseInt(g.colorCount, 10) || 128, 2, 256),
          width: g.width || srcW, height: g.height || srcH,
          sizeMode: g.width ? "custom" : "fit", scale: 1,
          repeat: 0, noiseQuality: 60, estimateBytes: 0,
          brightness: 100, contrast: 100, saturation: 100, gamma: 100,
          contentType: "photo", style: g.style || "none"
        };
      }

      var results = [];
      function encodeOne(idx, seg) {
        var dur = seg.end - seg.start;
        var pad = String(idx + 1).padStart(2, "0");
        var payload = basePayload(seg.start, seg.end);
        normalizeQuality(payload);
        applySpeedProfile(payload, payload.duration);
        var segPath = path.join(outDir, baseName + "-seg" + pad + "." + fmt);
        sender.send("segment-progress", { index: idx + 1, total: segments.length, start: seg.start, dur: dur, ratio: idx / segments.length });
        return acquireSlot().then(function () {
          return runFfmpeg(buildArgs(payload, inputPath, segPath, { ss: seg.start, dur: dur, direct: false, noHwaccel: true }), segPath, dur, sender);
        }).then(function (r) {
          releaseSlot();
          results.push({ index: idx + 1, start: seg.start, end: seg.end, duration: dur, outputPath: segPath, size: r.size, status: "ok", note: "" });
        }).catch(function (fail) {
          releaseSlot();
          try { fs.rmSync(segPath, { force: true }); } catch (e) {}
          results.push({ index: idx + 1, start: seg.start, end: seg.end, duration: dur, outputPath: null, size: 0, status: "error", note: classifyError(fail.stderr, fail.code, fail.spawnErr, null) });
        });
      }

      var chain = Promise.resolve();
      segments.forEach(function (seg, i) { chain = chain.then(function () { return encodeOne(i, seg); }); });

      chain.then(function () {
        var ok = results.filter(function (r) { return r.status === "ok"; });
        var totalDur = results.reduce(function (a, r) { return a + r.duration; }, 0);
        if (mode !== "merge") {
          return resolve({ mode: "split", outDir: outDir, total: results.length, okCount: ok.length, failCount: results.length - ok.length, segments: results });
        }
        if (!ok.length) return resolve({ mode: "merge", outDir: outDir, total: results.length, okCount: 0, failCount: results.length, segments: results, merged: null });
        // merge：以各段为输入做 concat filter 拼接为单个成品
        var mergedPath = path.join(outDir, baseName + "-合并." + fmt);
        var concatArgs = ["-y", "-hide_banner", "-nostats"];
        ok.forEach(function (r) { concatArgs.push("-i", r.outputPath); });
        var inputs = ok.map(function (_, i) { return "[" + i + ":v]"; }).join("");
        concatArgs.push("-filter_complex", inputs + "concat=n=" + ok.length + ":v=1[v]", "-map", "[v]", mergedPath);
        return runFfmpeg(concatArgs, mergedPath, totalDur, sender).then(function (r) {
          resolve({ mode: "merge", outDir: outDir, total: results.length, okCount: ok.length, failCount: results.length - ok.length, segments: results, merged: { outputPath: mergedPath, size: r.size } });
        }).catch(function (fail) {
          try { fs.rmSync(mergedPath, { force: true }); } catch (e) {}
          resolve({ mode: "merge", outDir: outDir, total: results.length, okCount: ok.length, failCount: results.length - ok.length, segments: results, merged: null, note: "合并失败：" + classifyError(fail.stderr, fail.code, fail.spawnErr, null) });
        });
      });
    });
  });
});

/* ===== #64 压缩包解压导入 / #65 图片序列合成 / #73 拆帧导出 / #59 剪贴板载入 ===== */

function naturalName(a, b) {
  return path.basename(a).localeCompare(path.basename(b), "zh-Hans-CN", { numeric: true });
}

/* 选择图片序列所在目录（#65 图片序列合成入口） */
ipcMain.handle("pick-images-dir", function () {
  var lastDir = loadSettings().lastDir || undefined;
  return dialog.showOpenDialog({ defaultPath: lastDir, properties: ["openDirectory"] }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    return { dir: res.filePaths[0] };
  });
});

/* #64 选择 ZIP 解压到 userData/imports，回收其中视频与图片序列供入队 */
ipcMain.handle("import-zip", function () {
  var lastDir = loadSettings().lastDir || undefined;
  return dialog.showOpenDialog({
    defaultPath: lastDir, properties: ["openFile"],
    filters: [{ name: "压缩包", extensions: ["zip"] }]
  }).then(function (res) {
    if (res.canceled || !res.filePaths.length) return null;
    var zipPath = res.filePaths[0];
    var workDir = path.join(app.getPath("userData"), "imports", Date.now() + "-" + safeBaseName(path.basename(zipPath, ".zip")));
    fs.mkdirSync(workDir, { recursive: true });
    var extracted;
    try { extracted = ziputil.unzipArchive(zipPath, workDir); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    var videos = extracted.filter(isVideoFile).sort(naturalName);
    var images = extracted.filter(isImageFile).sort(naturalName);
    var seq = images.length >= 2 ? detectImageSequence(images.map(function (p) { return path.basename(p); })) : null;
    return {
      ok: true, dir: workDir,
      files: videos.map(function (p) { return { path: p, name: path.basename(p) }; }),
      images: images.map(function (p) { return { path: p, name: path.basename(p) }; }),
      sequence: seq ? { dir: path.dirname(images[0]), pattern: seq.pattern, start: seq.start, count: seq.count } : null
    };
  });
});

/* #65 连续序号图片序列合成 GIF / APNG / 动画 WebP */
ipcMain.handle("images-to-gif", function (_e, data) {
  return new Promise(function (resolve, reject) {
    data = data || {};
    var fps = clamp(parseInt(data.fps, 10) || 12, 1, 30);
    var outFmt = data.format === "apng" ? "apng" : data.format === "webp" ? "webp" : "gif";
    var names;
    if (Array.isArray(data.files) && data.files.length) names = data.files.map(function (f) { return typeof f === "string" ? f : f.path; });
    else if (data.dir) { try { names = fs.readdirSync(data.dir).filter(isImageFile); } catch (e) { names = []; } }
    else names = [];
    var seq = detectImageSequence(names);
    if (!seq) return reject(new Error("未识别到连续序号图片序列（如 frame_001.png、frame_002.png …）"));
    var dir = data.dir || path.dirname(names[0]);
    var prefDir = data.outDir || loadSettings().lastDir;
    var outDir = writableDir(prefDir) ? prefDir : defaultOutputDir();
    if (outDir.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir);
    var outputPath = resolveConflictPath(outDir, data.name || "sequence", outFmt, data.conflictPolicy || loadSettings().conflictPolicy || "rename");
    if (!outputPath) return reject(new Error("输出文件已存在，按跳过策略未重转"));
    var pattern = path.join(dir, seq.pattern);
    var args = ["-y", "-hide_banner", "-nostats", "-framerate", String(fps), "-start_number", String(seq.start), "-i", pattern];
    if (outFmt === "apng") args.push("-plays", "0");
    else if (outFmt === "webp") args.push("-loop", "0", "-q:v", "75", "-speed", "4", "-preset", "picture");
    else args.push("-loop", "0", "-gifflags", "transdiff");
    args.push(outputPath);

    var proc;
    try { proc = spawn(ffmpegBin(), args, { windowsHide: true }); }
    catch (e) { return reject(new Error("无法启动 FFmpeg：" + e.message)); }
    applyProcessPriority(proc);
    activeProcs.add(proc);
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); if (stderr.length > 16000) stderr = stderr.slice(-12000); });
    proc.on("error", function (err) { activeProcs.delete(proc); reject(new Error("无法启动 FFmpeg：" + err.message)); });
    proc.on("close", function (code) {
      activeProcs.delete(proc);
      if (code === 0 && fs.existsSync(outputPath)) {
        probeOutput(outputPath).then(function (chk) {
          if (chk.ok) resolve({ outputPath: outputPath, size: chk.size, format: outFmt, dim: { w: chk.w, h: chk.h }, frames: seq.count });
          else reject(new Error("序列合成成品校验失败：未检测到有效视频流"));
        });
      } else { cleanupPartial(outDir, outputPath, null); reject(new Error(classifyError(stderr, code, null, null))); }
    });
  });
});

/* #73 源片 / 成品拆帧导出 PNG 序列，可选打包为 ZIP */
ipcMain.handle("extract-frames", function (_e, data) {
  return new Promise(function (resolve, reject) {
    data = data || {};
    var input = data.inputPath;
    if (!input || !fs.existsSync(input)) return reject(new Error("找不到源文件"));
    var base = safeBaseName(data.name || path.basename(input));
    var prefDir = data.outDir || loadSettings().lastDir;
    var parent = writableDir(prefDir) ? prefDir : defaultOutputDir();
    var outDir = path.join(parent, base + "-frames");
    fs.mkdirSync(outDir, { recursive: true });
    var pattern = path.join(outDir, "frame_%04d.png");
    var args = ["-y", "-hide_banner", "-nostats", "-i", input, "-vsync", "0", pattern];
    var proc;
    try { proc = spawn(ffmpegBin(), args, { windowsHide: true }); }
    catch (e) { return reject(new Error("无法启动 FFmpeg：" + e.message)); }
    applyProcessPriority(proc);
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function (err) { reject(new Error("无法启动 FFmpeg：" + err.message)); });
    proc.on("close", function (code) {
      if (code !== 0) return reject(new Error(classifyError(stderr, code, null, null)));
      var frames = fs.readdirSync(outDir).filter(isImageFile).sort(naturalName);
      var zipPath = null;
      if (data.packZip && frames.length) {
        var files = frames.map(function (n) { return { abs: path.join(outDir, n), rel: n }; });
        zipPath = path.join(path.dirname(outDir), base + "-frames.zip");
        try { ziputil.zipFiles(files, zipPath); } catch (e) { zipPath = null; }
      }
      resolve({ dir: outDir, frames: frames.length, zipPath: zipPath });
    });
  });
});

/* #59 剪贴板直接载入：文本路径列表 + 剪贴板图片落临时 PNG */
ipcMain.handle("read-clipboard", function () {
  var files = [], seen = {};
  function push(p) {
    p = (p || "").trim();
    if (!p || seen[p]) return;
    try { if (fs.existsSync(p)) { seen[p] = 1; files.push({ path: p, name: path.basename(p) }); } } catch (e) {}
  }
  var text = clipboard.readText() || "";
  text.split(/[\r\n;]+/).forEach(function (s) { push(s.replace(/^["']|["']$/g, "")); });
  try {
    var img = clipboard.readImage();
    if (img && !img.isEmpty()) {
      var dir = path.join(app.getPath("userData"), "clipboard");
      fs.mkdirSync(dir, { recursive: true });
      var p = path.join(dir, "clip-" + Date.now() + ".png");
      fs.writeFileSync(p, img.toPNG());
      files.push({ path: p, name: path.basename(p) });
    }
  } catch (e) {}
  return { files: files };
});

/* 网页下载错误分类：登录/会员、不支持站点、403/404、网络等给出可操作提示 */
function classifyWebError(stderr, code) {
  var tail = (stderr || "").split(/\r?\n/).slice(-12).join("\n");
  if (/login|sign in|cookies|member|付费|会员|登录|age.?restrict/i.test(tail))
    return "该内容需要登录 / 会员或 cookie，当前无法直接下载：" + tail;
  if (/Unsupported URL|not supported|no supported/i.test(tail))
    return "暂不支持该站点链接：" + tail;
  if (/HTTP Error 403|Forbidden|401/i.test(tail))
    return "访问被拒绝（403/401），可能需要登录或受地区限制：" + tail;
  if (/HTTP Error 404|not found/i.test(tail))
    return "视频不存在或链接已失效：" + tail;
  if (/network|timeout|timed out|Connection|resolve/i.test(tail))
    return "网络连接失败，请稍后重试：" + tail;
  return "网页视频下载失败（退出码 " + code + "）：" + tail;
}

/* 网页视频提取：yt-dlp 解析元数据并下载到本地，供后续转换链路使用。
   入参：{ url, outDir? }；返回 { outputPath, size, title, duration, dim, sourceUrl }。 */
ipcMain.handle("fetch-web-video", function (event, data) {
  return new Promise(function (resolve, reject) {
    var url = ((data && data.url) || "").trim();
    if (!/^https?:\/\//i.test(url)) return reject(new Error("请输入有效的网页或视频链接（http/https）"));

    var bin = ytdlpBin();
    var outDir = writableDir(data.outDir) ? data.outDir : fs.mkdtempSync(path.join(os.tmpdir(), "mp4gif-web-"));
    if (outDir.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir);
    var sender = event.sender;
    var existing = new Set(fs.existsSync(outDir) ? fs.readdirSync(outDir) : []);
    var meta = { title: "", duration: 0, width: 0, height: 0 };

    function fail(msg) { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {} reject(new Error(msg)); }

    // 1) 解析元数据（不下载）；解析失败不阻断后续下载，仅元数据留空
    var probeArgs = ["--no-playlist", "--skip-download", "--dump-json", "--ffmpeg-location", ffmpegDir(), url];
    var probeProc;
    try { probeProc = spawn(bin, probeArgs, { windowsHide: true }); }
    catch (e) { startDownload(); return; }
    var probeOut = "", probeErr = "";
    probeProc.stdout.on("data", function (d) { probeOut += d.toString(); });
    probeProc.stderr.on("data", function (d) { probeErr += d.toString(); });
    probeProc.on("error", function () {});
    probeProc.on("close", function () {
      if (probeOut.trim()) {
        try {
          var j = JSON.parse(probeOut.trim().split(/\r?\n/)[0]);
          meta.title = j.title || "";
          meta.duration = j.duration || 0;
          meta.width = j.width || 0;
          meta.height = j.height || 0;
        } catch (e) {}
      }
      startDownload();
    });

    function startDownload() {
      var tpl = path.join(outDir, "%(title).80s [%(id)s].%(ext)s");
      var dlArgs = ["--no-playlist", "--ffmpeg-location", ffmpegDir(),
        "--merge-output-format", "mp4", "-o", tpl, "--newline", "--progress", url];
      var proc;
      try { proc = spawn(bin, dlArgs, { windowsHide: true }); }
      catch (e) { return fail("无法启动 yt-dlp：" + e.message + "（请确认下载器已随包内置）"); }
      var err = "";
      proc.stderr.on("data", function (d) { err += d.toString(); });
      proc.stdout.on("data", function (d) {
        d.toString().split(/\r?\n/).forEach(function (line) {
          var m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
          if (m) {
            var ratio = clamp(parseFloat(m[1]) / 100, 0, 0.99);
            sender.send("web-progress", { ratio: ratio, text: "下载中 " + Math.round(ratio * 100) + "%" });
          }
        });
      });
      proc.on("error", function (e) { fail("下载器启动失败：" + e.message); });
      proc.on("close", function (code) {
        if (code !== 0) return fail(classifyWebError(err, code));
        var added = [];
        try {
          fs.readdirSync(outDir).forEach(function (f) {
            if (!existing.has(f) && /\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(f)) added.push(path.join(outDir, f));
          });
        } catch (e) {}
        if (!added.length) return fail("下载完成但未找到视频文件");
        added.sort(function (a, b) { return fs.statSync(b).mtime - fs.statSync(a).mtime; });
        var outPath = added[0];
        probeOutput(outPath).then(function (chk) {
          if (!chk.ok) return fail("成品校验失败：未检测到有效视频流");
          sender.send("web-progress", { ratio: 1, text: "下载完成" });
          resolve({
            outputPath: outPath, size: chk.size, title: meta.title,
            duration: meta.duration || chk.duration || 0,
            dim: { w: chk.w || meta.width, h: chk.h || meta.height },
            sourceUrl: url
          });
        });
      });
    }
  });
});

/* 从多行 / 分隔文本中提取去重的 http(s) 链接 */
function parseUrls(text) {
  var seen = {}, out = [];
  String(text || "").split(/[\s,;，;、]+/).map(function (s) { return s.trim(); })
    .filter(function (u) { return /^https?:\/\//i.test(u); })
    .forEach(function (u) { if (!seen[u]) { seen[u] = 1; out.push(u); } });
  return out;
}

/* 仅解析单条链接元信息（不下载）：返回标题 / 时长 / 分辨率 */
function probeWebMeta(url) {
  return new Promise(function (resolve) {
    var bin = ytdlpBin();
    var args = ["--no-playlist", "--skip-download", "--dump-json", "--ffmpeg-location", ffmpegDir(), url];
    var proc;
    try { proc = spawn(bin, args, { windowsHide: true }); }
    catch (e) { return resolve({ url: url, ok: false, error: "下载器启动失败：" + e.message }); }
    var out = "", err = "";
    proc.stdout.on("data", function (d) { out += d.toString(); });
    proc.stderr.on("data", function (d) { err += d.toString(); });
    proc.on("error", function () { resolve({ url: url, ok: false, error: "下载器启动失败" }); });
    proc.on("close", function (code) {
      var line = (out.trim().split(/\r?\n/)[0]) || "";
      try {
        var j = JSON.parse(line);
        resolve({ url: url, ok: true, title: j.title || "", duration: j.duration || 0, width: j.width || 0, height: j.height || 0 });
      } catch (e) {
        resolve({ url: url, ok: false, error: classifyWebError(err, code) });
      }
    });
    setTimeout(function () { try { proc.kill(); } catch (e) {} resolve({ url: url, ok: false, error: "解析超时" }); }, 15000);
  });
}

/* 解析多条链接元信息（先回显，确认后再下载） */
ipcMain.handle("probe-web-meta", function (_e, data) {
  var urls = parseUrls((data && data.text) || (data && data.url) || "");
  if (!urls.length) return Promise.resolve({ items: [] });
  return Promise.all(urls.map(probeWebMeta));
});

/* 批量下载：逐条串行，单条失败记入 error 不阻塞其余；按 URL 去重 */
function downloadOneWeb(url, outDir, sender, idx, total) {
  return new Promise(function (resolve) {
    var bin = ytdlpBin();
    var existing = new Set(fs.existsSync(outDir) ? fs.readdirSync(outDir) : []);
    var meta = { title: "", duration: 0, width: 0, height: 0 };
    function done(res) { resolve(res); }
    var probeArgs = ["--no-playlist", "--skip-download", "--dump-json", "--ffmpeg-location", ffmpegDir(), url];
    var probeProc;
    try { probeProc = spawn(bin, probeArgs, { windowsHide: true }); }
    catch (e) { startDownload(); return; }
    var pOut = "", pErr = "";
    probeProc.stdout.on("data", function (d) { pOut += d.toString(); });
    probeProc.stderr.on("data", function (d) { pErr += d.toString(); });
    probeProc.on("error", function () {});
    probeProc.on("close", function () {
      if (pOut.trim()) {
        try {
          var j = JSON.parse(pOut.trim().split(/\r?\n/)[0]);
          meta.title = j.title || ""; meta.duration = j.duration || 0;
          meta.width = j.width || 0; meta.height = j.height || 0;
        } catch (e) {}
      }
      startDownload();
    });
    function startDownload() {
      var tpl = path.join(outDir, "%(title).80s [%(id)s].%(ext)s");
      var dlArgs = ["--no-playlist", "--ffmpeg-location", ffmpegDir(),
        "--merge-output-format", "mp4", "-o", tpl, "--newline", "--progress", url];
      var proc;
      try { proc = spawn(bin, dlArgs, { windowsHide: true }); }
      catch (e) { return done({ url: url, ok: false, error: "无法启动 yt-dlp：" + e.message }); }
      var err = "";
      proc.stderr.on("data", function (d) { err += d.toString(); });
      proc.stdout.on("data", function (d) {
        d.toString().split(/\r?\n/).forEach(function (line) {
          var m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
          if (m && sender) sender.send("web-progress", {
            ratio: clamp(parseFloat(m[1]) / 100, 0, 0.99), index: idx + 1, total: total,
            text: "第 " + (idx + 1) + "/" + total + " 条 下载中 " + Math.round(parseFloat(m[1])) + "%"
          });
        });
      });
      proc.on("error", function (e) { done({ url: url, ok: false, error: "下载器启动失败：" + e.message }); });
      proc.on("close", function (code) {
        if (code !== 0) return done({ url: url, ok: false, error: classifyWebError(err, code) });
        var added = [];
        try {
          fs.readdirSync(outDir).forEach(function (f) {
            if (!existing.has(f) && /\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(f)) added.push(path.join(outDir, f));
          });
        } catch (e) {}
        if (!added.length) return done({ url: url, ok: false, error: "下载完成但未找到视频文件" });
        added.sort(function (a, b) { return fs.statSync(b).mtime - fs.statSync(a).mtime; });
        var outPath = added[0];
        probeOutput(outPath).then(function (chk) {
          if (!chk.ok) return done({ url: url, ok: false, error: "成品校验失败：未检测到有效视频流" });
          done({
            url: url, ok: true, outputPath: outPath, size: chk.size, title: meta.title,
            duration: meta.duration || chk.duration || 0,
            dim: { w: chk.w || meta.width, h: chk.h || meta.height }
          });
        });
      });
    }
  });
}

ipcMain.handle("fetch-web-batch", function (event, data) {
  var urls = parseUrls((data && data.urls && data.urls.join(" ")) || (data && data.url) || "");
  if (!urls.length) return Promise.reject(new Error("请输入有效的网页或视频链接（http/https）"));
  var outDir = writableDir(data.outDir) ? data.outDir : fs.mkdtempSync(path.join(os.tmpdir(), "mp4gif-web-"));
  if (outDir.indexOf(os.tmpdir()) === 0) tempDirs.push(outDir);
  var sender = event.sender;
  var chain = Promise.resolve(), items = [];
  urls.forEach(function (url, idx) {
    chain = chain.then(function () {
      return downloadOneWeb(url, outDir, sender, idx, urls.length).then(function (r) { items.push(r); });
    });
  });
  return chain.then(function () { return { items: items, outDir: outDir }; });
});

/* ===== 课程切段：按固定时长分段，每段成对导出 GIF + MP3；无音轨段仅出 GIF 并标注；单段失败不阻塞其余 ===== */

/* 探测源文件是否含音频流。返回 true 明确有音轨 / false 明确无音轨 / null 未知（超时或进程异常，调用方应再尝试抽取以实测为准） */
function probeHasAudio(inputPath) {
  return new Promise(function (resolve) {
    var done = false, timedOut = false;
    var finish = function (v) { if (!done) { done = true; resolve(v); } };
    var proc;
    try { proc = spawn(ffmpegBin(), ["-hide_banner", "-i", inputPath], { windowsHide: true }); }
    catch (e) { finish(null); return; }
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function () { finish(null); });
    proc.on("close", function () {
      if (timedOut) return;
      finish(/Audio:\s*[A-Za-z0-9_]+/.test(stderr));
    });
    setTimeout(function () {
      timedOut = true;
      try { proc.kill(); } catch (e) {}
      finish(null); // 超时不判定为无音轨，交由抽取环节实测
    }, 10000);
  });
}

/* 抽取单段音频为 MP3（libmp3lame，VBR q:a 4）；任何失败都返回说明而不抛错，避免拖累同段 GIF */
function extractSegmentMp3(inputPath, start, dur, mp3Path) {
  return new Promise(function (resolve) {
    var args = ["-y", "-hide_banner", "-nostats", "-ss", String(start), "-t", String(dur),
      "-i", inputPath, "-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-q:a", "4", mp3Path];
    var proc;
    try { proc = spawn(ffmpegBin(), args, { windowsHide: true }); }
    catch (e) { return resolve({ mp3Path: null, size: 0, note: "音频抽取启动失败：" + e.message }); }
    var stderr = "";
    proc.stderr.on("data", function (d) { stderr += d.toString(); });
    proc.on("error", function (e) { resolve({ mp3Path: null, size: 0, note: "音频抽取启动失败：" + e.message }); });
    proc.on("close", function (code) {
      if (code === 0 && fs.existsSync(mp3Path) && fs.statSync(mp3Path).size >= 64) {
        resolve({ mp3Path: mp3Path, size: fs.statSync(mp3Path).size, note: "" });
      } else {
        try { fs.rmSync(mp3Path, { force: true }); } catch (e) {}
        resolve({ mp3Path: null, size: 0, note: "音频抽取失败（退出码 " + code + "）" });
      }
    });
  });
}

/* 课程切段编排：入参 { inputPath, name, segSeconds=60, outDir?, gif?{fps,colorCount,width,height} }。
   返回 { outDir, baseName, total, okCount, failCount, hasAudio, duration, segments:[{index,start,end,duration,gifPath,gifSize,mp3Path,mp3Size,hasAudio,status,note}] }。
   status: ok 成对成功 / ok-no-audio 无音轨仅 GIF / warn GIF 成功但音频缺失 / error 该段失败。 */
ipcMain.handle("split-course", function (event, data) {
  return new Promise(function (resolve, reject) {
    var inputPath = (data && data.inputPath) || "";
    if (!inputPath) return reject(new Error("未选择源视频文件"));
    if (!fs.existsSync(inputPath)) return reject(new Error("找不到源视频文件：" + path.basename(inputPath) + "（文件可能已被移动、删除或改名，请重新导入）"));
    var baseName = safeBaseName((data && data.name) || path.basename(inputPath));
    var segSeconds = clamp(parseInt(data && data.segSeconds, 10) || 60, 5, 1800);
    var sender = event.sender;

    probeOutput(inputPath).then(function (probe) {
      if (!probe.ok) return reject(new Error("文件损坏或不是有效的视频文件"));
      var duration = probe.duration || 0;
      if (duration <= 0) return reject(new Error("无法读取视频时长，请换用可正常播放的文件"));
      var srcW = probe.w || 0, srcH = probe.h || 0;

      var prefDir = (data && data.outDir) || loadSettings().lastDir;
      var rootDir = writableDir(prefDir) ? prefDir : defaultOutputDir();
      if (rootDir.indexOf(os.tmpdir()) === 0) tempDirs.push(rootDir);
      var outDir = path.join(rootDir, baseName + "_课程切段");
      try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}

      return probeHasAudio(inputPath).then(function (hasAudio) {
        var total = Math.max(1, Math.ceil(duration / segSeconds));
        var segments = [];
        var okCount = 0, failCount = 0;
        var gifOpts = (data && data.gif) || {};
        var defW = srcW > 640 ? 640 : srcW;
        var defH = (srcW > 640 && srcH) ? Math.round(srcH * 640 / srcW) : srcH;

        function buildSegPayload(start, end) {
          var segStyle = gifOpts.style === "bw" ? "bw" : "none";
          return {
            format: "gif", start: start, end: end, duration: end - start,
            srcW: srcW, srcH: srcH,
            fps: clamp(parseInt(gifOpts.fps, 10) || 10, 1, 30),
            colorCount: clamp(parseInt(gifOpts.colorCount, 10) || 128, 2, 256),
            width: defW, height: defH, sizeMode: "custom",
            scale: (srcW > 0 && defW < srcW) ? defW / srcW : 1,
            repeat: 0, noiseQuality: 60, estimateBytes: 0,
            brightness: 100, contrast: 100, saturation: 100, gamma: 100,
            contentType: "photo",
            style: segStyle
          };
        }

        function runSegment(i) {
          var start = i * segSeconds;
          var end = Math.min(start + segSeconds, duration);
          var dur = end - start;
          if (dur <= 0.05) return Promise.resolve();
          var pad = String(i + 1).padStart(2, "0");
          var gifPath = path.join(outDir, baseName + "-seg" + pad + ".gif");
          var mp3Path = path.join(outDir, baseName + "-seg" + pad + ".mp3");
          sender.send("course-progress", { index: i + 1, total: total, start: start, dur: dur, ratio: i / total, text: "第 " + (i + 1) + "/" + total + " 段 转码中" });

          var p = buildSegPayload(start, end);
          var seg = { index: i + 1, start: start, end: end, duration: dur,
            gifPath: null, gifSize: 0, mp3Path: null, mp3Size: 0, hasAudio: hasAudio, status: "queue", note: "" };

          return runFfmpeg(buildArgs(p, inputPath, gifPath, { ss: start, dur: dur, direct: false, noHwaccel: true }), gifPath, dur, sender)
            .then(function (r) { seg.gifPath = gifPath; seg.gifSize = r.size; })
            .catch(function (fail) {
              seg.status = "error";
              seg.note = classifyError(fail.stderr, fail.code, fail.spawnErr, null);
              try { fs.rmSync(gifPath, { force: true }); } catch (e) {}
            })
            .then(function () {
              // 单段 GIF 20MB 上限：超限先 gifsicle 优化，再逐级降质重编码；失败保留当前最优成品
              if (seg.gifPath && seg.gifSize > 0) {
                return enforceCourseGifSize(inputPath, start, dur, gifPath, p, sender).then(function (er) {
                  seg.gifSize = er.size;
                  if (er.overflow) seg.note = (seg.note ? seg.note + "；" : "") + "GIF 已尽力压缩仍超 20MB（" + formatSize(er.size) + "）";
                });
              }
            })
            .then(function () {
              // 明确判定无音轨（false）才跳过；true 或未知（null）都尝试抽取，以实际抽取结果为准
              if (hasAudio === false) { seg.note = seg.note || "无音轨，仅导出 GIF"; return null; }
              return extractSegmentMp3(inputPath, start, dur, mp3Path).then(function (ar) {
                seg.mp3Path = ar.mp3Path; seg.mp3Size = ar.size;
                if (ar.mp3Path) seg.hasAudio = true;
                if (ar.note) seg.note = seg.note ? seg.note + "；" + ar.note : ar.note;
              });
            })
            .then(function () {
              if (seg.status !== "error") seg.status = seg.mp3Path ? "ok" : (hasAudio === false ? "ok-no-audio" : "warn");
              if (seg.status === "error") failCount++; else okCount++;
              segments.push(seg);
              sender.send("course-progress", { index: i + 1, total: total, start: start, dur: dur, ratio: (i + 1) / total, text: "第 " + (i + 1) + "/" + total + " 段完成" });
            });
        }

        var chain = Promise.resolve();
        for (var i = 0; i < total; i++) {
          (function (idx) { chain = chain.then(function () { return runSegment(idx); }); })(i);
        }
        chain.then(function () {
          resolve({ outDir: outDir, baseName: baseName, total: total, okCount: okCount, failCount: failCount,
            hasAudio: hasAudio, duration: duration, segments: segments });
        });
      });
    }).catch(function (e) { reject(e instanceof Error ? e : new Error(String(e))); });
  });
});

/* ===== GitHub 更新模块：检查 Releases → 多镜像下载 → 手动替换 ===== */

/* 取响应头首值（net 响应头值可能为字符串或数组，键名大小写不敏感） */
function hdr(headers, name) {
  if (!headers) return "";
  var v = headers[name] || headers[String(name).toLowerCase()] || headers[String(name).toUpperCase()];
  if (Array.isArray(v)) return v[0] != null ? String(v[0]) : "";
  return v != null ? String(v) : "";
}

/* 统一 GET：走 Electron Chromium 网络栈（自动遵循系统代理、信任系统证书库），
   自动跟随 302 重定向。返回 { status, headers, stream, url, destroy }；stream 为可读流。
   主进程 Node 原生 https 不读 Windows 系统代理与自签根，会被本机 MITM 代理拦在 TLS 握手，故更新链路统一用 net。 */
function netGet(url, headers, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var settled = false, timer = null, req = null;
    var done = function (err) {
      if (settled) return; settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
    };
    try {
      req = net.request({ url: url, method: "GET", headers: headers || {} });
    } catch (e) { return reject(e instanceof Error ? e : new Error(String(e))); }
    timer = setTimeout(function () {
      try { req.destroy(); } catch (_) {}
      done(new Error("请求超时，请检查网络后重试"));
    }, timeoutMs || 20000);
    req.on("response", function (res) {
      if (timer) clearTimeout(timer);
      resolve({
        status: res.statusCode,
        headers: res.headers || {},
        stream: res,
        url: res.url || url,
        destroy: function () { try { res.destroy(); } catch (_) {} }
      });
    });
    req.on("error", function (e) { done(e instanceof Error ? e : new Error(String(e))); });
    req.end();
  });
}

function httpJson(url, token) {
  var headers = { "User-Agent": "mp4-to-gif-update", "Accept": "application/vnd.github+json" };
  if (token) headers.Authorization = "Bearer " + token;
  return netGet(url, headers, 12000).then(function (r) {
    return new Promise(function (resolve, reject) {
      var chunks = [];
      r.stream.on("data", function (d) { chunks.push(d); });
      r.stream.on("end", function () {
        var body = Buffer.concat(chunks).toString("utf8");
        if (r.status >= 200 && r.status < 300) {
          try { resolve(JSON.parse(body)); } catch (e) { reject(new Error("响应解析失败")); }
        } else {
          var msg;
          if (r.status === 403) msg = "访问被限流或需要访问令牌（HTTP 403）；私有仓库请在下方设置填写 token";
          else if (r.status === 401) msg = "未授权（HTTP 401），请检查访问令牌是否有效";
          else if (r.status === 404) msg = "仓库或 Release 不存在（HTTP 404），请核对 owner / repo";
          else msg = "更新请求失败（HTTP " + r.status + "）";
          reject(new Error(msg));
        }
      });
      r.stream.on("error", function (e) { reject(e instanceof Error ? e : new Error(String(e))); });
    });
  }).catch(function (e) {
    throw new Error("网络连接失败，请检查网络后重试：" + ((e && e.message) || e) + (e && e.code ? " [" + e.code + "]" : ""));
  });
}

/* 在资产里挑 Windows x64 包：优先 x64 便携 ZIP，其次任意 ZIP，最后 NSIS .exe 安装包 */
function pickAsset(list) {
  if (!list || !list.length) return null;
  var zipx = list.find(function (a) { return /x64.*\.zip$/i.test(a.name); });
  if (zipx) return zipx;
  var zip = list.find(function (a) { return /\.zip$/i.test(a.name); });
  if (zip) return zip;
  var exe = list.find(function (a) { return /\.exe$/i.test(a.name); });
  return exe || list[0];
}

/* 低层 GET：net 自动跟随 302 重定向，返回响应流与最终直链，不消费 body */
function requestFollow(url, headers) {
  return netGet(url, headers, 20000).then(function (r) {
    return { res: r.stream, finalUrl: r.url };
  });
}

/* 探测服务器是否支持 Range 分片：206 且 Content-Range 含总大小即支持 */
function probeSupport(url, token) {
  var headers = { "User-Agent": "mp4-to-gif-update", "Range": "bytes=0-0" };
  if (token) headers.Authorization = "Bearer " + token;
  return requestFollow(url, headers).then(function (p) {
    var res = p.res, total = 0;
    if (res.statusCode === 206) {
      var cr = hdr(res.headers, "content-range");
      var m = /\/(\d+)\s*$/.exec(cr);
      total = m ? parseInt(m[1], 10) : 0;
    } else {
      total = parseInt(hdr(res.headers, "content-length") || "0", 10) || 0;
    }
    res.resume();
    return { support: res.statusCode === 206 && total > 0, total: total, finalUrl: p.finalUrl };
  });
}

/* 单连接流式下载（不支持 Range 或小包时回退），含首字节/空闲熔断与断点续传 */
function downloadSingle(url, dest, token, onProgress) {
  return new Promise(function (resolve, reject) {
    var headers = { "User-Agent": "mp4-to-gif-update" };
    if (token) headers.Authorization = "Bearer " + token;
    var resumeOffset = 0;
    try { if (fs.existsSync(dest)) resumeOffset = fs.statSync(dest).size; } catch (e) {}
    if (resumeOffset > 0) headers.Range = "bytes=" + resumeOffset + "-";
    requestFollow(url, headers).then(function (p) {
      var res = p.res, status = res.statusCode;
      var append = false, total = 0, start = 0;
      if (resumeOffset > 0 && status === 206) {
        append = true; start = resumeOffset;
        var cr = hdr(res.headers, "content-range");
        var m = /\/(\d+)\s*$/.exec(cr);
        total = m ? parseInt(m[1], 10) : 0;
      } else {
        // 服务器不支持续传：丢弃残留，全量重下
        if (resumeOffset > 0) { res.resume(); try { fs.rmSync(dest, { force: true }); } catch (e) {} }
        if (status !== 200) { res.resume(); return reject(new Error("HTTP " + status)); }
        total = parseInt(hdr(res.headers, "content-length") || "0", 10) || 0;
      }
      var received = start, firstByte = false, idleTimer = null;
      function armIdle(ms) {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(function () {
          res.destroy(new Error(firstByte ? "下载停顿超时，切换下一来源" : "连接超时，未收到数据，切换下一来源"));
        }, ms);
      }
      var ws = fs.createWriteStream(dest, { flags: append ? "a" : "w" });
      armIdle(10000);
      res.on("data", function (d) {
        if (!firstByte) firstByte = true;
        received += d.length;
        if (onProgress) onProgress(received, total);
        armIdle(20000);
      });
      res.on("error", reject);
      res.pipe(ws);
      ws.on("finish", function () { clearTimeout(idleTimer); ws.close(function () { resolve({ size: received, total: total, resumed: append }); }); });
      ws.on("error", function (e) { clearTimeout(idleTimer); reject(e); });
    }).catch(reject);
  });
}

/* 拉取单个分片到临时 part 文件，段级独立熔断与进度上报 */
function downloadSegment(url, token, start, end, partFile, segIndex, progressCb) {
  return new Promise(function (resolve, reject) {
    var headers = { "User-Agent": "mp4-to-gif-update", "Range": "bytes=" + start + "-" + end };
    if (token) headers.Authorization = "Bearer " + token;
    requestFollow(url, headers).then(function (p) {
      var res = p.res, expect = end - start + 1, received = 0, firstByte = false, idleTimer = null;
      if (res.statusCode !== 206 && res.statusCode !== 200) { res.resume(); return reject(new Error("段 " + segIndex + " HTTP " + res.statusCode)); }
      function armIdle(ms) {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(function () { res.destroy(new Error("段 " + segIndex + " 停顿超时，切换下一来源")); }, ms);
      }
      var ws = fs.createWriteStream(partFile);
      armIdle(10000);
      res.on("data", function (d) {
        if (!firstByte) firstByte = true;
        received += d.length;
        progressCb(segIndex, d.length);
        armIdle(20000);
      });
      res.on("error", reject);
      res.pipe(ws);
      ws.on("finish", function () {
        clearTimeout(idleTimer);
        if (res.statusCode === 206 && received !== expect) {
          ws.close(function () { reject(new Error("段 " + segIndex + " 体积不符（期望 " + expect + "，实际 " + received + "）")); });
        } else {
          ws.close(function () { resolve({ size: received }); });
        }
      });
      ws.on("error", function (e) { clearTimeout(idleTimer); reject(e); });
    }).catch(reject);
  });
}

/* 分片并发下载：多段并行拉取到 part 文件，再按顺序流式合并为目标文件 */
/* 并发池：最多 concurrency 个任务同时执行，其余排队；任一失败即 reject */
function runConcurrently(tasks, concurrency) {
  return new Promise(function (resolve, reject) {
    var nextIdx = 0, settled = 0, results = new Array(tasks.length);
    function launch() {
      if (nextIdx >= tasks.length) return;
      var idx = nextIdx++;
      Promise.resolve().then(function () { return tasks[idx](); })
        .then(function (r) { results[idx] = r; settled++; if (settled === tasks.length) resolve(results); else launch(); })
        .catch(reject);
    }
    for (var k = 0; k < Math.min(concurrency, tasks.length); k++) launch();
  });
}

function parallelDownload(finalUrl, total, dest, token, onProgress) {
  var MAX_CONCURRENT = 6, SEG_BYTES = 4 * 1024 * 1024; // 单段 ≤4MB，避免部分代理拒绝大段
  var partCount = Math.max(1, Math.ceil(total / SEG_BYTES));
  var chunk = Math.ceil(total / partCount);
  var parts = [], received = new Array(partCount).fill(0), receivedTotal = 0;
  function onSeg(i, n) { received[i] += n; receivedTotal += n; if (onProgress) onProgress(receivedTotal, total); }
  for (var i = 0; i < partCount; i++) {
    var start = i * chunk, end = Math.min(total - 1, start + chunk - 1);
    parts.push({ start: start, end: end, file: dest + ".part" + i });
  }
  function cleanup() { parts.forEach(function (p) { try { fs.rmSync(p.file, { force: true }); } catch (_) {} }); }

  var tasks = parts.map(function (p, idx) {
    return function () { return downloadSegment(finalUrl, token, p.start, p.end, p.file, idx, onSeg); };
  });
  return runConcurrently(tasks, MAX_CONCURRENT).then(function () {
    return new Promise(function (resolve, reject) {
      var ws = fs.createWriteStream(dest);
      ws.on("error", function (e) { cleanup(); reject(e); });
      var i = 0;
      function next() {
        if (i >= parts.length) { ws.end(); return; }
        var p = parts[i++];
        var rs = fs.createReadStream(p.file);
        rs.on("error", reject);
        rs.pipe(ws, { end: false });
        rs.on("end", next);
      }
      ws.on("finish", function () {
        var sz;
        try { sz = fs.statSync(dest).size; } catch (e) { return reject(e); }
        cleanup();
        if (sz !== total) return reject(new Error("合并体积不符：期望 " + total + " 字节，实际 " + sz + " 字节"));
        resolve({ size: sz, total: total });
      });
      next();
    });
  }).catch(function (e) { cleanup(); try { fs.rmSync(dest, { force: true }); } catch (_) {} throw e; });
}

/* 对外下载入口：先探测是否支持分片，支持且体积够大走并发分段；分片失败或不支持则回退单连接 */
function downloadTo(url, dest, token, onProgress) {
  var MIN_PARALLEL = 5 * 1024 * 1024; // 小于 5MB 不分段，避免并发开销
  return probeSupport(url, token).then(function (probe) {
    if (!probe.support || probe.total < MIN_PARALLEL) {
      return downloadSingle(url, dest, token, onProgress);
    }
    return parallelDownload(probe.finalUrl, probe.total, dest, token, onProgress)
      .catch(function () { return downloadSingle(url, dest, token, onProgress); });
  });
}

function updateConfig() {
  return Object.assign({}, UPDATE_DEFAULTS, loadSettings().updateConfig || {});
}

ipcMain.handle("get-update-config", function () {
  return Object.assign({ mirrors: UPDATE_MIRRORS, customMirrors: loadSettings().customMirrors || [] }, updateConfig());
});

ipcMain.handle("save-update-config", function (_e, cfg) {
  var cur = loadSettings();
  cur.updateConfig = Object.assign({}, cur.updateConfig, cfg || {});
  if (cfg && Array.isArray(cfg.customMirrors)) cur.customMirrors = cfg.customMirrors;
  saveSettings(cur);
  return updateConfig();
});

/* 计算本地文件 SHA-256（十六进制小写），大文件流式读取 */
function sha256File(filePath) {
  return new Promise(function (resolve, reject) {
    var hash = crypto.createHash("sha256");
    var rs = fs.createReadStream(filePath);
    rs.on("data", function (d) { hash.update(d); });
    rs.on("error", reject);
    rs.on("end", function () { resolve(hash.digest("hex")); });
  });
}

/* 对各镜像做首字节连通性测速，按延迟升序返回（失败标记 ok:false） */
ipcMain.handle("probe-mirrors", function (_e, data) {
  var baseUrl = (data && data.url) || "";
  var mirrors = allMirrors();
  function ping(m) {
    return new Promise(function (resolve) {
      if (!baseUrl) { resolve({ id: m.id, label: m.label, ms: null, ok: true, prefix: m.prefix }); return; }
      var url = mirrorUrl(baseUrl, m.prefix);
      var start = Date.now();
      var headers = { "User-Agent": "mp4-to-gif-update", "Range": "bytes=0-0" };
      var done = false;
      var finish = function (ok, ms) { if (!done) { done = true; resolve({ id: m.id, label: m.label, ms: ms, ok: ok, prefix: m.prefix }); } };
      netGet(url, headers, 8000).then(function (r) {
        var ms = Date.now() - start;
        r.stream.resume();
        finish(r.status < 500, ms);
      }).catch(function () { finish(false, null); });
    });
  }
  return Promise.all(mirrors.map(ping)).then(function (list) {
    return list.sort(function (a, b) {
      if (a.ok !== b.ok) return a.ok ? -1 : 1;
      return (a.ms || 999999) - (b.ms || 999999);
    });
  });
});

ipcMain.handle("check-update", function () {
  var cfg = updateConfig();
  if (!cfg.owner || !cfg.repo) {
    return Promise.resolve({ ok: false, configured: false, error: "尚未配置 GitHub 仓库地址（owner / repo）" });
  }
  var api = "https://api.github.com/repos/" + cfg.owner + "/" + cfg.repo + "/releases/latest";
  return httpJson(api, cfg.token).then(function (rel) {
    var latest = rel.tag_name || "";
    var assets = (rel.assets || []).map(function (a) {
      var digest = a.digest || "";
      var sha = /sha256:([0-9a-f]{64})/i.exec(digest);
      return { name: a.name, url: a.browser_download_url, size: a.size || 0, contentType: a.content_type || "", sha256: sha ? sha[1].toLowerCase() : "" };
    });
    var win = assets.filter(function (a) { return /\.zip$/i.test(a.name) || /\.exe$/i.test(a.name) || /win|x64|nsis/i.test(a.name); });
    return {
      ok: true, configured: true, current: APP_VERSION, latest: latest,
      hasUpdate: compareVer(latest, APP_VERSION) > 0,
      prerelease: !!rel.prerelease, draft: !!rel.draft,
      name: rel.name || latest, notes: rel.body || "", publishedAt: rel.published_at || "",
      htmlUrl: rel.html_url || ("https://github.com/" + cfg.owner + "/" + cfg.repo + "/releases/latest"),
      assets: assets, asset: pickAsset(win.length ? win : assets), assetCount: win.length, mirrorId: cfg.mirrorId
    };
  }).catch(function (e) {
    return { ok: false, configured: true, error: String((e && e.message) || e) };
  });
});

ipcMain.handle("download-update", function (event, data) {
  var cfg = updateConfig();
  if (!data || !data.url) return Promise.reject(new Error("缺少下载地址"));
  var safe = safeBaseName(data.fileName || "update.bin");
  var dest = path.join(updatesDir(), safe);
  var mirrors = mirrorOrder(cfg.mirrorId);
  var lastErr = null;

  function tryMirror(m) {
    var url = mirrorUrl(data.url, m.prefix);
    event.sender.send("update-progress", { mirror: m.label, ratio: 0, received: 0, total: data.size || 0 });
    return downloadTo(url, dest, cfg.token, function (rec, tot) {
      event.sender.send("update-progress", { mirror: m.label, ratio: tot ? rec / tot : 0, received: rec, total: tot });
    }).then(function (r) {
      if (data.size && r.size !== data.size) throw new Error("下载体积与发布清单不符（期望 " + data.size + " 字节，实际 " + r.size + " 字节）");
      if (!fs.existsSync(dest)) throw new Error("下载文件未落盘");
      // SHA-256 完整性校验：发布清单提供哈希时必须一致，否则视为损坏并重下
      if (data.sha256) {
        return sha256File(dest).then(function (hash) {
          if (hash !== String(data.sha256).toLowerCase()) {
            throw new Error("包完整性校验未通过（SHA-256 不符），已丢弃并将重试");
          }
          return { filePath: dest, size: r.size, mirror: m.label };
        });
      }
      return { filePath: dest, size: r.size, mirror: m.label };
    }).catch(function (e) {
      lastErr = new Error("[" + m.label + "] " + ((e && e.message) || e));
      try { fs.rmSync(dest, { force: true }); } catch (_) {}
      return null;
    });
  }

  return mirrors.reduce(function (chain, m) {
    return chain.then(function (r) { return r || tryMirror(m); });
  }, Promise.resolve(null)).then(function (r) {
    if (!r) throw lastErr || new Error("所有下载源均失败，请更换下载源或稍后重试");
    return r;
  });
});

/* 在解压目录内递归查找可执行程序：优先名字含 MP4ToGIF 的 exe */
function findExe(root) {
  var hits = [];
  (function walk(d) {
    var entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    entries.forEach(function (en) {
      var full = path.join(d, en.name);
      if (en.isDirectory()) walk(full);
      else if (/\.exe$/i.test(en.name)) hits.push(full);
    });
  })(root);
  if (!hits.length) return null;
  var pref = hits.find(function (h) { return /mp4togif/i.test(path.basename(h)); });
  return pref || hits[0];
}

ipcMain.handle("apply-update", function (_e, data) {
  if (!data || !data.filePath || !fs.existsSync(data.filePath)) return Promise.resolve({ ok: false, error: "安装包不存在" });
  var filePath = data.filePath;
  var ext = path.extname(filePath).toLowerCase();
  // NSIS 安装包：直接启动安装向导，由用户完成替换（不在运行中静默覆盖）
  if (ext === ".exe") {
    return shell.openPath(filePath).then(function () {
      return { ok: true, kind: "installer", message: "已启动安装程序，请按向导完成替换" };
    }).catch(function (e) { return { ok: false, error: String(e) }; });
  }
  // 便携 ZIP：解压到 updates 下旁目录，定位新版 exe 并拉起，随后退出当前版本
  var tag = safeBaseName(data.tag || "update");
  var dir = path.join(updatesDir(), "app-" + tag);
  try { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  var proc = spawn("tar", ["-xf", filePath, "-C", dir], { windowsHide: true });
  return new Promise(function (resolve) {
    proc.on("close", function (code) {
      if (code !== 0) { resolve({ ok: false, error: "解压失败，可手动解压 ZIP", dir: dir }); return; }
      var exe = findExe(dir);
      if (!exe) { shell.openPath(dir); resolve({ ok: false, error: "未在解压目录找到可执行程序，已打开目录", dir: dir }); return; }
      // 非 Windows：不主动退出，打开目录由用户手动运行
      if (process.platform !== "win32") { shell.openPath(dir); resolve({ ok: true, kind: "zip", dir: dir, message: "已解压，请手动运行新版程序" }); return; }
      try {
        // detached 独立拉起新版，unref 使其不随当前进程退出而终止
        var child = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: false });
        child.unref();
        // 留出新版启动余量后退出当前版本
        setTimeout(function () { try { app.quit(); } catch (_) {} }, 800);
        resolve({ ok: true, kind: "restart", exe: exe, dir: dir, message: "新版已准备启动，即将退出当前版本…" });
      } catch (e) {
        shell.openPath(dir);
        resolve({ ok: false, error: "启动新版失败：" + ((e && e.message) || e), dir: dir });
      }
    });
    proc.on("error", function () { resolve({ ok: false, error: "系统缺少 tar 解压工具，可手动解压 ZIP" }); });
  });
});

ipcMain.handle("open-external", function (_e, url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  return true;
});

/* ===== 命令行 / 无头批量骨架（--cli）：扫描目录逐条转码，完整参数族见对照表受限说明 ===== */
function cliArg(name, def) {
  var a = process.argv.slice(2);
  var i = a.indexOf(name);
  return i >= 0 && a[i + 1] != null ? a[i + 1] : def;
}
function maybeRunCli() {
  var a = process.argv.slice(2);
  if (a.indexOf("--cli") < 0) return false;
  var input = cliArg("--input");
  var outDir = cliArg("--output");
  var format = cliArg("--format", "gif");
  if (!input) { console.error("[cli] 缺少 --input <文件或目录>"); app.exit(1); return true; }
  var files = fs.existsSync(input) && fs.statSync(input).isDirectory()
    ? fs.readdirSync(input)
        .filter(function (f) { return VIDEO_EXT.indexOf(path.extname(f).toLowerCase()) >= 0; })
        .map(function (f) { return path.join(input, f); })
    : [input];
  if (outDir) saveSettings({ lastDir: outDir });
  var dummy = { send: function () {} };
  // CLI 参数族：帧率 / 缩放 / 宽高 / 画质 / 循环次数 / 风格 / 变速，缺省走默认
  var cliPayload = {
    format: format,
    fps: parseInt(cliArg("--fps", "10"), 10) || 10,
    repeat: parseInt(cliArg("--repeat", "0"), 10) || 0,
    scale: parseFloat(cliArg("--scale", "1")) || 1,
    width: parseInt(cliArg("--width", "0"), 10) || 0,
    height: parseInt(cliArg("--height", "0"), 10) || 0,
    quality: parseInt(cliArg("--quality", "15"), 10) || 15,
    speed: parseFloat(cliArg("--speed", "1")) || 1,
    style: cliArg("--style", "none"),
    brightness: 100, contrast: 100, saturation: 100, gamma: 100,
    start: 0, end: 0, duration: 0, estimateBytes: 0
  };
  if (cliPayload.width && cliPayload.height) {
    cliPayload.sizeMode = "custom";
  } else {
    cliPayload.sizeMode = "scale";
  }
  var chain = Promise.resolve();
  files.forEach(function (f) {
    chain = chain.then(function () {
      var payload = Object.assign({}, cliPayload, { inputPath: f, name: path.basename(f) });
      return convert(payload, dummy)
        .then(function (r) { console.log("[cli] OK", path.basename(f), formatSize(r.size)); })
        .catch(function (e) { console.error("[cli] FAIL", path.basename(f), e.message); });
    });
  });
  chain.then(function () { console.log("[cli] done，共 " + files.length + " 个文件"); app.exit(0); });
  return true;
}

app.whenReady().then(function () { if (!maybeRunCli()) createWindow(); });

app.on("window-all-closed", function () {
  if (!loadSettings().keepTemp) tempDirs.forEach(removeTempDir);
  if (process.platform !== "darwin") app.quit();
});

/* 退出时回收残留 FFmpeg / yt-dlp 子进程，避免后台孤儿进程占用 */
app.on("will-quit", function () {
  activeProcs.forEach(function (proc) { try { proc.kill(); } catch (e) {} });
});
