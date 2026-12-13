// AV Manager 桌面壳：启动内置 Next standalone 服务并加载窗口
// - 开发模式：若 127.0.0.1:3000 已有服务（next dev），直接开窗口连上去
// - 打包模式：自动挑空闲端口，spawn standalone server.js（ELECTRON_RUN_AS_NODE 使
//   Electron 的 node 二进制以纯 Node 模式运行），等待就绪后开窗口
// - 数据目录固定在 %APPDATA%/AV Manager/userData（安装到 Program Files 也可写）
const { app, BrowserWindow, dialog, shell, ipcMain } = require("electron");
const { spawn, execFile } = require("child_process");
const os = require("os");
const net = require("net");
const http = require("http");
const path = require("path");
const fs = require("fs");
const { autoUpdater } = require("electron-updater");

const DEV_URL = "http://127.0.0.1:3000";
const PORT_SCAN_START = 3000;
// 首次启动可能被杀毒软件全量扫描拖慢，放宽到 120s
const SERVER_READY_TIMEOUT_MS = 120 * 1000;

let serverProcess = null;
let mainWindow = null;
let serverLogPath = null;
let activePort = PORT_SCAN_START;

const gotSingleInstanceLock = app.requestSingleInstanceLock();

// 原生文件夹选择对话框（渲染进程通过 preload 的 electronAPI.selectFolder 调用）
ipcMain.handle("dialog:select-folder", async () => {
  const result = await dialog.showOpenDialog({
    title: "选择影片文件夹",
    properties: ["openDirectory"],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, path: null };
  }
  return { canceled: false, path: result.filePaths[0] };
});

function sendUpdaterStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("updater:status", payload);
  }
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    sendUpdaterStatus({ status: "checking" });
  });
  autoUpdater.on("update-available", (info) => {
    sendUpdaterStatus({
      status: "available",
      version: info.version,
      releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : "",
    });
  });
  autoUpdater.on("update-not-available", (info) => {
    sendUpdaterStatus({ status: "not-available", version: info?.version });
  });
  autoUpdater.on("download-progress", (progress) => {
    sendUpdaterStatus({
      status: "downloading",
      percent: Math.round(progress.percent || 0),
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    sendUpdaterStatus({ status: "downloaded", version: info.version });
  });
  autoUpdater.on("error", (err) => {
    sendUpdaterStatus({
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  });
}

ipcMain.handle("updater:check", async () => {
  if (!app.isPackaged) {
    return { ok: false, reason: "dev-mode", message: "开发模式下不检查自动更新" };
  }
  try {
    const res = await autoUpdater.checkForUpdates();
    return { ok: true, version: res?.updateInfo?.version };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("updater:download", async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("updater:install", () => {
  autoUpdater.quitAndInstall(false, true);
});

function getLanIps() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === "IPv4" && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  // 优先排列常见局域网段
  ips.sort((a, b) => {
    const score = (ip) => (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : 2);
    return score(a) - score(b);
  });
  return ips;
}

ipcMain.handle("lan:info", async () => {
  const ips = getLanIps();
  return {
    port: activePort,
    ips,
    urls: ips.map((ip) => `http://${ip}:${activePort}`),
    isPackaged: app.isPackaged,
    appVersion: app.getVersion(),
  };
});

function runPowershell(command) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { timeout: 6000 },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: (stdout || "").trim(), stderr: (stderr || "").trim() });
      }
    );
  });
}

ipcMain.handle("lan:check-firewall", async () => {
  const ips = getLanIps();
  if (ips.length === 0) {
    return {
      ok: false,
      issue: "no-lan-ip",
      title: "未检测到局域网 IP",
      detail: "当前电脑未连接到 Wi-Fi 或有线局域网，手机无法访问。",
    };
  }
  if (process.platform !== "win32") {
    return { ok: true, firewallEnabled: false, portAllowed: true };
  }
  const psCmd = `
    $profiles = Get-NetFirewallProfile -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq $true } | Select-Object -ExpandProperty Name;
    $rules = Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -eq '${activePort}' -and $_.Protocol -eq 'TCP' };
    $allowed = $false;
    if ($rules) {
      foreach ($r in $rules) {
        $fw = Get-NetFirewallRule -AssociatedNetFirewallPortFilter $r -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' };
        if ($fw) { $allowed = $true; break }
      }
    }
    Write-Output ("PROFILES=" + ($profiles -join ','));
    Write-Output ("ALLOWED=" + $allowed);
  `;
  const res = await runPowershell(psCmd);
  if (!res.ok) {
    return {
      ok: true,
      unknown: true,
      port: activePort,
      detail: `无法自动读取防火墙状态，若手机打不开，请放行 TCP ${activePort} 端口。`,
    };
  }
  const profilesMatch = res.stdout.match(/PROFILES=(.*)/);
  const allowedMatch = res.stdout.match(/ALLOWED=(True|False)/i);
  const activeProfiles = profilesMatch ? profilesMatch[1].trim() : "";
  const portAllowed = allowedMatch ? allowedMatch[1].toLowerCase() === "true" : false;
  const firewallEnabled = activeProfiles.length > 0;

  if (firewallEnabled && !portAllowed) {
    return {
      ok: false,
      issue: "firewall-blocked",
      port: activePort,
      profiles: activeProfiles,
      title: `Windows 防火墙可能拦截了 ${activePort} 端口`,
      detail: `当前防火墙（${activeProfiles}）已开启，且未检测到 TCP ${activePort} 入站放行规则。`,
    };
  }

  return {
    ok: true,
    port: activePort,
    firewallEnabled,
    portAllowed,
  };
});

