# Windows 打包与发布说明

面向维护者：在 **Windows 本机**（或含 wine / NSIS 的 CI）上把源码打成便携 ZIP 或 NSIS 安装包，并上传到 GitHub Release。

> 本云主机为 Linux 环境，无 wine / NSIS 工具链，无法在此产出 Windows 安装包；以下脚本与步骤均需在 Windows 侧执行。

## 一、前置环境

| 项 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 x64（便携包与安装包均为 x64） |
| Node.js | 18 或更高版本（自带 npm），下载：https://nodejs.org/ |
| 网络 | 首次打包需联网下载 Electron 运行时；GitHub 访问不稳定时可配镜像 |
| 权限 | 普通用户即可；安装包构建不要求管理员 |

## 二、目录结构（electron-app/）

```
electron-app/
├── main.js              # 主进程（窗口、FFmpeg/gifsicle 通道、更新模块）
├── preload.js           # 渲染进程桥接（contextBridge 暴露 api）
├── package.json         # 清单与版本号、打包脚本
├── electron-builder.yml # electron-builder 配置（NSIS + ZIP，x64）
├── lib/
│   ├── pure.js         # 纯函数（参数签名、冲突路径、关键帧对齐、序列识别等）
│   └── ziputil.js      # 零依赖 ZIP 解压 / 打包 / CRC32
├── test/
│   └── pure.test.js    # 纯函数单测（npm test），不进生产包
├── app/
│   ├── index.html       # 单文件前端（内联 CSS/JS）
│   └── vendor/          # 浏览器侧 gif.js / UPNG / pako 等
├── resources/
│   ├── ffmpeg/ffmpeg.exe       # 内置 Win x64 FFmpeg 静态包
│   ├── gifsicle/gifsicle.exe   # 内置 Win x64 gifsicle 静态包
│   └── ydlp/yt-dlp.exe         # 网页视频下载器
├── build-win.bat                # 一键出便携 ZIP
└── build-win-installer.bat      # 一键出 NSIS 安装包 + ZIP
```

打包后便携目录的资源落点：

```
dist/MP4ToGIF-win32-x64/
├── MP4ToGIF.exe                 # Electron 运行时入口
├── locales/
└── resources/
    ├── app/                     # 主进程 + 桥接 + 清单 + 库 + 页面
    │   ├── main.js
    │   ├── preload.js
    │   ├── package.json
    │   ├── lib/
    │   │   ├── pure.js
    │   │   └── ziputil.js
    │   └── app/
    │       ├── index.html
    │       └── vendor/
    ├── ffmpeg/ffmpeg.exe
    ├── gifsicle/gifsicle.exe
    └── ydlp/yt-dlp.exe
```

## 三、发版前先同步版本号

两处版本必须一致，否则更新比对会误判：

1. `main.js` 顶部：
   ```js
   const APP_VERSION = "1.15.0";
   ```
2. `package.json`：
   ```json
   "version": "1.15.0"
   ```

Release tag 用语义化版本并带 `v` 前缀（如 `v1.8.0`）；客户端比对时会去掉 `v`。

## 四、出便携 ZIP（免安装，解压即用）

### 方式一：双击脚本

双击 `build-win.bat`，脚本自动完成：安装依赖 → electron-packager 组装运行时目录 → 拷贝源码/页面/内置二进制 → 压缩 ZIP。

### 方式二：手动命令

```bat
cd electron-app
npm install
npx electron-packager . MP4ToGIF --platform=win32 --arch=x64 --out=dist --overwrite
```

然后按下列落点拷贝（脚本已自动完成，手动操作时不要遗漏）：

