import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import stream, { Transform } from 'stream';
import { createHev1ToHvc1Stream, findHev1TagOffsets, hasHevcTagSemantics } from '@/lib/hev1ToHvc1';
import { ensureH264TimestampsFixed, isMp4LikeContainer } from '@/lib/h264PtsRepair';
import { decodeVideoPath } from '@/utils/videoPathCodec';
import { allEnvWithTimestamp, devWithTimestamp } from '@/utils/logger';

function createSafeReadableStream(fileStream: fs.ReadStream, logPrefix: string, patch?: Transform): ReadableStream<Uint8Array> {
  let controllerClosed = false;
  
  return new ReadableStream({
    start(controller) {
      const webStream = stream.Readable.toWeb(patch ? fileStream.pipe(patch) : fileStream);
      const reader = webStream.getReader();
      
      function pump(): Promise<void> {
        return reader.read().then(({ done, value }) => {
          if (done) {
            if (!controllerClosed) {
              try {
                controller.close();
                controllerClosed = true;
              } catch (error) {
                if (error instanceof Error && !error.message.includes('already closed')) {
                  devWithTimestamp(`${logPrefix} Error closing stream controller:`, error);
                }
              }
            }
            return;
          }
          
          if (!controllerClosed) {
            try {
              controller.enqueue(value);
              return pump();
            } catch (error) {
              if (error instanceof Error && !error.message.includes('already closed')) {
                devWithTimestamp(`${logPrefix} Error enqueuing data:`, error);
                if (!controllerClosed) {
                  try {
                    controller.error(error);
                    controllerClosed = true;
                  } catch (controllerError) {
                    devWithTimestamp(`Controller error: ${controllerError}`);
                  }
                }
              }
              return Promise.resolve();
            }
          }
          return Promise.resolve();
        }).catch((error) => {
          if (!controllerClosed) {
            try {
              controller.error(error);
              controllerClosed = true;
            } catch (controllerError) {
              if (controllerError instanceof Error && !controllerError.message.includes('already closed')) {
                devWithTimestamp(`${logPrefix} Error in controller.error:`, controllerError);
              }
            }
          }
        });
      }
      
      return pump();
    },
    cancel() {
      controllerClosed = true;
      patch?.destroy();
      fileStream.destroy();
    }
  });
}

const SUPPORTED_VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.avi', '.mov', '.webm'];