ipcMain.handle("lan:open-firewall-port", async () => {
  if (process.platform !== "win32") return { ok: false, message: "仅支持 Windows" };
  const ruleName = `AV Manager LAN ${activePort}`;
  const netshArgs = `advfirewall firewall add rule name="${ruleName}" dir=in action=allow protocol=TCP localport=${activePort}`;
  const psCmd = `Start-Process -FilePath 'netsh' -ArgumentList '${netshArgs}' -Verb RunAs -Wait`;
  const res = await runPowershell(psCmd);
  return { ok: res.ok, message: res.ok ? `已请求放行端口 ${activePort}` : res.stderr || "用户取消或权限不足" };
});

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function probePortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function pickFreePort(startPort) {
  let port = startPort;
  // 最多向后探测 20 个端口，全部占用则放弃
  for (let i = 0; i < 20; i++) {
    if (await probePortFree(port)) return port;
    port += 1;
  }
  throw new Error(`无可用端口（${startPort} - ${port}）`);
}

function httpOk(url, timeoutMs) {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      response.resume();
      resolve(Boolean(response.statusCode && response.statusCode < 500));
    });
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
  });
}

async function waitForServer(url, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await httpOk(url, 1500)) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`服务启动超时：${url}`);
}

function logServer(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    if (serverLogPath) fs.appendFileSync(serverLogPath, line, "utf-8");
  } catch {}
  console.error(line);
}

function getServerBase() {
  // 打包后 standalone 位于 resources/app；开发态直接用仓库内 .next/standalone
  return app.isPackaged
    ? path.join(process.resourcesPath, "app")
    : path.join(__dirname, "..", ".next", "standalone");
}

function startServer(port) {
  const serverBase = getServerBase();
  const serverJs = path.join(serverBase, "server.js");
  if (!fs.existsSync(serverJs)) {
    throw new Error(`未找到服务入口：${serverJs}，请先执行 npm run build && npm run pack:standalone`);
  }

  const dataRoot = app.getPath("userData"); // %APPDATA%/AV Manager
  fs.mkdirSync(dataRoot, { recursive: true });
  serverLogPath = path.join(dataRoot, "server.log");
  logServer(`启动服务：port=${port}, entry=${serverJs}, dataRoot=${dataRoot}`);

  serverProcess = spawn(process.execPath, [serverJs], {
    cwd: dataRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      USER_DATA_PATH: path.join(dataRoot, "userData"),
      PORT: String(port),
      HOSTNAME: "0.0.0.0",
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  serverProcess.stdout.on("data", (chunk) => logServer(`[stdout] ${chunk}`));
  serverProcess.stderr.on("data", (chunk) => logServer(`[stderr] ${chunk}`));
  serverProcess.on("error", (error) => {
    logServer(`spawn 失败：${error.message}`);
  });
  serverProcess.on("exit", (code) => {
    logServer(`服务进程退出：code=${code}`);
    serverProcess = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      dialog.showErrorBox(
        "AV Manager",
        `后台服务已退出（code ${code}）。详情见日志：${path.join(dataRoot, "server.log")}`
      );
      app.quit();
    }
  });
}

function stopServer() {
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
}

function createWindow(url, iconPath) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#111112",
    autoHideMenuBar: true,
    title: "AV Manager",
    icon: iconPath,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: false,
    },
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#111112",
      symbolColor: "#b4b5b9",
      height: 48,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: "deny" };
  });
  mainWindow.loadURL(url);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  const iconPath = path.join(getServerBase(), "public", "icon.ico");

  try {
    // 开发模式：仅未打包时，若 3000 端口已有活着的 next dev 就直接连。
    // 打包模式一律走端口探测，防止 3000 被无关程序占用时误连。
    if (!app.isPackaged && (await httpOk(DEV_URL, 1200))) {
      activePort = 3000;
      createWindow(DEV_URL, iconPath);
      return;
    }

    const port = await pickFreePort(PORT_SCAN_START);
    activePort = port;
    const url = `http://127.0.0.1:${port}`;
    startServer(port);
    await waitForServer(url, SERVER_READY_TIMEOUT_MS);
    setupAutoUpdater();
    createWindow(url, iconPath);
    if (app.isPackaged) {
      setTimeout(() => {
        autoUpdater.checkForUpdates().catch(() => {});
      }, 3000);
    }
  } catch (error) {
    stopServer();
    const logHint = serverLogPath ? `\n日志：${serverLogPath}` : "";
    dialog.showErrorBox("AV Manager", `启动失败：${error instanceof Error ? error.message : String(error)}${logHint}`);
    app.quit();
  }
});

app.on("before-quit", stopServer);
app.on("window-all-closed", () => {
  stopServer();
  app.quit();
});
