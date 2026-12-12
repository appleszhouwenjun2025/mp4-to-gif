const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("api", {
  isElectron: true,
  getPathForFile: function (f) { try { return webUtils.getPathForFile(f) || ""; } catch (e) { return ""; } },
  pickFile: function () { return ipcRenderer.invoke("pick-file"); },
  convert: function (payload) { return ipcRenderer.invoke("convert", payload); },
  onProgress: function (cb) {
    var handler = function (_e, data) { cb(data); };
    ipcRenderer.on("progress", handler);
    return function () { ipcRenderer.removeListener("progress", handler); };
  },
  saveFile: function (srcPath, defaultName) {
    return ipcRenderer.invoke("save-file", { srcPath: srcPath, defaultName: defaultName });
  },
  cancel: function () { return ipcRenderer.invoke("cancel"); },
  appInfo: function () { return ipcRenderer.invoke("app-info"); },
  openPath: function (p) { return ipcRenderer.invoke("open-path", p); },
  pickOutputDir: function () { return ipcRenderer.invoke("pick-output-dir"); },
  listFavDirs: function () { return ipcRenderer.invoke("list-fav-dirs"); },
  addFavDir: function (dir) { return ipcRenderer.invoke("add-fav-dir", dir); },
  removeFavDir: function (dir) { return ipcRenderer.invoke("remove-fav-dir", dir); },
  saveText: function (defaultName, content) { return ipcRenderer.invoke("save-text", { defaultName: defaultName, content: content }); },
  listRecent: function () { return ipcRenderer.invoke("list-recent"); },
  recordRecent: function (f) { return ipcRenderer.invoke("record-recent", f); },
  reverseExport: function (data) { return ipcRenderer.invoke("reverse-export", data); },
  getUpdateConfig: function () { return ipcRenderer.invoke("get-update-config"); },
  saveUpdateConfig: function (cfg) { return ipcRenderer.invoke("save-update-config", cfg); },
  checkUpdate: function () { return ipcRenderer.invoke("check-update"); },
  downloadUpdate: function (data) { return ipcRenderer.invoke("download-update", data); },
  applyUpdate: function (data) { return ipcRenderer.invoke("apply-update", data); },
  onUpdateProgress: function (cb) {
    var handler = function (_e, data) { cb(data); };
    ipcRenderer.on("update-progress", handler);
    return function () { ipcRenderer.removeListener("update-progress", handler); };
  },
  openExternal: function (url) { return ipcRenderer.invoke("open-external", url); },
  fetchWebVideo: function (data) { return ipcRenderer.invoke("fetch-web-video", data); },
  probeWebMeta: function (data) { return ipcRenderer.invoke("probe-web-meta", data); },
  fetchWebBatch: function (data) { return ipcRenderer.invoke("fetch-web-batch", data); },
  pickFolder: function () { return ipcRenderer.invoke("pick-folder"); },
  getAppSettings: function () { return ipcRenderer.invoke("get-app-settings"); },
  saveAppSettings: function (cfg) { return ipcRenderer.invoke("save-app-settings", cfg); },
  notify: function (data) { return ipcRenderer.invoke("notify", data); },
  clearCache: function () { return ipcRenderer.invoke("clear-cache"); },
  probeMirrors: function (data) { return ipcRenderer.invoke("probe-mirrors", data); },
  onWebProgress: function (cb) {
    var handler = function (_e, data) { cb(data); };
    ipcRenderer.on("web-progress", handler);
    return function () { ipcRenderer.removeListener("web-progress", handler); };
  },
  splitCourse: function (data) { return ipcRenderer.invoke("split-course", data); },
  fileFingerprints: function (paths) { return ipcRenderer.invoke("file-fingerprints", paths); },
  writeLog: function (data) { return ipcRenderer.invoke("write-log", data); },
  convertAnim: function (data) { return ipcRenderer.invoke("convert-anim", data); },
  importZip: function () { return ipcRenderer.invoke("import-zip"); },
  pickImagesDir: function () { return ipcRenderer.invoke("pick-images-dir"); },
  imagesToGif: function (data) { return ipcRenderer.invoke("images-to-gif", data); },
  extractFrames: function (data) { return ipcRenderer.invoke("extract-frames", data); },
  readClipboard: function () { return ipcRenderer.invoke("read-clipboard"); },
  pickLogoImage: function () { return ipcRenderer.invoke("pick-logo-image"); },
  pickSubtitleFile: function () { return ipcRenderer.invoke("pick-subtitle-file"); },
  extractAudio: function (data) { return ipcRenderer.invoke("extract-audio", data); },
  probeScenes: function (data) { return ipcRenderer.invoke("probe-scenes", data); },
  exportSegments: function (data) { return ipcRenderer.invoke("export-segments", data); },
  checkDiskSpace: function (data) { return ipcRenderer.invoke("check-disk-space", data); },
  systemPressure: function () { return ipcRenderer.invoke("system-pressure"); },
  metaCacheGet: function (paths) { return ipcRenderer.invoke("meta-cache-get", paths); },
  metaCacheSet: function (entries) { return ipcRenderer.invoke("meta-cache-set", entries); },
  onSegmentProgress: function (cb) {
    var handler = function (_e, data) { cb(data); };
    ipcRenderer.on("segment-progress", handler);
    return function () { ipcRenderer.removeListener("segment-progress", handler); };
  },
  onCourseProgress: function (cb) {
    var handler = function (_e, data) { cb(data); };
    ipcRenderer.on("course-progress", handler);
    return function () { ipcRenderer.removeListener("course-progress", handler); };
  }
});