export async function GET(
  request: NextRequest
) {
  const requestStart = Date.now();
  devWithTimestamp('[video API] 🎬 收到视频流请求');
  
  const userAgent = request.headers.get('user-agent') || 'Unknown';
  const referer = request.headers.get('referer') || 'Direct';
  devWithTimestamp(`[video API] 📱 User-Agent: ${userAgent.substring(0, 100)}...`);
  devWithTimestamp(`[video API] 🔗 Referer: ${referer}`);

  try {
    // 从查询参数获取文件路径
    const searchParams = request.nextUrl.searchParams;
    const encodedPath = searchParams.get('path');

    if (!encodedPath) {
      devWithTimestamp('[video API] Missing file path in query parameters.');
      return new NextResponse('缺少文件路径', { status: 400 });
    }

    // 解码 base64(encodeURIComponent(path))，支持中文路径
    const absolutePath = decodeVideoPath(encodedPath);
    devWithTimestamp(`[video API] Decoded path: ${absolutePath}`);

    // 检查文件是否存在
    if (!fs.existsSync(absolutePath)) {
      devWithTimestamp(`[video API] File not found: ${absolutePath}`);
      return new NextResponse('文件未找到', { status: 404 });
    }

    const fileExt = path.extname(absolutePath).toLowerCase();
    
    if (!SUPPORTED_VIDEO_EXTENSIONS.includes(fileExt)) {
      return new NextResponse('不支持的视频格式', { status: 415 });
    }

    // 有 B 帧但缺 ctts 的 H.264 文件，时间戳按解码序给出，浏览器播放会抽搐：首次播放时原地无损修复
    if (isMp4LikeContainer(fileExt)) {
      const fix = await ensureH264TimestampsFixed(absolutePath);
      if (fix.status === 'fixed') {
        allEnvWithTimestamp(`[video API] 已修复 H.264 时间戳（重建 ctts，${fix.frames} 帧）: ${absolutePath}`);
      } else if (fix.status === 'skipped') {
        devWithTimestamp(`[video API] H.264 时间戳检查未执行修复: ${absolutePath} -> ${fix.reason}`);
      }
    }

    // 修复会改变文件大小 / mtime，stats 必须在修复之后取
    const stats = fs.statSync(absolutePath);
    const fileSize = stats.size;
    
    devWithTimestamp(`[video API] File: ${path.basename(absolutePath)}, Size: ${fileSize}, Path: ${absolutePath}`);
    
    // Safari 只认 hvc1 标签的 HEVC：在流出时把 hev1 标签改写为 hvc1（不落盘、不改原文件）
    const tagOffsets = hasHevcTagSemantics(fileExt) ? await findHev1TagOffsets(absolutePath, stats) : [];
    const patchFor = (start: number) => (tagOffsets.length > 0 ? createHev1ToHvc1Stream(start, tagOffsets) : undefined);
    if (tagOffsets.length > 0) {
      devWithTimestamp(`[video API] Patching hev1 -> hvc1 at byte offsets: ${tagOffsets.join(', ')}`);
    }
    
    // 解析 range 请求头
    const range = request.headers.get('range');
    devWithTimestamp(`[video API] 📥 Range header: ${range || 'No Range header'}`);
    
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const requestedEnd = parts[1] ? parseInt(parts[1], 10) : undefined;
      
      const maxChunkSize = 16 * 1024 * 1024; // 16MB 单次传输窗口
      const requestedEndForLog = requestedEnd ?? fileSize - 1;
      const requestedSize = requestedEndForLog - start + 1;
      const actualEnd = Math.min(
        requestedEnd ?? start + maxChunkSize - 1,
        start + maxChunkSize - 1,
        fileSize - 1
      );
      
      devWithTimestamp(`[video API] 📊 原始请求: ${start}-${requestedEndForLog} (${(requestedSize / 1024 / 1024).toFixed(2)}MB)`);
      devWithTimestamp(`[video API] 📊 文件总大小: ${(fileSize / 1024 / 1024).toFixed(2)}MB`);
      devWithTimestamp(`[video API] 返回范围: ${start}-${actualEnd}`);
      
      const chunksize = (actualEnd - start) + 1;
      devWithTimestamp(`[video API] 📤 最终传输数据量: ${(chunksize / 1024 / 1024).toFixed(2)}MB`);
      const headers = new Headers({
        'Content-Range': `bytes ${start}-${actualEnd}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize.toString(),
        'Content-Type': getContentType(fileExt),
        'Access-Control-Allow-Origin': '*',
        // 不能用 immutable：文件被修复/替换后，浏览器需要能通过 ETag 重新校验拿到新内容
        'Cache-Control': 'public, max-age=86400',
        'ETag': `"${fileSize}-${stats.mtimeMs}"`
      });
      
      const fileStream = fs.createReadStream(absolutePath, {
        start,
        end: actualEnd,
        highWaterMark: 1024 * 1024,
      });
      
      fileStream.on('error', (error) => {
        devWithTimestamp(`[video API] File stream error for range ${start}-${actualEnd}:`, error);
      });
      
      const safeWebStream = createSafeReadableStream(fileStream, `[video API Range ${start}-${actualEnd}]`, patchFor(start));

      const responseTime = Date.now() - requestStart;
      const transferSpeedMBps = (chunksize / 1024 / 1024) / (responseTime / 1000);
      
      devWithTimestamp(`[video API] 🚀 返回部分内容: ${path.basename(absolutePath)}`);
      devWithTimestamp(`[video API] ⏱️ 响应时间: ${responseTime}ms`);
      devWithTimestamp(`[video API] 🏃 理论传输速度: ${transferSpeedMBps.toFixed(2)}MB/s`);
      devWithTimestamp(`[video API] 📋 Content-Range: bytes ${start}-${actualEnd}/${fileSize}`);
      
      return new NextResponse(safeWebStream, { 
        status: 206, 
        headers 
      });
    } else {
      // 如果没有 range 请求，返回整个文件
      const headers = new Headers({
        'Content-Length': fileSize.toString(),
        'Content-Type': getContentType(fileExt),
        'Content-Disposition': contentDisposition(path.basename(absolutePath)),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400',
        'ETag': `"${fileSize}-${stats.mtimeMs}"`
      });
      
      const fileStream = fs.createReadStream(absolutePath, {
        highWaterMark: 1024 * 1024,
      });
      
      fileStream.on('error', (error) => {
        devWithTimestamp(`[video API] File stream error for full content:`, error);
      });
      
      const safeWebStream = createSafeReadableStream(fileStream, '[video API Full Content]', patchFor(0));

      devWithTimestamp(`[video API] Serving full content: ${absolutePath}`);
      return new NextResponse(safeWebStream, { 
        status: 200, 
        headers 
      });
    }
  } catch (error: unknown) {
    devWithTimestamp('[video API] Video streaming error:', error);
    return new NextResponse(`处理视频时发生错误: ${error instanceof Error ? error.message : String(error)}`, { status: 500 });
  }
}

// 根据文件扩展名获取 MIME 类型
function getContentType(ext: string): string {
  switch (ext) {
    case '.mp4':
      return 'video/mp4';
    case '.mkv':
      return 'video/x-matroska';
    case '.avi':
      return 'video/x-msvideo';
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    default:
      return 'application/octet-stream';
  }
}

// HTTP 头值只允许 Latin-1，中文等非 ASCII 文件名会让整个响应 500；按 RFC 6266 用 filename* 传递 UTF-8 文件名
function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
