"use client";

import { useEffect, useState, useCallback } from "react";
import QRCode from "qrcode";

interface LanInfo {
  port: number;
  ips: string[];
  urls: string[];
  isPackaged: boolean;
  appVersion: string;
}

interface FirewallStatus {
  ok: boolean;
  issue?: "no-lan-ip" | "firewall-blocked";
  port?: number;
  profiles?: string;
  title?: string;
  detail?: string;
  unknown?: boolean;
}

interface LanQrModalProps {
  open: boolean;
  onClose: () => void;
}

export default function LanQrModal({ open, onClose }: LanQrModalProps) {
  const [lanInfo, setLanInfo] = useState<LanInfo | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [qrDataUrl, setQrDataUrl] = useState<string>("");
  const [fwStatus, setFwStatus] = useState<FirewallStatus | null>(null);
  const [checkingFw, setCheckingFw] = useState(false);
  const [openingPort, setOpeningPort] = useState(false);
  const [actionMsg, setActionMsg] = useState<string>("");
  const [copied, setCopied] = useState(false);

  const loadInfo = useCallback(async () => {
    const api = (window as unknown as { electronAPI?: { lan?: { getInfo: () => Promise<LanInfo> } } }).electronAPI;
    if (!api?.lan) {
      const origin = window.location.origin;
      setLanInfo({ port: Number(window.location.port) || 3000, ips: [window.location.hostname], urls: [origin], isPackaged: false, appVersion: "" });
      return;
    }
    const info = await api.lan.getInfo();
    setLanInfo(info);
    setSelectedIdx(0);
    setFwStatus(null);
  }, []);

  const handleDiagnose = async () => {
    const api = (window as unknown as { electronAPI?: { lan?: { checkFirewall: () => Promise<FirewallStatus> } } }).electronAPI;
    if (!api?.lan) return;
    setCheckingFw(true);
    setActionMsg("");
    try {
      const fw = await api.lan.checkFirewall();
      setFwStatus(fw);
    } finally {
      setCheckingFw(false);
    }
  };

  useEffect(() => {
    if (open) {
      setActionMsg("");
      loadInfo();
    }
  }, [open, loadInfo]);

  const activeUrl = lanInfo?.urls?.[selectedIdx] || "";

  useEffect(() => {
    if (!activeUrl) {
      setQrDataUrl("");
      return;
    }
    QRCode.toDataURL(activeUrl, { width: 220, margin: 2, color: { dark: "#111112", light: "#ffffff" } })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(""));
  }, [activeUrl]);

  const handleOpenPort = async () => {
    const api = (window as unknown as { electronAPI?: { lan?: { openFirewallPort: () => Promise<{ ok: boolean; message?: string }>; checkFirewall: () => Promise<FirewallStatus> } } }).electronAPI;
    if (!api?.lan) return;
    setOpeningPort(true);
    setActionMsg("");
    try {
      const res = await api.lan.openFirewallPort();
      setActionMsg(res.message || (res.ok ? "已尝试放行端口" : "放行失败"));
      const fw = await api.lan.checkFirewall();
      setFwStatus(fw);
    } finally {
      setOpeningPort(false);
    }
  };

  const handleCopy = async () => {
    if (!activeUrl) return;
    await navigator.clipboard.writeText(activeUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border border-white/10 bg-[#1a1a1d] p-5 text-[#e4e4e7] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-white">手机扫码局域网访问</h2>
              {lanInfo?.appVersion && (
                <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px] text-[#a1a1aa]">
                  v{lanInfo.appVersion}
                </span>
              )}
            </div>
            <p className="text-xs text-[#a1a1aa]">请确保手机与电脑连接在同一个 Wi-Fi / 局域网下</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#a1a1aa] transition hover:bg-white/10 hover:text-white"
            aria-label="关闭"
          >
            ✕
          </button>
        </div>

        <div className="flex flex-col items-center gap-3 rounded-xl bg-black/30 p-4">
          {qrDataUrl ? (
            <img src={qrDataUrl} alt="局域网访问二维码" className="h-[220px] w-[220px] rounded-xl bg-white p-2" />
          ) : (
            <div className="flex h-[220px] w-[220px] items-center justify-center rounded-xl bg-white/5 text-xs text-[#a1a1aa]">
              {lanInfo && lanInfo.urls.length === 0 ? "未检测到可用局域网 IP" : "正在生成二维码..."}
            </div>
          )}

          {lanInfo && lanInfo.urls.length > 1 && (
            <div className="flex flex-wrap justify-center gap-1.5">
              {lanInfo.ips.map((ip, idx) => (
                <button
                  key={ip}
                  type="button"
                  onClick={() => setSelectedIdx(idx)}
                  className={`rounded-md px-2.5 py-1 text-xs transition ${
                    idx === selectedIdx ? "bg-blue-600 text-white" : "bg-white/10 text-[#d4d4d8] hover:bg-white/20"
                  }`}
                >
                  {ip}
                </button>
              ))}
            </div>
          )}

          {activeUrl && (
            <div className="flex w-full items-center gap-2 rounded-lg border border-white/10 bg-black/40 px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-[#d4d4d8]">{activeUrl}</span>
              <button
                type="button"
                onClick={handleCopy}
                className="shrink-0 rounded bg-white/10 px-2 py-1 text-xs text-white transition hover:bg-white/20"
              >
                {copied ? "已复制" : "复制"}
              </button>
            </div>
          )}
        </div>

        {/* 连接与防火墙诊断 */}
        <div className="mt-4 space-y-2">
          {!fwStatus && !checkingFw && (
            <div className="flex items-center justify-between rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs text-[#d4d4d8]">
              <span>端口 {lanInfo?.port} 已监听，扫码即可访问</span>
              <button
                type="button"
                onClick={handleDiagnose}
                className="shrink-0 rounded bg-white/10 px-2.5 py-1 text-xs text-amber-300 transition hover:bg-white/20"
              >
                打不开？点此诊断
              </button>
            </div>
          )}

          {checkingFw ? (
            <div className="rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs text-[#a1a1aa]">
              正在检测本机防火墙与端口 {lanInfo?.port} 状态...
            </div>
          ) : fwStatus && !fwStatus.ok ? (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
              <div className="font-semibold text-amber-300">⚠️ {fwStatus.title}</div>
              <p className="mt-1 leading-relaxed text-amber-100/90">{fwStatus.detail}</p>
              {fwStatus.issue === "firewall-blocked" && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={openingPort}
                    onClick={handleOpenPort}
                    className="rounded-md bg-amber-500 px-3 py-1.5 font-medium text-black transition hover:bg-amber-400 disabled:opacity-50"
                  >
                    {openingPort ? "正在请求权限..." : `一键放行 ${fwStatus.port} 端口`}
                  </button>
                  <span className="text-[11px] text-amber-200/80">
                    或手动在 Windows 防火墙入站规则中放行 TCP {fwStatus.port}
                  </span>
                </div>
              )}
              {actionMsg && <p className="mt-1.5 text-[11px] text-white">{actionMsg}</p>}
            </div>
          ) : (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              ✅ 端口 {lanInfo?.port} 监听正常。若手机仍无法打开，请检查路由器是否开启“AP 隔离”，或确认防火墙已放行 TCP {lanInfo?.port} 端口。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
