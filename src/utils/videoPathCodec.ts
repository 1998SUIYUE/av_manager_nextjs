// /api/video/* 的 path 查询参数编解码：base64(encodeURIComponent(绝对路径))。
// 编码在浏览器端调用（btoa），解码在服务端调用（Buffer），线上格式只在这里定义一次，
// stream / prepare 两个路由必须使用同一套编解码，否则会指向不同文件。

export function encodeVideoPath(absolutePath: string): string {
  // encodeURIComponent 之后一定是纯 ASCII，btoa 不会抛错
  return btoa(encodeURIComponent(absolutePath));
}

export function decodeVideoPath(encodedPath: string): string {
  // 统一成正斜杠：Windows 路径在日志、比较与 Node fs 中均可用正斜杠
  return decodeURIComponent(Buffer.from(encodedPath, "base64").toString("utf8")).replace(/\\/g, "/");
}
