/**
 * public-url.js — 把任务输出 URL 转成客户端可访问的绝对地址。
 *
 * 用途：`tasks.saveOutput` 返回的是 `${publicBaseUrl}/files/xxx` 形式的相对路径，
 * 客户端（浏览器 / Tauri WebView）需要一个能直接 fetch 的绝对 URL。
 *
 * 规则：
 *   · 已经是 http(s):// 或 blob:/data: 的，原样返回；
 *   · 有 req 时优先按请求的 Host 拼（反代 / 局域网访问也能用）；
 *   · 否则用配置里的 publicBaseUrl 或监听地址兜底。
 */

/** 判断是否已是绝对 URL */
function isAbsolute(url) {
  return /^[a-z][a-z0-9+.-]*:/i.test(url);
}

/**
 * @param {object} config 网关配置（可能含 publicBaseUrl / host / port）
 * @param {object|null} req Express 请求（可为空）
 * @param {string} url 待转换的地址
 * @returns {string} 绝对地址
 */
export function absoluteTaskUrl(config, req, url) {
  if (!url) return url;
  if (isAbsolute(url)) return url;

  const path = url.startsWith("/") ? url : `/${url}`;

  // 1) 按请求 Host 拼（保留协议）
  const host = req?.headers?.host;
  if (host) {
    const proto =
      req.headers["x-forwarded-proto"] ||
      (req.secure ? "https" : "http");
    return `${String(proto).split(",")[0].trim()}://${host}${path}`;
  }

  // 2) 配置里的公开地址
  const base =
    config?.publicBaseUrl ||
    config?.baseUrl ||
    (config?.host && config?.port ? `http://${config.host}:${config.port}` : "");
  if (base) return `${String(base).replace(/\/+$/, "")}${path}`;

  // 3) 兜底：本机回环
  return `http://127.0.0.1:${config?.port || 8190}${path}`;
}

export default { absoluteTaskUrl };
