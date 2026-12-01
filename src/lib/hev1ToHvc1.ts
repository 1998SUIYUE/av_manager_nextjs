// HEVC `hev1` → `hvc1` 流式补丁（服务端专用，无外部进程、不落盘）
//
// 背景：Safari / AVFoundation 只接受 hvc1 标签的 HEVC，而 FFmpeg 默认把 HEVC 封装成 hev1，
// 苹果设备播放这类文件会触发 MEDIA_ERR_SRC_NOT_SUPPORTED（code 4）。
// 依据：Apple HLS Authoring Specification 规则 1.10（使用 hvc1 而非 hev1）。
//
// 为什么是改 4 个字节而不是重封装：ffmpeg `-c copy -tag:v hvc1` 的产物与原文件逐字节对比，
// 实质差异只有 stsd 样本描述里的标签（其余仅为 mvhd/tkhd/mdhd 时间戳与封装器版本串），
// 码流与采样表完全一致。所以在 HTTP 流出时直接改写标签：原文件不动、不写缓存、零等待，
// Range / 拖动 / 续播全部保持不变。

import fs from "node:fs";
import { Transform, type TransformCallback } from "node:stream";

const HEV1_TAG = "hev1";
const HVC1_TAG = "hvc1";
const TAG_LENGTH = 4;
const HVCC_BOX_TYPE = "hvcC";
// stsd 只会嵌在这条容器路径下；其它盒子（含巨大的 mdat）只读头部后整体跳过
const CONTAINER_BOX_TYPES = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
const MAX_ENTRY_SCAN_BYTES = 64 * 1024;

interface BoxHeader {
  size: number;
  type: string;
  headerSize: number;
}

// ===== MP4 盒子解析 =====

async function readBytes(file: fs.promises.FileHandle, position: number, length: number): Promise<Buffer | null> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return bytesRead === length ? buffer : null;
}

async function readBoxHeader(file: fs.promises.FileHandle, position: number, end: number): Promise<BoxHeader | null> {
  const head = await readBytes(file, position, 8);
  if (!head) return null;
  let size = head.readUInt32BE(0);
  let headerSize = 8;
  if (size === 1) {
    // 64 位扩展长度（大于 4GB 的 mdat 必然使用）
    const largeSize = await readBytes(file, position + 8, 8);
    if (!largeSize) return null;
    size = Number(largeSize.readBigUInt64BE(0));
    headerSize = 16;
  } else if (size === 0) {
    size = end - position;
  }
  if (!Number.isSafeInteger(size) || size < headerSize || position + size > end) return null;
  return { size, type: head.toString("latin1", 4, 8), headerSize };
}

// hvc1 要求参数集（VPS/SPS/PPS）放在样本描述的 hvcC 里，缺失时改标签不合法
async function hasParameterSets(file: fs.promises.FileHandle, entryStart: number, entrySize: number): Promise<boolean> {
  const bytes = await readBytes(file, entryStart, Math.min(entrySize, MAX_ENTRY_SCAN_BYTES));
  return bytes !== null && bytes.includes(HVCC_BOX_TYPE);
}

async function collectHev1Tags(
  file: fs.promises.FileHandle,
  boxStart: number,
  boxEnd: number,
  offsets: number[]
): Promise<void> {
  const payload = await readBytes(file, boxStart, 8); // version/flags + entry_count
  if (!payload) return;
  const entryCount = payload.readUInt32BE(4);
  let position = boxStart + 8;
  for (let index = 0; index < entryCount; index += 1) {
    const header = await readBoxHeader(file, position, boxEnd);
    if (!header) return;
    if (header.type === HEV1_TAG && (await hasParameterSets(file, position, header.size))) {
      offsets.push(position + 4); // 标签是样本描述头里的 type 字段
    }
    position += header.size;
  }
}

async function walkBoxes(
  file: fs.promises.FileHandle,
  start: number,
  end: number,
  offsets: number[]
): Promise<void> {
  let position = start;
  while (position + 8 <= end) {
    const header = await readBoxHeader(file, position, end);
    if (!header) return;
    const bodyStart = position + header.headerSize;
    const boxEnd = position + header.size;
    if (header.type === "stsd") {
      await collectHev1Tags(file, bodyStart, boxEnd, offsets);
    } else if (CONTAINER_BOX_TYPES.has(header.type)) {
      await walkBoxes(file, bodyStart, boxEnd, offsets);
    }
    position = boxEnd;
  }
}

const offsetCache = new Map<string, number[]>(); // key: 路径|大小|mtime

/** MP4 / MOV 容器才存在 hvc1 / hev1 标签之分 */
export function hasHevcTagSemantics(ext: string): boolean {
  return ext === ".mp4" || ext === ".mov";
}

/** 返回文件中所有可安全改写为 hvc1 的 hev1 标签的绝对字节偏移；无需补丁时为空数组 */
export async function findHev1TagOffsets(filePath: string, stat: fs.Stats): Promise<number[]> {
  const key = `${filePath}|${stat.size}|${stat.mtimeMs}`;
  const cached = offsetCache.get(key);
  if (cached) return cached;

  const offsets: number[] = [];
  const file = await fs.promises.open(filePath, "r");
  try {
    await walkBoxes(file, 0, stat.size, offsets);
  } finally {
    await file.close();
  }
  offsets.sort((a, b) => a - b);
  offsetCache.set(key, offsets);
  return offsets;
}

// ===== 流式改写 =====

class Hev1ToHvc1Transform extends Transform {
  private position: number; // 下一块首字节的绝对偏移
  private readonly remaining: number[]; // 尚未改写的标签偏移（升序）
  private carry: Buffer | null = null; // 标签跨块边界时暂存的末尾字节

  constructor(start: number, offsets: number[]) {
    super();
    this.position = start;
    this.remaining = offsets.filter((offset) => offset >= start).sort((a, b) => a - b);
  }

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      let data = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
      this.carry = null;
      const base = this.position;
      const end = base + data.length;

      // 完整落在本块内的标签立即改写；之后的要么跨块边界、要么还没读到
      const firstIncomplete = this.remaining.findIndex((offset) => offset + TAG_LENGTH > end);
      const completeCount = firstIncomplete === -1 ? this.remaining.length : firstIncomplete;
      if (completeCount > 0) {
        data = Buffer.from(data); // 不原地修改可能被共享的缓冲区
        for (let index = 0; index < completeCount; index += 1) {
          const at = this.remaining[index] - base;
          if (data.toString("latin1", at, at + TAG_LENGTH) !== HEV1_TAG) continue; // 缓存与文件内容不符时宁可不改
          data.write(HVC1_TAG, at, TAG_LENGTH, "latin1");
        }
        this.remaining.splice(0, completeCount);
      }

      let keep = 0;
      if (this.remaining.length > 0 && this.remaining[0] < end) {
        keep = end - this.remaining[0]; // 1~3 字节
      }
      this.position = end - keep;
      if (keep > 0) {
        this.carry = Buffer.from(data.subarray(data.length - keep));
        this.push(data.subarray(0, data.length - keep));
      } else {
        this.push(data);
      }
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  _flush(callback: TransformCallback): void {
    if (this.carry) this.push(this.carry);
    this.carry = null;
    callback();
  }
}

/**
 * 把从 start 开始的字节流中的 hev1 标签改写为 hvc1，长度不变。
 * offsets 由 findHev1TagOffsets 给出；传入的 start 之前的标签会被忽略。
 */
export function createHev1ToHvc1Stream(start: number, offsets: number[]): Transform {
  return new Hev1ToHvc1Transform(start, offsets);
}
