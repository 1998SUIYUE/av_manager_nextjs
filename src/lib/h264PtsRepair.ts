// H.264 MP4 时间戳无损修复（服务端 + CLI 共用，只依赖 node 内置模块）
//
// 适用缺陷：视频有 B 帧，但容器没有 ctts 盒子（pts == dts，时间戳按解码序给出），
// 浏览器按 pts 排帧时画面抽搐 / 左右晃动。
// 修法：解析码流每帧 slice 头的 pic_order_cnt_lsb，算出真实显示序，重建 ctts / elst，
// 只重写 moov（追加新 moov 到文件末尾，旧 moov 改为 free），码流一个字节不动，崩溃安全、可回滚。

import fs from "node:fs";

export const MP4_LIKE_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".mp4v"]);
export function isMp4LikeContainer(ext: string): boolean {
  return MP4_LIKE_EXTENSIONS.has(ext.toLowerCase());
}

/** 结构正常/不适用，不是错误 */
export class NotApplicableError extends Error {}

// ---------- 位读取 / Exp-Golomb ----------
class BitReader {
  private readonly b: Buffer;
  private p = 0;
  constructor(b: Buffer) {
    this.b = b;
  }
  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      const byte = this.b[this.p >> 3] ?? 0;
      v = (v << 1) | ((byte >> (7 - (this.p & 7))) & 1);
      this.p += 1;
    }
    return v >>> 0;
  }
  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) {
      zeros += 1;
      if (zeros > 31) throw new Error("ue(v) 溢出");
    }
    return zeros === 0 ? 0 : 2 ** zeros - 1 + this.u(zeros);
  }
  se(): number {
    const k = this.ue();
    return k % 2 === 0 ? -(k / 2) : (k + 1) / 2;
  }
}
function stripEpb(buf: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < buf.length; i += 1) {
    if (i >= 2 && buf[i] === 3 && buf[i - 1] === 0 && buf[i - 2] === 0) continue;
    out.push(buf[i]);
  }
  return Buffer.from(out);
}
const minOf = (a: number[]): number => a.reduce((m, v) => (v < m ? v : m), Infinity);
const maxOf = (a: number[]): number => a.reduce((m, v) => (v > m ? v : m), -Infinity);

