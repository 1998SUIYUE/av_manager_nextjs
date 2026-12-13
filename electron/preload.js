// 渲染进程桥：仅暴露最小能力面
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  isElectron: true,
  selectFolder: async () => {
    const result = await ipcRenderer.invoke("dialog:select-folder");
    return result && !result.canceled ? result.path : null;
  },
  updater: {
    check: () => ipcRenderer.invoke("updater:check"),
    download: () => ipcRenderer.invoke("updater:download"),
    install: () => ipcRenderer.invoke("updater:install"),
    onStatus: (callback) => {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("updater:status", handler);
      return () => ipcRenderer.removeListener("updater:status", handler);
    },
  },
  lan: {
    getInfo: () => ipcRenderer.invoke("lan:info"),
    checkFirewall: () => ipcRenderer.invoke("lan:check-firewall"),
    openFirewallPort: () => ipcRenderer.invoke("lan:open-firewall-port"),
  },
});
