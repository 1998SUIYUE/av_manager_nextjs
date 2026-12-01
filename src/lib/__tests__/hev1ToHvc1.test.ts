import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { createHev1ToHvc1Stream, findHev1TagOffsets, hasHevcTagSemantics } from "@/lib/hev1ToHvc1";

// ===== 流式改写：用合成缓冲区覆盖边界条件，不依赖 ffmpeg =====

function makeBuffer(size: number, tagOffsets: number[] = []): Buffer {
  const buffer = Buffer.alloc(size, 0x78); // 'x'
  for (const offset of tagOffsets) buffer.write("hev1", offset, 4, "latin1");
  return buffer;
}

function split(buffer: Buffer, sizes: number[]): Buffer[] {
  const chunks: Buffer[] = [];
  let at = 0;
  let index = 0;
  while (at < buffer.length) {
    const size = sizes[index % sizes.length];
    chunks.push(buffer.subarray(at, at + size));
    at += size;
    index += 1;
  }
  return chunks;
}

async function patchBuffer(start: number, offsets: number[], chunks: Buffer[]): Promise<Buffer> {
  const output = Readable.from(chunks).pipe(createHev1ToHvc1Stream(start, offsets));
  const parts: Buffer[] = [];
  for await (const part of output) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

describe("createHev1ToHvc1Stream", () => {
  it("rewrites hev1 to hvc1 in place and keeps length and all other bytes", async () => {
    const input = makeBuffer(1000, [500]);
    const output = await patchBuffer(0, [500], split(input, [64]));
    expect(output.length).toBe(input.length);
    expect(output.toString("latin1", 500, 504)).toBe("hvc1");
    expect(output.subarray(0, 500).equals(input.subarray(0, 500))).toBe(true);
    expect(output.subarray(504).equals(input.subarray(504))).toBe(true);
  });

  it("handles a tag straddling the chunk boundary at every split position", async () => {
    const input = makeBuffer(1000, [500]);
    for (const firstChunkSize of [501, 502, 503]) {
      const output = await patchBuffer(0, [500], [input.subarray(0, firstChunkSize), input.subarray(firstChunkSize)]);
      expect(output.length).toBe(input.length);
      expect(output.toString("latin1", 500, 504)).toBe("hvc1");
      expect(output.subarray(0, 500).equals(input.subarray(0, 500))).toBe(true);
      expect(output.subarray(504).equals(input.subarray(504))).toBe(true);
    }
  });

  it("handles multiple tags with irregular chunk sizes and range requests not starting at 0", async () => {
    const input = makeBuffer(5000, [10, 1000, 2002, 4996]);
    const chunks = split(input, [7, 1, 64, 3, 1024, 2]);
    const output = await patchBuffer(0, [10, 1000, 2002, 4996], chunks);
    expect(output.length).toBe(input.length);
    for (const offset of [10, 1000, 2002, 4996]) {
      expect(output.toString("latin1", offset, offset + 4)).toBe("hvc1");
    }
    for (const offset of [0, 14, 500, 995, 1010, 2010, 3000]) {
      expect(output.toString("latin1", offset, offset + 4)).toBe(input.toString("latin1", offset, offset + 4));
    }

    // 从 1500 开始的 Range 流：之前的标签被忽略，之后的照常改写
    const partial = await patchBuffer(1500, [1000, 2002], split(input.subarray(1500), [9]));
    expect(partial.length).toBe(input.length - 1500);
    expect(partial.toString("latin1", 2002 - 1500, 2002 - 1500 + 4)).toBe("hvc1");
    expect(partial.toString("latin1", 0, 2002 - 1500)).not.toContain("hvc1");
  });

  it("does not touch bytes that are not actually hev1 at the recorded offset", async () => {
    const input = makeBuffer(100, []); // 偏移 50 处是 'xxxx'，与记录的偏移不符
    const output = await patchBuffer(0, [50], split(input, [8]));
    expect(output.equals(input)).toBe(true);
  });

  it("leaves a truncated tag at end of stream unchanged and flushes every byte", async () => {
    const input = makeBuffer(1000, [998]); // 只有 2 字节可放，标签不完整
    const output = await patchBuffer(0, [998], split(input, [16]));
    expect(output.length).toBe(input.length);
    expect(output.equals(input)).toBe(true);
  });
});

describe("hasHevcTagSemantics", () => {
  it("only applies to MP4 / MOV containers", () => {
    expect(hasHevcTagSemantics(".mp4")).toBe(true);
    expect(hasHevcTagSemantics(".mov")).toBe(true);
    expect(hasHevcTagSemantics(".mkv")).toBe(false);
    expect(hasHevcTagSemantics(".avi")).toBe(false);
    expect(hasHevcTagSemantics(".webm")).toBe(false);
  });
});

// ===== 真实 MP4 文件：需要 ffmpeg 生成样本，缺失时整体跳过 =====

const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;

const describeWithFfmpeg = ffmpegAvailable ? describe : describe.skip;

describeWithFfmpeg("findHev1TagOffsets with real MP4 files", () => {
  let dir: string;
  const fixtures: Record<string, string> = {};

  const encode = (name: string, extraArgs: string[]) => {
    const output = path.join(dir, name);
    const result = spawnSync(
      "ffmpeg",
      [
        "-nostdin", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
        ...extraArgs,
        "-y", output,
      ],
      { windowsHide: true }
    );
    if (result.status !== 0) throw new Error(result.stderr.toString());
    fixtures[name] = output;
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hev1-to-hvc1-"));
    encode("hev1.mp4", []); // 默认 moov 在文件尾
    encode("hev1_faststart.mp4", ["-movflags", "+faststart"]); // moov 在文件头
    encode("hvc1.mp4", ["-tag:v", "hvc1"]);
    encode("hev1.mov", []);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const offsetsOf = (name: string) => findHev1TagOffsets(fixtures[name], fs.statSync(fixtures[name]));

  it("finds exactly one hev1 tag in moov-at-end and moov-at-front files", async () => {
    for (const name of ["hev1.mp4", "hev1_faststart.mp4", "hev1.mov"]) {
      const offsets = await offsetsOf(name);
      expect(offsets).toHaveLength(1);
      const bytes = fs.readFileSync(fixtures[name]);
      expect(bytes.toString("latin1", offsets[0], offsets[0] + 4)).toBe("hev1");
    }
  });

  it("returns no offsets for an hvc1 file", async () => {
    expect(await offsetsOf("hvc1.mp4")).toEqual([]);
  });

  it("streaming the real file yields ffprobe-verified hvc1 with only 2 bytes changed", async () => {
    const input = fs.readFileSync(fixtures["hev1.mp4"]);
    const [tagOffset] = await offsetsOf("hev1.mp4");
    const output = await patchBuffer(0, [tagOffset], split(input, [5, 1, 64 * 1024, 3, 4096]));
    expect(output.length).toBe(input.length);

    const changed: number[] = [];
    for (let i = 0; i < input.length; i += 1) if (input[i] !== output[i]) changed.push(i);
    expect(changed).toEqual([tagOffset + 1, tagOffset + 2]); // 'hev1' -> 'hvc1' 只差 e->v、v->c

    const patchedPath = path.join(dir, "patched.mp4");
    fs.writeFileSync(patchedPath, output);
    const probe = spawnSync(
      "ffprobe",
      ["-v", "error", "-select_streams", "V:0", "-show_entries", "stream=codec_tag_string", "-of", "csv=p=0", patchedPath],
      { windowsHide: true }
    );
    expect(probe.status).toBe(0);
    expect(probe.stdout.toString().trim()).toBe("hvc1");
  });
});
