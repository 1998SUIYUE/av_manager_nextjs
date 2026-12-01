#!/usr/bin/env node
// H.264 MP4 时间戳无损修复（CLI 薄壳，实现见 src/lib/h264PtsRepair.ts，与服务端共用）
//
// 适用症状：视频有 B 帧，但容器没有 ctts（pts == dts，时间戳按解码序给出），
// 浏览器播放抽搐 / 左右晃动。网页播放时服务端会自动修复；本脚本用于手动检查 / 批量扫描。
//
// 用法：
//   node scripts/fix-h264-pts.mjs --check <file.mp4>          只诊断，不写
//   node scripts/fix-h264-pts.mjs --fix   <file.mp4>          原地修复（追加新 moov + 旧 moov 改 free，崩溃安全）
//   node scripts/fix-h264-pts.mjs --fix   <file.mp4> --out x  修复到新文件（干净副本）
//   node scripts/fix-h264-pts.mjs --scan  <目录>              只读扫描目录，列出需要修复的文件
//   node scripts/fix-h264-pts.mjs --rollback <file.mp4>       撤销原地修复
//
// 依赖 Node >= 22.18（原生加载 .ts）；只依赖 node 内置模块。
import fs from "node:fs";
import path from "node:path";
import {
  analyze,
  diagnose,
  buildRepair,
  writeInPlace,
  writeNewFile,
  rollbackInPlace,
  isMp4LikeContainer,
  NotApplicableError,
} from "../src/lib/h264PtsRepair.ts";

async function scan(dir) {
  const files = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (isMp4LikeContainer(path.extname(name))) files.push(p);
    }
  };
  walk(dir);
  console.log(`扫描 ${files.length} 个视频文件...`);
  const affected = [];
  const skipped = [];
  for (const [i, f] of files.entries()) {
    process.stdout.write(`\r[${i + 1}/${files.length}]`);
    try {
      const info = await analyze(f, { sampleLimit: 400 });
      const d = diagnose(info);
      if (d.needFix) affected.push({ f, min: d.minOffset, max: d.maxOffset });
    } catch (error) {
      if (error instanceof NotApplicableError) continue; // 结构正常 / 不适用
      skipped.push({ f, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  process.stdout.write("\n");
  console.log(`\n需要修复: ${affected.length}，无法分析: ${skipped.length}`);
  for (const a of affected) console.log(`  [修复] ${a.f}  (偏移 ${a.min}..${a.max} 帧)`);
  for (const s of skipped.slice(0, 50)) console.log(`  [无法分析] ${s.f}  (${s.reason})`);
  if (skipped.length > 50) console.log(`  ... 还有 ${skipped.length - 50} 个无法分析`);
}

const args = process.argv.slice(2);
const mode = args.includes("--scan") ? "scan" : args.includes("--fix") ? "fix" : args.includes("--rollback") ? "rollback" : "check";
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const target = args.filter((a) => !a.startsWith("--") && a !== outPath).pop();
if (!target) {
  console.error("用法: node scripts/fix-h264-pts.mjs [--check|--fix|--scan|--rollback] <文件或目录> [--out 路径]");
  process.exit(2);
}

try {
  if (mode === "scan") {
    await scan(target);
  } else if (mode === "rollback") {
    await rollbackInPlace(target);
    console.log(`已回滚原地修复: ${target}`);
  } else {
    const { needFix, info, display, minOffset, maxOffset, newMoov } = await buildRepair(target, {
      onProgress: (done, total) => process.stdout.write(`\r分析 ${done}/${total} 帧`),
      forNewFile: !!outPath,
    });
    process.stdout.write("\r".padEnd(40) + "\r");
    console.log(`文件: ${target}`);
    console.log(`视频轨: ${info.count} 帧, 时基 1/${info.timescale}, 每帧 ${info.dur} tick, 已有 ctts: ${info.hasCtts}`);
    console.log(`解码序→显示序偏移（帧）范围: [${minOffset}, ${maxOffset}]`);
    console.log(`前 16 帧 解码序→显示序: ${display.slice(0, 16).map((x, i) => `${i}→${x}`).join("  ")}`);
    console.log(needFix ? "诊断：有 B 帧但缺 ctts（pts 按解码序给出），需要修复" : "诊断：时间戳正常，无需修复");
    if (mode === "fix" && needFix && newMoov.length > 0) {
      if (outPath) {
        writeNewFile(target, info, newMoov, outPath);
        console.log(`已写入新文件: ${outPath}`);
      } else {
        await writeInPlace(target, info, newMoov);
        console.log(`已原地修复：追加新 moov ${newMoov.length} 字节，旧 moov 改为 free（可用 --rollback 撤销）`);
      }
    }
  }
} catch (error) {
  if (error instanceof NotApplicableError) {
    console.log(`诊断：${target} ${error.message}，无需修复`);
    process.exit(0);
  }
  console.error(`失败: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
