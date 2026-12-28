/**
 * markdown-lite.ts — 极简 Markdown 渲染
 *
 * 只覆盖 DSH 回复里真实出现的语法，不追求完整规范：
 *   · 段落 / 换行
 *   · **粗体** / *斜体* / `行内代码`
 *   · ``` 代码块（带语言标记）
 *   · 无序列表 / 有序列表
 *   · 标题 # ## ###
 *   · 引用 >
 *   · 链接 [文本](url)
 *
 * 安全：所有文本先转义再套标签，不解析原始 HTML。
 */

/* ==================== 可调常量 ==================== */

/** 单条回复最大渲染长度，超出部分截断（防止超长内容卡顿）。 */
const MAX_RENDER_CHARS = 40000;

/* ==================== 转义 ==================== */

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/* ==================== 行内 ==================== */

const inline = (text: string): string => {
  let s = escapeHtml(text);

  // 行内代码优先（内部不再处理其它语法）
  const codes: string[] = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });

  // 粗体 / 斜体
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  // 链接
  s = s.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>'
  );

  // 还原行内代码
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? "");

  return s;
};

/* ==================== 块级 ==================== */

export function renderMarkdown(src: string): string {
  let text = src.length > MAX_RENDER_CHARS ? src.slice(0, MAX_RENDER_CHARS) + "\n\u2026" : src;
  text = text.replace(/\r\n/g, "\n");

  const out: string[] = [];
  const lines = text.split("\n");
  let i = 0;

  /** 列表累积 */
  let listType: "ul" | "ol" | null = null;
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    // 代码块
    if (/^```/.test(line)) {
      closeList();
      const lang = line.slice(3).trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过结束 ```
      out.push(
        `<pre class="md-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}><code>${escapeHtml(
          buf.join("\n")
        )}</code></pre>`
      );
      continue;
    }

    // 标题
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const level = h[1].length;
      out.push(`<h${level + 2} class="md-h">${inline(h[2])}</h${level + 2}>`);
      i++;
      continue;
    }

    // 引用
    if (/^>\s?/.test(line)) {
      closeList();
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote class="md-quote">${inline(buf.join(" "))}</blockquote>`);
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      if (listType !== "ul") {
        closeList();
        out.push('<ul class="md-list">');
        listType = "ul";
      }
      out.push(`<li>${inline(line.replace(/^\s*[-*+]\s+/, ""))}</li>`);
      i++;
      continue;
    }

    // 有序列表
    if (/^\s*\d+[.)]\s+/.test(line)) {
      if (listType !== "ol") {
        closeList();
        out.push('<ol class="md-list">');
        listType = "ol";
      }
      out.push(`<li>${inline(line.replace(/^\s*\d+[.)]\s+/, ""))}</li>`);
      i++;
      continue;
    }

    // 空行
    if (!line.trim()) {
      closeList();
      i++;
      continue;
    }

    // 普通段落：连续非空行合成一段
    closeList();
    const buf: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      buf.push(lines[i]);
      i++;
    }
    out.push(`<p class="md-p">${buf.map(inline).join("<br>")}</p>`);
  }

  closeList();
  return out.join("");
}
