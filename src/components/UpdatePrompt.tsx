"use client";

import { useEffect, useState } from "react";

interface UpdaterStatus {
  status: "checking" | "available" | "not-available" | "downloading" | "downloaded" | "error";
  version?: string;
  releaseNotes?: string;
  percent?: number;
  message?: string;
}

export default function UpdatePrompt() {
  const [info, setInfo] = useState<UpdaterStatus | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const api = (window as unknown as {
      electronAPI?: {
        updater?: {
          onStatus: (cb: (payload: UpdaterStatus) => void) => () => void;
        };
      };
    }).electronAPI;

    if (!api?.updater?.onStatus) return;
    const unsubscribe = api.updater.onStatus((payload) => {
      if (payload.status === "available" || payload.status === "downloading" || payload.status === "downloaded" || payload.status === "error") {
        setDismissed(false);
        setInfo(payload);
      }
    });
    return unsubscribe;
  }, []);

  if (!info || dismissed) return null;

  const handleDownload = async () => {
    const api = (window as unknown as { electronAPI?: { updater?: { download: () => Promise<unknown> } } }).electronAPI;
    await api?.updater?.download();
  };

  const handleInstall = async () => {
    const api = (window as unknown as { electronAPI?: { updater?: { install: () => Promise<unknown> } } }).electronAPI;
    await api?.updater?.install();
  };

  return (
    <div className="fixed bottom-5 right-5 z-50 w-80 rounded-xl border border-white/15 bg-[#1a1a1d]/95 p-4 text-sm text-[#e4e4e7] shadow-2xl backdrop-blur-md">
      {info.status === "available" && (
        <>
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white">发现新版本 v{info.version}</span>
            <button type="button" onClick={() => setDismissed(true)} className="text-xs text-[#a1a1aa] hover:text-white">
              ✕
            </button>
          </div>
          <p className="mt-1 text-xs text-[#a1a1aa]">点击立即更新，程序将在后台自动下载并准备安装。</p>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="rounded-lg bg-white/10 px-3 py-1.5 text-xs text-[#d4d4d8] hover:bg-white/20"
            >
              稍后
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
            >
              立即更新
            </button>
          </div>
        </>
      )}

      {info.status === "downloading" && (
        <>
          <div className="font-semibold text-white">正在下载更新... {info.percent ?? 0}%</div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full bg-blue-500 transition-all duration-200"
              style={{ width: `${info.percent ?? 0}%` }}
            />
          </div>
        </>
      )}

      {info.status === "downloaded" && (
        <>
          <div className="font-semibold text-emerald-400">新版本 v{info.version} 已就绪</div>
          <p className="mt-1 text-xs text-[#a1a1aa]">点击下方按钮立即重启并完成安装。</p>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="rounded-lg bg-white/10 px-3 py-1.5 text-xs text-[#d4d4d8] hover:bg-white/20"
            >
              退出时安装
            </button>
            <button
              type="button"
              onClick={handleInstall}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
            >
              立即重启安装
            </button>
          </div>
        </>
      )}

      {info.status === "error" && (
        <>
          <div className="flex items-center justify-between">
            <span className="font-semibold text-rose-400">更新检查失败</span>
            <button type="button" onClick={() => setDismissed(true)} className="text-xs text-[#a1a1aa] hover:text-white">
              ✕
            </button>
          </div>
          <p className="mt-1 break-all text-xs text-[#a1a1aa]">{info.message || "网络异常，请稍后重试"}</p>
        </>
      )}
    </div>
  );
}