- `main.js`、`preload.js`、`package.json` → `dist\MP4ToGIF-win32-x64\resources\app\`
- `lib\pure.js`、`lib\ziputil.js` → `dist\MP4ToGIF-win32-x64\resources\app\lib\`（**不可遗漏**，否则主进程 require 失败）
- `app\index.html`、`app\vendor\` → `dist\MP4ToGIF-win32-x64\resources\app\app\`
- `resources\ffmpeg\ffmpeg.exe` → `dist\MP4ToGIF-win32-x64\resources\ffmpeg\`
- `resources\gifsicle\gifsicle.exe` → `dist\MP4ToGIF-win32-x64\resources\gifsicle\`
- `resources\ydlp\yt-dlp.exe` → `dist\MP4ToGIF-win32-x64\resources\ydlp\`

最后压缩：

```powershell
powershell -NoProfile -Command "Compress-Archive -Path 'dist\MP4ToGIF-win32-x64\*' -DestinationPath 'dist\MP4ToGIF-win32-x64.zip' -Force"
```

### 校验

- 解压 ZIP，运行 `MP4ToGIF.exe`，能打开主界面、拖入 MP4 能出 GIF，即打包正常。
- 命令行可校验 ZIP 完整性：`tar -tf MP4ToGIF-win32-x64.zip`（不应报错）。

## 五、出 NSIS 安装包（可选）

### 方式一：双击脚本

双击 `build-win-installer.bat`。

### 方式二：命令

```bat
cd electron-app
npm install
npm run dist:win
```

产物在 `dist\builder\`：

- `MP4ToGIF-<版本>-win-x64-setup.exe`（NSIS 安装包，可选安装目录）
- `MP4ToGIF-<版本>-win-x64.zip`（便携包）

配置见 `electron-builder.yml`：x64、`oneClick=false`、`allowToChangeInstallationDirectory=true`、`asar=false`（内置大体积二进制保持原样）。

## 六、上传 GitHub Release

1. 打开仓库 → **Releases** → **Draft a new release**。
2. **Tag** 填 `v<版本>`（如 `v1.7.0`）；Target 选 `main`。
3. 填写标题与更新说明（Markdown），说明会显示在客户端「更新」面板的更新说明区。
4. 上传构建产物作为资产：
   - 便携包：`MP4ToGIF-win32-x64.zip`
   - 安装包（如有）：`MP4ToGIF-<版本>-win-x64-setup.exe`
5. 点 **Publish release**。

### 资产命名建议

文件名尽量包含 `win` / `x64` / `.zip` 或 `.exe` 关键字，便于客户端自动挑选：

- `MP4ToGIF-1.7.0-win-x64-setup.exe`
- `MP4ToGIF-1.7.0-win-x64.zip`

## 七、客户端更新模块配置

- 默认仓库已写死为 `appleszhouwenjun2025/mp4-to-gif`（见 `main.js` 的 `UPDATE_DEFAULTS`），首次运行即可直接检查更新。
- 也可在应用「检查更新」面板里临时改 owner / repo；私有仓库需填有 `repo` 读权限的 Personal Access Token。
- 下载走「首选镜像 → 其余镜像 → 官方直连」兜底；API 检查（`api.github.com`）不走镜像，被限流时稍后重试即可。

## 八、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `npm install` 卡住或下载 Electron 失败 | 网络问题；可设置 Electron 镜像 `set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 后重试 |
| 发布后客户端提示 API 403 | 匿名访问 GitHub API 触发限流，稍后重试；公开 Release 页面与资产下载不受影响 |
| 便携包解压后提示缺少 `tar` | 客户端便携 ZIP 替换优先用系统自带 `tar`；极少数精简系统缺失时，可手动解压 ZIP 后运行新版 |
| Linux 上打不出 Windows 安装包 | 本机无 wine / NSIS；安装包必须在 Windows 本机或 CI（含 wine）构建 |
| 检查更新报「尚未配置仓库」 | 在面板填写 owner / repo；或检查 `UPDATE_DEFAULTS` 是否被改成占位值 |

## 九、当前产物状态（留档）

- 仓库：https://github.com/appleszhouwenjun2025/mp4-to-gif
- **线上最新 Release：v1.14.0**（已发布，Latest）：https://github.com/appleszhouwenjun2025/mp4-to-gif/releases/tag/v1.14.0
- v1.14.0 便携包：`MP4ToGIF-1.14.0-win-x64.zip`，201,406,472 字节，sha256 `88c7d5d6241fc540673fd9f01c312d0f8d2e932ac62e8d39a15d90517504ab58`。
- **v1.15.0 尚未打包、尚未发版**：本轮代码（导入序列 / 片段编码 / 调度资源 9 项）已在云端通过静态校验与 ffmpeg 命令链路验证，但云端无 wine / NSIS，出不了 Windows 包；需在 Windows 本机按下节流程出包并真机复核后再发版。

## 十、v1.15.0 本机重打包清单

> 前置：Windows 10/11 x64、Node.js 18+（含 npm）；首次打包联网拉取 Electron 运行时。

1. **同步源码到本机**：把云端 `electron-app/` 全量拷到本机（重点是新增/改动的 `main.js`、`preload.js`、`package.json`、`lib/pure.js`、`lib/ziputil.js`、`app/index.html`、`test/pure.test.js`、`build-win.bat`、`electron-builder.yml`）。
2. **核对版本号一致**：`main.js` 的 `APP_VERSION` 与 `package.json` 的 `version` 均为 `1.15.0`；可在 `electron-app/` 下跑 `node test/pure.test.js`，13 组断言应全绿。
3. **出便携包**：在 `electron-app/` 目录双击 `build-win.bat`（或命令行执行其中的 `npm install` → `npx electron-packager ...`）。脚本会自动组装运行时目录、拷贝源码/`lib/`/页面/内置二进制并压缩。
   - 手动拷贝时**不要遗漏 `lib/`**（`pure.js`、`ziputil.js`），缺了主进程 `require` 直接报错。
4. **真机复核新入口**（解压 `dist\MP4ToGIF-win32-x64.zip` 运行 `MP4ToGIF.exe`）：
   - 解压 ZIP 导入视频入队；剪贴板直接载入（文本路径 / 图片）；图片序列合成 GIF/APNG/WebP；结果卡片「拆帧导出序列」并可选打包 ZIP。
   - 设置里切换重名策略（覆盖/跳过/改名）与进程优先级档位；切一段切片看关键帧对齐表现。
5. **重命名留档**：把 `dist\MP4ToGIF-win32-x64.zip` 改名为 `MP4ToGIF-1.15.0-win-x64.zip`，放到 `dist-package/`；记录字节数与 sha256（`certutil -hashfile <包> SHA256`）。
6. **发版**：真机闭环通过后，用 `release.sh`（或手动新建 Release `v1.15.0`）上传便携包；发版属不可逆外部动作，确认无误再执行。