// ---------- SPS：只解析 slice 头解析需要的字段 ----------
export interface SpsInfo {
  log2MaxFrameNum: number;
  picOrderCntType: number;
  log2MaxPicOrderCntLsb: number;
  frameMbsOnlyFlag: number;
  separateColourPlaneFlag: number;
}
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
function parseSps(nal: Buffer): SpsInfo {
  const r = new BitReader(stripEpb(nal.subarray(1)));
  const profileIdc = r.u(8);
  r.u(8);
  r.u(8);
  r.ue(); // seq_parameter_set_id
  let separateColourPlaneFlag = 0;
  if (HIGH_PROFILES.has(profileIdc)) {
    const chromaFormatIdc = r.ue();
    if (chromaFormatIdc === 3) separateColourPlaneFlag = r.u(1);
    r.ue(); // bit_depth_luma_minus8
    r.ue(); // bit_depth_chroma_minus8
    r.u(1); // qpprime_y_zero_transform_bypass_flag
    if (r.u(1)) {
      // seq_scaling_matrix_present_flag
      for (let i = 0; i < (chromaFormatIdc === 3 ? 12 : 8); i += 1) {
        if (!r.u(1)) continue;
        const size = i < 6 ? 16 : 64;
        let last = 8;
        let next = 8;
        for (let j = 0; j < size; j += 1) {
          if (next !== 0) next = (last + r.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  const log2MaxFrameNum = r.ue() + 4;
  const picOrderCntType = r.ue();
  let log2MaxPicOrderCntLsb = 0;
  if (picOrderCntType === 0) log2MaxPicOrderCntLsb = r.ue() + 4;
  r.ue(); // max_num_ref_frames
  r.u(1); // gaps_in_frame_num_value_allowed_flag
  r.ue(); // pic_width_in_mbs_minus1
  r.ue(); // pic_height_in_map_units_minus1
  const frameMbsOnlyFlag = r.u(1);
  return { log2MaxFrameNum, picOrderCntType, log2MaxPicOrderCntLsb, frameMbsOnlyFlag, separateColourPlaneFlag };
}

// ---------- 盒子树 ----------
export interface Box {
  type: string;
  children: Box[] | null;
  payload: Buffer;
}
export interface TopLevelBox {
  type: string;
  pos: number;
  size: number;
  headerSize: number;
}
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);
function parseBoxes(buf: Buffer, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    let headerSize = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) throw new Error(`损坏的盒子 ${type} @${pos}`);
    const box: Box = { type, children: null, payload: buf.subarray(pos + headerSize, pos + size) };
    if (CONTAINERS.has(type)) box.children = parseBoxes(buf, pos + headerSize, pos + size);
    boxes.push(box);
    pos += size;
  }
  return boxes;
}
function serializeBoxes(boxes: Box[]): Buffer {
  const parts: Buffer[] = [];
  for (const box of boxes) {
    const payload = box.children ? serializeBoxes(box.children) : box.payload;
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write(box.type, 4, 4, "latin1");
    parts.push(header, payload);
  }
  return Buffer.concat(parts);
}
const find = (boxes: Box[], type: string): Box | undefined => boxes.find((b) => b.type === type);
const child = (box: Box | undefined | null, type: string): Box | undefined =>
  box && box.children ? find(box.children, type) : undefined;
const cloneBox = (b: Box): Box => ({ type: b.type, children: b.children ? b.children.map(cloneBox) : null, payload: Buffer.from(b.payload) });
const isAvcTrack = (t: Box): boolean => {
  const stsd = child(child(child(child(t, "mdia"), "minf"), "stbl"), "stsd");
  return !!stsd && stsd.payload.toString("latin1", 12, 16) === "avc1";
};

async function readTopLevel(fh: fs.promises.FileHandle, fileSize: number): Promise<TopLevelBox[]> {
  const boxes: TopLevelBox[] = [];
  let pos = 0;
  const h = Buffer.alloc(16);
  while (pos + 8 <= fileSize) {
    await fh.read(h, 0, 16, pos);
    let size = h.readUInt32BE(0);
    const type = h.toString("latin1", 4, 8);
    let headerSize = 8;
    if (size === 1) {
      size = Number(h.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < headerSize || pos + size > fileSize) throw new Error(`损坏的顶层盒子 ${type} @${pos}`);
    boxes.push({ type, pos, size, headerSize });
    pos += size;
  }
  return boxes;
}

// ---------- 采样表 ----------
export interface Sample {
  offset: number;
  size: number;
  dts: number;
  poc: number | null;
  idr: boolean;
}
function readSamples(stbl: Box): { samples: Sample[]; dur: number; count: number } {
  const stsz = child(stbl, "stsz")?.payload;
  if (!stsz || stsz.readUInt32BE(4) !== 0) throw new NotApplicableError("固定样本大小（stsz sample_size≠0）不支持");
  const count = stsz.readUInt32BE(8);
  const sizes = stsz.subarray(12, 12 + count * 4);
  const stts = child(stbl, "stts")?.payload;
  if (!stts) throw new NotApplicableError("缺少 stts");
  const sttsCount = stts.readUInt32BE(4);
  // 按解码序把 stts 的 (样本数, 时长) 展开成每个样本的 dts；dur 取最后一条，用于表格末尾的外推
  const dtsTable: number[] = [];
  let dur = 0;
  for (let e = 0; e < sttsCount && dtsTable.length < count; e += 1) {
    const n = stts.readUInt32BE(8 + e * 8);
    dur = stts.readUInt32BE(12 + e * 8);
    for (let k = 0; k < n && dtsTable.length < count; k += 1) {
      dtsTable.push(dtsTable.length ? dtsTable[dtsTable.length - 1] + dur : 0);
    }
  }
  if (dtsTable.length !== count) throw new NotApplicableError("stts 样本数与 stsz 不符");
  const stsc = child(stbl, "stsc")?.payload;
  const offsetsBox = child(stbl, "co64") ?? child(stbl, "stco");
  if (!stsc || !offsetsBox) throw new NotApplicableError("缺少 stsc/co64/stco");
  const stscCount = stsc.readUInt32BE(4);
  const wide = offsetsBox.type === "co64";
  const chunkCount = offsetsBox.payload.readUInt32BE(4);
  const samples: Sample[] = [];
  let scIndex = 0;
  let inChunk = 0;
  let samplesPerChunk = 0;
  for (let chunk = 0; chunk < chunkCount && samples.length < count; chunk += 1) {
    while (scIndex < stscCount && stsc.readUInt32BE(8 + scIndex * 12) === chunk + 1) {
      samplesPerChunk = stsc.readUInt32BE(12 + scIndex * 12);
      scIndex += 1;
    }
    let offset = wide
      ? Number(offsetsBox.payload.readBigUInt64BE(8 + chunk * 8))
      : offsetsBox.payload.readUInt32BE(8 + chunk * 4);
    for (let k = 0; k < samplesPerChunk && samples.length < count; k += 1, inChunk += 1) {
      const size = sizes.readUInt32BE(inChunk * 4);
      samples.push({ offset, size, dts: dtsTable[inChunk], poc: null, idr: false });
      offset += size;
    }
  }
  if (samples.length !== count) throw new Error(`采样数不符：${samples.length} vs ${count}`);
  return { samples, dur, count };
}

// ---------- POC 提取（异步并行读；回绕状态为调用内局部变量，并发分析互不干扰） ----------
const READ_CONCURRENCY = 64;
async function extractPoc(
  fh: fs.promises.FileHandle,
  samples: Sample[],
  sps: SpsInfo,
  lengthSize: number,
  onProgress?: (done: number, total: number) => void
): Promise<void> {
  const maxLsb = 2 ** sps.log2MaxPicOrderCntLsb;
  const readSlice = async (s: Sample): Promise<{ lsb: number; idr: boolean } | null> => {
    const end = s.offset + s.size;
    const hdr = Buffer.alloc(64);
    let pos = s.offset; // 下一个 NAL 长度字段的绝对位置
    while (pos + lengthSize < end) {
      await fh.read(hdr, 0, Math.min(hdr.length, end - pos), pos);
      const len = lengthSize === 4 ? hdr.readUInt32BE(0) : lengthSize === 2 ? hdr.readUInt16BE(0) : hdr.readUInt8(0);
      pos += lengthSize;
      if (len < 2) return null;
      const nalType = hdr.readUInt8(lengthSize) & 0x1f;
      if (nalType === 1 || nalType === 5) {
        // 跳过 1 字节 NAL 头后解析 slice 头，直到 pic_order_cnt_lsb
        const r = new BitReader(stripEpb(hdr.subarray(lengthSize + 1)));
        r.ue(); // first_mb_in_slice
        r.ue(); // slice_type
        r.ue(); // pic_parameter_set_id
        r.u(sps.log2MaxFrameNum); // frame_num
        if (!sps.frameMbsOnlyFlag && r.u(1)) r.u(1); // field_pic_flag / bottom_field_flag
        if (sps.separateColourPlaneFlag) r.u(2);
        if (nalType === 5) r.ue(); // idr_pic_id
        return { lsb: r.u(sps.log2MaxPicOrderCntLsb), idr: nalType === 5 };
      }
      pos += len; // 跳过 SEI / AUD / SPS / PPS 等 NAL
    }
    return null;
  };
  let prevLsb = 0;
  let prevMsb = 0;
  let done = 0;
  for (let start = 0; start < samples.length; start += READ_CONCURRENCY) {
    const batch = samples.slice(start, start + READ_CONCURRENCY);
    const raw = await Promise.all(batch.map(readSlice));
    for (let k = 0; k < batch.length; k += 1, done += 1) {
      const item = raw[k];
      if (!item) continue;
      // H.264 8.2.1.1：pic_order_cnt_type == 0 的 msb 回绕（按解码序维护 prev）
      let msb = prevMsb;
      if (item.idr) msb = 0;
      else if (item.lsb < prevLsb && prevLsb - item.lsb >= maxLsb / 2) msb = prevMsb + maxLsb;
      else if (item.lsb > prevLsb && item.lsb - prevLsb > maxLsb / 2) msb = prevMsb - maxLsb;
      batch[k].poc = msb + item.lsb;
      batch[k].idr = item.idr;
      prevLsb = item.lsb;
      prevMsb = msb;
    }
    onProgress?.(done, samples.length);
  }
}

// ---------- 分析 ----------
export interface FileInfo {
  file: string;
  fileSize: number;
  moovInfo: TopLevelBox;
  moov: Box;
  stbl: Box;
  timescale: number;
  samples: Sample[];
  probed: Sample[]; // 实际提取过 POC 的样本（sampleLimit 截断）
  dur: number;
  count: number;
  hasCtts: boolean;
  sps: SpsInfo;
}
export async function analyze(file: string, options: { sampleLimit?: number; onProgress?: (done: number, total: number) => void } = {}): Promise<FileInfo> {
  const sampleLimit = options.sampleLimit ?? Infinity;
  const fh = await fs.promises.open(file, "r");
  try {
    const fileSize = (await fh.stat()).size;
    const top = await readTopLevel(fh, fileSize);
  let moovInfo = top.find((b) => b.type === "moov");
  if (!moovInfo) {
    // 半修复残局：旧 moov 被改名为 free（payload 以 mvhd 开头），末尾新 moov 尚未写入
    const head = Buffer.alloc(8);
    for (const b of top) {
      if (b.type !== "free") continue;
      await fh.read(head, 0, 8, b.pos + b.headerSize);
      if (head.toString("latin1", 4, 8) === "mvhd") { moovInfo = b; break; }
    }
  }
  if (!moovInfo) throw new NotApplicableError("没有 moov");
    if (top.some((b) => b.type === "moof")) throw new NotApplicableError("分片 MP4（moof）不支持");
    const moovBuf = Buffer.alloc(moovInfo.size);
    await fh.read(moovBuf, 0, moovBuf.length, moovInfo.pos);
    // free 内嵌的是旧 moov：还原类型后 parseBoxes 才会展开 children
  if (moovInfo.type === "free") moovBuf.write("moov", 4, 4, "latin1");
  const moov = parseBoxes(moovBuf, 0, moovBuf.length)[0];
    const trak = (moov.children ?? []).filter((b) => b.type === "trak").find(isAvcTrack);
    if (!trak) throw new NotApplicableError("不是 H.264（avc1）视频轨");
    const mdia = child(trak, "mdia");
    const stbl = child(child(mdia, "minf"), "stbl");
    const mdhd = child(mdia, "mdhd")?.payload;
    const stsd = child(stbl, "stsd")?.payload;
    if (!stbl || !mdhd || !stsd) throw new NotApplicableError("视频轨结构异常");
    const timescale = mdhd.readUInt32BE(mdhd.readUInt8(0) === 1 ? 20 : 12);
    const avcCAt = stsd.indexOf("avcC", 94);
    if (avcCAt < 0) throw new NotApplicableError("没有 avcC");
    const avcC = stsd.subarray(avcCAt + 4);
    const lengthSize = (avcC.readUInt8(4) & 3) + 1;
    if ((avcC.readUInt8(5) & 0x1f) < 1) throw new NotApplicableError("avcC 里没有 SPS");
    const spsLen = avcC.readUInt16BE(6);
    const sps = parseSps(avcC.subarray(8, 8 + spsLen));
    if (sps.picOrderCntType === 2) throw new NotApplicableError("POC type 2（显示序=解码序，无重排序）");
    if (sps.picOrderCntType !== 0) throw new NotApplicableError(`pic_order_cnt_type=${sps.picOrderCntType} 不支持`);
    const { samples, dur, count } = readSamples(stbl);
    const probed = samples.slice(0, Math.min(samples.length, sampleLimit));
    await extractPoc(fh, probed, sps, lengthSize, options.onProgress);
    return { file, fileSize, moovInfo, moov, stbl, timescale, samples, probed, dur, count, hasCtts: !!child(stbl, "ctts"), sps };
  } finally {
    await fh.close();
  }
}

// 解码序 → 显示序（POC/2；POC 以每个 IDR 为起点重新计数，跨 GOP 累加）
function computeDisplay(samples: Sample[]): number[] {
  const display: number[] = [];
  let base = 0;
  let maxSoFar = -1;
  for (const s of samples) {
    if (s.poc === null || !Number.isInteger(s.poc / 2)) throw new Error("有样本 POC 解析失败或为奇数");
    if (s.idr) base = maxSoFar + 1;
    const d = base + s.poc / 2;
    display.push(d);
    if (d > maxSoFar) maxSoFar = d;
  }
  if (new Set(display).size !== display.length) throw new Error("POC 出现重复显示序号");
  if (minOf(display) !== 0) throw new Error("POC 最小显示序号不为 0");
  return display;
}

export interface Diagnosis {
  display: number[];
  minOffset: number;
  maxOffset: number;
  anyReorder: boolean;
  needFix: boolean;
}
/** strict=true（全文件修复前）要求中间不缺帧 */
export function diagnose(info: FileInfo, options: { strict?: boolean } = {}): Diagnosis {
  const display = computeDisplay(info.probed);
  const offsets = display.map((d, i) => d - i);
  if (options.strict) {
    const seen = new Set(display);
    let innerMissing = 0;
    for (let i = 0; i < display.length - 32; i += 1) if (!seen.has(i)) innerMissing += 1;
    if (innerMissing > 0) throw new Error(`POC 中间缺 ${innerMissing} 帧`);
  }
  const anyReorder = minOf(offsets) !== 0 || maxOf(offsets) !== 0;
  return { display, minOffset: minOf(offsets), maxOffset: maxOf(offsets), anyReorder, needFix: !info.hasCtts && anyReorder };
}

// ---------- moov 重建 ----------
/**
 * @param options.inPlace true = 原地模式（新 moov 追加到文件末尾，数据不动，chunk 偏移保持不变）；
 *                        false = 写成新文件时 moov 留在原位，若 moov 在数据之前，moov 大小变化会移动 chunk 数据，需修正偏移
 */
export function buildFixedMoov(info: FileInfo, display: number[], shift: number, options: { inPlace?: boolean } = {}): Buffer {
  const inPlace = options.inPlace ?? true;
  const moov: Box = { type: info.moov.type, children: info.moov.children!.map(cloneBox), payload: Buffer.alloc(0) };
  const trak = moov.children!.filter((b) => b.type === "trak").find(isAvcTrack)!;
  const stbl = child(child(child(trak, "mdia"), "minf"), "stbl")!;
  const { samples, dur } = info;
  // 显示序第 n 帧的时间 = 解码序网格上第 n 个位置的 dts（兼容 stts 多条目 / 首帧不同时长）
  const dtsOf = (index: number): number => {
    const i = Math.min(index, samples.length - 1);
    return samples[i].dts + (index - i) * dur;
  };
  // ctts v0：pts-dts 的游程编码
  const runs: number[][] = [];
  for (let i = 0; i < samples.length; i += 1) {
    const off = dtsOf(display[i] + shift) - samples[i].dts;
    if (off < 0) throw new Error("内部错误：负 ctts 偏移");
    const last = runs[runs.length - 1];
    if (last && last[1] === off) last[0] += 1;
    else runs.push([1, off]);
  }
  const ctts = Buffer.alloc(16 + runs.length * 8);
  ctts.writeUInt32BE(0, 0); // version/flags
  ctts.writeUInt32BE(runs.length, 4);
  runs.forEach(([n, off], k) => {
    ctts.writeUInt32BE(n, 8 + k * 8);
    ctts.writeInt32BE(off, 12 + k * 8);
  });
  const cttsBox: Box = { type: "ctts", children: null, payload: ctts };
  const stssIdx = stbl.children!.findIndex((b) => b.type === "stss");
  stbl.children!.splice(stssIdx >= 0 ? stssIdx + 1 : 1, 0, cttsBox);
  for (let i = stbl.children!.length - 1; i >= 0; i -= 1) {
    if (stbl.children![i].type === "ctts" && stbl.children![i] !== cttsBox) stbl.children!.splice(i, 1);
  }
  // elst：media_time 指向显示序第 0 帧的 pts
  const elst = child(child(trak, "edts"), "elst");
  if (elst) {
    if (elst.payload.readUInt32BE(4) !== 1) throw new Error("elst 多条目不支持");
    const mediaTime = dtsOf(shift);
    if (elst.payload.readUInt8(0) === 1) elst.payload.writeBigInt64BE(BigInt(mediaTime), 16);
    else elst.payload.writeInt32BE(mediaTime, 12);
  }
  let buf = serializeBoxes([moov]);
  // moov 在数据之前时，moov 大小变化会移动 chunk 偏移（原地模式数据不动，无需修正）
  const offsetsBox = child(stbl, "co64") ?? child(stbl, "stco")!;
  const delta = buf.length - info.moovInfo.size;
  const firstOffset = offsetsBox.type === "co64"
    ? Number(offsetsBox.payload.readBigUInt64BE(8))
    : offsetsBox.payload.readUInt32BE(8);
  if (!inPlace && delta !== 0 && firstOffset > info.moovInfo.pos) {
    const n = offsetsBox.payload.readUInt32BE(4);
    for (let i = 0; i < n; i += 1) {
      if (offsetsBox.type === "co64") {
        const at = 8 + i * 8;
        offsetsBox.payload.writeBigUInt64BE(BigInt(Number(offsetsBox.payload.readBigUInt64BE(at)) + delta), at);
      } else {
        const at = 8 + i * 4;
        offsetsBox.payload.writeUInt32BE(offsetsBox.payload.readUInt32BE(at) + delta, at);
      }
    }
    buf = serializeBoxes([moov]);
  }
  return buf;
}

// ---------- 写入 ----------
function copyRange(input: number, output: number, from: number, to: number): void {
  const buf = Buffer.alloc(4 * 1024 * 1024);
  let pos = from;
  while (pos < to) {
    const n = fs.readSync(input, buf, 0, Math.min(buf.length, to - pos), pos);
    if (n <= 0) break;
    fs.writeSync(output, buf, 0, n);
    pos += n;
  }
}
export function writeNewFile(file: string, info: FileInfo, newMoov: Buffer, outPath: string): void {
  const out = fs.openSync(outPath, "w");
  const input = fs.openSync(file, "r");
  try {
    copyRange(input, out, 0, info.moovInfo.pos);
    fs.writeSync(out, newMoov);
    copyRange(input, out, info.moovInfo.pos + info.moovInfo.size, info.fileSize);
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(out);
    fs.closeSync(input);
  }
}
// 原地：把新 moov 追加到文件末尾，fsync 后再把旧 moov 的类型改成 free。
// 任何一步中断，文件都以"旧 moov 有效 + 末尾多余数据"的状态保持可播，不会损坏。
export async function writeInPlace(file: string, info: FileInfo, newMoov: Buffer): Promise<void> {
  const fh = await fs.promises.open(file, "r+");
  try {
    await fh.write(newMoov, 0, newMoov.length, info.fileSize);
    await fh.datasync();
    await fh.write(Buffer.from("free", "latin1"), 0, 4, info.moovInfo.pos + 4);
    await fh.datasync();
  } finally {
    await fh.close();
  }
}
export async function rollbackInPlace(file: string): Promise<void> {
  const fh = await fs.promises.open(file, "r+");
  try {
    const fileSize = (await fh.stat()).size;
    const top = await readTopLevel(fh, fileSize);
    const lastMoov = [...top].reverse().find((b) => b.type === "moov");
    // 旧 moov 被改成 free 后，其 payload 开头仍是 mvhd，以此与文件原有的 free 盒子区分
    const h = Buffer.alloc(8);
    let oldMoovAsFree: TopLevelBox | undefined;
    for (const b of top) {
      if (b.type !== "free" || !lastMoov || b.pos >= lastMoov.pos) continue;
      await fh.read(h, 0, 8, b.pos + b.headerSize);
      if (h.toString("latin1", 4, 8) === "mvhd") {
        oldMoovAsFree = b;
        break;
      }
    }
    if (!oldMoovAsFree) throw new Error("找不到被改成 free 的旧 moov，无法回滚");
    if (!lastMoov) throw new Error("找不到 moov，无法回滚");
    await fh.write(Buffer.from("moov", "latin1"), 0, 4, oldMoovAsFree.pos + 4);
    await fh.datasync();
    // 此时文件里有两个 moov（旧在前、新在后），读取方用旧的；截掉新的即完成回滚
    await fh.truncate(lastMoov.pos);
    await fh.datasync();
  } finally {
    await fh.close();
  }
}

/** 全量诊断并生成新 moov；无需修复时 newMoov 为空 Buffer。forNewFile=true 时按"写成新文件"布局生成（CLI --out） */
export async function buildRepair(file: string, options: { onProgress?: (done: number, total: number) => void; forNewFile?: boolean } = {}): Promise<Diagnosis & { info: FileInfo; newMoov: Buffer }> {
  const probe = await analyze(file, { sampleLimit: 400 });
  const quick = diagnose(probe);
  if (!quick.needFix) return { ...quick, info: probe, newMoov: Buffer.alloc(0) };
  const full = await analyze(file, { onProgress: options.onProgress });
  const d = diagnose(full, { strict: true });
  const newMoov = d.needFix ? buildFixedMoov(full, d.display, d.maxOffset, { inPlace: !options.forNewFile }) : Buffer.alloc(0);
  return { ...d, info: full, newMoov };
}

// ---------- 播放时自动修复：缓存 + 并发去重 ----------
export type FixStatus = "ok" | "fixed" | "skipped";
export interface EnsureResult {
  status: FixStatus;
  reason?: string;
  frames?: number;
}
const statusCache = new Map<string, FixStatus>(); // key: 路径|大小|mtime
const globalStore = globalThis as typeof globalThis & { __h264PtsRepairJobs__?: Map<string, Promise<EnsureResult>> };
if (!globalStore.__h264PtsRepairJobs__) globalStore.__h264PtsRepairJobs__ = new Map();
const inflight = globalStore.__h264PtsRepairJobs__;

async function runRepair(filePath: string, key: string): Promise<EnsureResult> {
  try {
    const { needFix, info, newMoov } = await buildRepair(filePath);
    if (!needFix || newMoov.length === 0) {
      statusCache.set(key, "ok");
      return { status: "ok" };
    }
    await writeInPlace(filePath, info, newMoov);
    statusCache.set(key, "ok");
    return { status: "fixed", frames: info.count };
  } catch (error) {
    // 不能修复（结构不支持 / POC 异常 / 写入失败）：记录原因，照常提供原文件
    const reason = error instanceof Error ? error.message : String(error);
    statusCache.set(key, "skipped");
    return { status: "skipped", reason };
  }
}

export async function ensureH264TimestampsFixed(filePath: string): Promise<EnsureResult> {
  const stat = await fs.promises.stat(filePath);
  const key = `${filePath}|${stat.size}|${stat.mtimeMs}`;
  const cached = statusCache.get(key);
  if (cached === "ok" || cached === "fixed") return { status: cached };
  const running = inflight.get(key);
  if (running) return running;
  const job = runRepair(filePath, key).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}
