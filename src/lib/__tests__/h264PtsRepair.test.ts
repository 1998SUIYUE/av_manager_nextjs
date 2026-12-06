import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  analyze,
  buildRepair,
  writeInPlace,
  writeNewFile,
  rollbackInPlace,
  ensureH264TimestampsFixed,
  isMp4LikeContainer,
  NotApplicableError,
} from "@/lib/h264PtsRepair";

const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;

describe("isMp4LikeContainer", () => {
  it("matches MP4 family containers only", () => {
    expect(isMp4LikeContainer(".mp4")).toBe(true);
    expect(isMp4LikeContainer(".MOV")).toBe(true);
    expect(isMp4LikeContainer(".mkv")).toBe(false);
    expect(isMp4LikeContainer(".avi")).toBe(false);
  });
});

const describeWithFfmpeg = ffmpegAvailable ? describe : describe.skip;

describeWithFfmpeg("h264PtsRepair", () => {
  let dir: string;
  const paths: Record<string, string> = {};
  const run = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { windowsHide: true });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}\n${r.stderr.toString()}`);
    return r.stdout.toString();
  };
  const encode = (out: string) =>
    run("ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30000/1001:duration=3",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-bf", "3", "-y", out,
    ]);
  const firstPts = (file: string, n: number) =>
    run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", "-read_intervals", `%+#${n * 4}`, file])
      .trim().split(/\r?\n/).map((l) => Number(l.split(",")[0]));
  const videoMd5 = (file: string) => run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "md5", "-"]).trim();
  const frameCount = (file: string) => Number(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", file]).trim());
  // 整段解码必须零错误：偏移错了 ffprobe 仍可能退出码 0，这里以 stderr 为准
  const decodeClean = (file: string) => {
    const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { windowsHide: true });
    expect(r.stderr.toString()).toBe("");
    expect(r.status).toBe(0);
  };
  const topLevelTypes = (file: string) => {
    const fd = fs.openSync(file, "r");
    const size = fs.statSync(file).size;
    const h = Buffer.alloc(16);
    const types: string[] = [];
    let pos = 0;
    while (pos + 8 <= size) {
      fs.readSync(fd, h, 0, 16, pos);
      let s = h.readUInt32BE(0);
      if (s === 1) s = Number(h.readBigUInt64BE(8));
      else if (s === 0) s = size - pos;
      types.push(h.toString("latin1", 4, 8));
      pos += s;
    }
    fs.closeSync(fd);
    return types;
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "h264-pts-"));
    const good = path.join(dir, "good.mp4");
    encode(good); // ffmpeg 正常封装：带 ctts
    // 制造"有 B 帧但缺 ctts"的坏文件：经裸 H.264 重新封装后 ffmpeg 只会写 pts=dts
    const raw = path.join(dir, "raw.h264");
    run("ffmpeg", ["-v", "error", "-y", "-i", good, "-map", "0:v:0", "-c", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "h264", raw]);
    paths.broken = path.join(dir, "broken.mp4"); // moov 在尾部（IDPC 之外的常见布局）
    run("ffmpeg", ["-v", "error", "-y", "-r", "30000/1001", "-fflags", "+genpts", "-i", raw, "-c", "copy", paths.broken]);
    paths.brokenFast = path.join(dir, "broken-fast.mp4"); // moov 在头部（IDPC-013 的真实布局）
    run("ffmpeg", ["-v", "error", "-y", "-i", paths.broken, "-c", "copy", "-movflags", "+faststart", paths.brokenFast]);
    paths.good = good;
    paths.hevc = path.join(dir, "hevc.mp4");
    run("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=2", "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-y", paths.hevc]);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fixture sanity: the broken files really have non-monotonic frame pts and no ctts", async () => {
    for (const key of ["broken", "brokenFast"]) {
      const pts = firstPts(paths[key], 12);
      let monotonic = true;
      for (let i = 1; i < pts.length; i += 1) if (pts[i] <= pts[i - 1]) monotonic = false;
      expect(monotonic).toBe(false);
      expect((await analyze(paths[key], { sampleLimit: 400 })).hasCtts).toBe(false);
    }
    const end = topLevelTypes(paths.broken);
    expect(end[0]).toBe("ftyp");
    expect(end.indexOf("moov")).toBeGreaterThan(end.indexOf("mdat")); // moov 在 mdat 之后
    const fast = topLevelTypes(paths.brokenFast);
    expect(fast[0]).toBe("ftyp");
    expect(fast.indexOf("moov")).toBeLessThan(fast.indexOf("mdat")); // moov 在 mdat 之前
    const good = firstPts(paths.good, 12);
    for (let i = 1; i < good.length; i += 1) expect(good[i]).toBeGreaterThan(good[i - 1]);
  });

  it("diagnoses only files that have B-frames without ctts", async () => {
    const { diagnose } = await import("@/lib/h264PtsRepair");
    expect(diagnose(await analyze(paths.broken, { sampleLimit: 400 })).needFix).toBe(true);
    expect(diagnose(await analyze(paths.good, { sampleLimit: 400 })).needFix).toBe(false);
    await expect(analyze(paths.hevc)).rejects.toBeInstanceOf(NotApplicableError);
  });

  // 两种布局 × 两种写入方式，全部必须：解码零错误、pts 单调、包字节一致、帧数不变
  it.each([
    ["moov at end", "broken"],
    ["moov at front", "brokenFast"],
  ])("repairs in place (%s): lossless, monotonic pts, decodes cleanly, rollback restores exact bytes", async (_label, key) => {
    const working = path.join(dir, `inplace-${key}.mp4`);
    fs.copyFileSync(paths[key], working);
    const before = fs.readFileSync(working);
    const md5Before = videoMd5(working);
    const framesBefore = frameCount(working);

    const { needFix, newMoov, info } = await buildRepair(working);
    expect(needFix).toBe(true);
    await writeInPlace(working, info, newMoov);

    expect(fs.statSync(working).size).toBe(before.length + newMoov.length);
    expect(topLevelTypes(working)).toEqual([...topLevelTypes(paths[key]).map((t) => (t === "moov" ? "free" : t)), "moov"]);
    decodeClean(working);
    const pts = firstPts(working, 12);
    for (let i = 1; i < pts.length; i += 1) expect(pts[i]).toBeGreaterThan(pts[i - 1]);
    expect(videoMd5(working)).toBe(md5Before);
    expect(frameCount(working)).toBe(framesBefore);
    expect((await analyze(working)).hasCtts).toBe(true);

    await rollbackInPlace(working);
    expect(fs.readFileSync(working).equals(before)).toBe(true);
  });

  it.each([
    ["moov at end", "broken"],
    ["moov at front", "brokenFast"],
  ])("repairs into a new file (%s): moov stays in place, decodes cleanly, lossless", async (_label, key) => {
    const out = path.join(dir, `newfile-${key}.mp4`);
    const { needFix, newMoov, info } = await buildRepair(paths[key], { forNewFile: true });
    expect(needFix).toBe(true);
    writeNewFile(paths[key], info, newMoov, out);
    expect(topLevelTypes(out)).toEqual(topLevelTypes(paths[key]));
    decodeClean(out);
    expect(videoMd5(out)).toBe(videoMd5(paths[key]));
    expect(frameCount(out)).toBe(frameCount(paths[key]));
    const pts = firstPts(out, 12);
    for (let i = 1; i < pts.length; i += 1) expect(pts[i]).toBeGreaterThan(pts[i - 1]);
  });

  it("repairs a half-repaired file whose moov was renamed to free", async () => {
    const working = path.join(dir, "half-repaired.mp4");
    fs.copyFileSync(paths.brokenFast, working);
    const fd = fs.openSync(working, "r+");
    const size = fs.statSync(working).size;
    const h = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= size) {
      fs.readSync(fd, h, 0, 16, pos);
      let s = h.readUInt32BE(0);
      const hs = s === 1 ? 16 : 8;
      if (s === 1) s = Number(h.readBigUInt64BE(8));
      else if (s === 0) s = size - pos;
      if (h.toString("latin1", 4, 8) === "moov") {
        fs.writeSync(fd, Buffer.from("free", "latin1"), 0, 4, pos + 4);
        break;
      }
      pos += s > hs ? s : hs;
    }
    fs.closeSync(fd);

    const { needFix, info, newMoov } = await buildRepair(working);
    expect(needFix).toBe(true);
    expect(info.moov.type).toBe("moov");
    expect(newMoov.length).toBeGreaterThan(0);
    await writeInPlace(working, info, newMoov);
    decodeClean(working);
    const pts = firstPts(working, 12);
    for (let i = 1; i < pts.length; i += 1) expect(pts[i]).toBeGreaterThan(pts[i - 1]);
  });

  it("ensureH264TimestampsFixed is idempotent and reports fixed / ok", async () => {
    for (const key of ["broken", "brokenFast"]) {
      const working = path.join(dir, `ensure-${key}.mp4`);
      fs.copyFileSync(paths[key], working);
      const first = await ensureH264TimestampsFixed(working);
      expect(first.status).toBe("fixed");
      decodeClean(working);
      // 修复后 size/mtime 变化 → 新 key 重新探测 → 已有 ctts → ok
      expect((await ensureH264TimestampsFixed(working)).status).toBe("ok");
    }
    expect((await ensureH264TimestampsFixed(paths.good)).status).toBe("ok");
  });
});
