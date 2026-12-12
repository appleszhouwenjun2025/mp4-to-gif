/* 零依赖 ZIP 读写：主进程解压导入（#64）与帧序列打包（#73）复用。
   仅支持常规 store(method 0) / deflate(method 8)；加密条目（method 99）抛错，不静默跳过。
   无 Electron 依赖，可被纯函数脚本直接加载做链路验证。 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

function u16(buf, off) { return buf.readUInt16LE(off); }
function u32(buf, off) { return buf.readUInt32LE(off); }

/* ---- CRC32（打包写本地/中央目录校验用） ---- */
var CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  CRC_TABLE = [];
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[n] = c >>> 0;
  }
  return CRC_TABLE;
}
function crc32(buf) {
  var table = crcTable();
  var c = 0xffffffff;
  for (var i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* 路径防护：拒绝绝对路径与目录穿越条目，归一为正斜杠后判断。 */
function safeEntryName(name) {
  var n = String(name || "").replace(/\\/g, "/");
  if (!n || /^\//.test(n)) return null;
  var parts = n.split("/");
  if (parts.indexOf("..") >= 0) return null;
  return n;
}

/* 解压 ZIP 到 destDir（目录不存在则创建）；返回写出的文件绝对路径列表。 */
function unzipArchive(zipPath, destDir) {
  var buf = fs.readFileSync(zipPath);
  var eocd = -1;
  for (var i = buf.length - 22; i >= 0; i--) {
    if (u32(buf, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 ZIP 压缩包");
  var count = u16(buf, eocd + 10);
  var cdOffset = u32(buf, eocd + 16);
  var extracted = [];

  for (var n = 0; n < count; n++) {
    if (u32(buf, cdOffset) !== 0x02014b50) throw new Error("ZIP 中央目录损坏");
    var method = u16(buf, cdOffset + 10);
    var csize = u32(buf, cdOffset + 20);
    var nameLen = u16(buf, cdOffset + 28);
    var extraLen = u16(buf, cdOffset + 30);
    var commentLen = u16(buf, cdOffset + 32);
    var localOff = u32(buf, cdOffset + 42);
    var rawName = buf.slice(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");
    cdOffset += 46 + nameLen + extraLen + commentLen;

    var safe = safeEntryName(rawName);
    if (!safe) continue; // 跳过非法路径条目
    var dest = path.join(destDir, safe);

    if (safe.charAt(safe.length - 1) === "/") {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });

    if (u32(buf, localOff) !== 0x04034b50) throw new Error("ZIP 本地头损坏：" + rawName);
    var lNameLen = u16(buf, localOff + 26);
    var lExtraLen = u16(buf, localOff + 28);
    var dataStart = localOff + 30 + lNameLen + lExtraLen;
    var raw = buf.slice(dataStart, dataStart + csize);
    var data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error("压缩包含暂不支持的条目（method " + method + "）：" + rawName);
    fs.writeFileSync(dest, data);
    extracted.push(dest);
  }
  return extracted;
}

/* 把一组文件按相对路径打进 ZIP（method 0 store；帧 PNG/JPG 已压缩，不再二次 deflate）。
   files: [{ abs, rel }]；outZip 为输出路径。 */
function zipFiles(files, outZip) {
  var localChunks = [];
  var central = [];
  var offset = 0;

  files.forEach(function (f) {
    var data = fs.readFileSync(f.abs);
    var nameBuf = Buffer.from(f.rel.replace(/\\/g, "/"), "utf8");
    var crc = crc32(data);

    var local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);            // version needed
    local.writeUInt16LE(0, 6);             // flags
    local.writeUInt16LE(0, 8);              // method store
    local.writeUInt16LE(0, 10);             // mod time
    local.writeUInt16LE(0, 12);             // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);  // compressed size
    local.writeUInt32LE(data.length, 22);    // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);             // extra len
    localChunks.push(local, nameBuf, data);

    var cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  });

  var localBuf = Buffer.concat(localChunks);
  var centralBuf = Buffer.concat(central);
  var eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outZip), { recursive: true });
  fs.writeFileSync(outZip, Buffer.concat([localBuf, centralBuf, eocd]));
  return outZip;
}

module.exports = { unzipArchive, zipFiles, crc32, safeEntryName };
