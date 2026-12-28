/**
 * sub-strip-menu.ts — 首页副标签栏的「请求批准」下拉菜单
 *
 * 模式选择已改为在输入框输入 `/` 唤起技能选择（见 skill-picker.ts），
 * 所以这里只保留「请求批准」一个菜单。
 */

/* ==================== 配置 ==================== */

interface MenuOption {
  label: string;
  value: string;
  desc?: string;
}

const STORE_APPROVAL = "mori:approval-policy:v1";

const APPROVALS: MenuOption[] = [
  { label: "请求批准", value: "ask", desc: "每次工具调用前都询问你" },
  { label: "自动批准", value: "auto", desc: "安全操作自动放行，危险操作仍询问" },
  { label: "完全放行", value: "never", desc: "不再询问（谨慎使用）" },
];

/* ==================== 存储 ==================== */

const readStore = (key: string, fallback: string): string => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};

const writeStore = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 忽略 */
  }
};

/* ==================== 菜单 ==================== */

let openMenu: HTMLElement | null = null;
let openBtn: HTMLElement | null = null;

const closeMenu = (): void => {
  openMenu?.remove();
  openMenu = null;
  openBtn?.setAttribute("aria-expanded", "false");
  openBtn = null;
};

/** 更新按钮文字（保留首尾两个 svg） */
const setButtonLabel = (btn: HTMLElement, label: string): void => {
  const svgs = btn.querySelectorAll("svg");
  const icon = svgs[0];
  const caret = svgs[svgs.length - 1];
  btn.textContent = "";
  if (icon) btn.appendChild(icon);
  btn.appendChild(document.createTextNode(` ${label} `));
  if (caret) btn.appendChild(caret);
  btn.title = label;
};

const buildMenu = (btn: HTMLElement): HTMLElement => {
  const menu = document.createElement("div");
  menu.className = "mori-menu";
  menu.setAttribute("role", "menu");

  const current = readStore(STORE_APPROVAL, "ask");
  for (const opt of APPROVALS) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "mori-menu-item" + (opt.value === current ? " is-active" : "");
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", String(opt.value === current));

    const check = document.createElement("span");
    check.className = "mori-menu-check";
    check.textContent = opt.value === current ? "✓" : "";

    const body = document.createElement("span");
    body.className = "mori-menu-body";
    const name = document.createElement("span");
    name.className = "mori-menu-name";
    name.textContent = opt.label;
    body.appendChild(name);
    if (opt.desc) {
      const desc = document.createElement("span");
      desc.className = "mori-menu-desc";
      desc.textContent = opt.desc;
      body.appendChild(desc);
    }

    item.append(check, body);
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      writeStore(STORE_APPROVAL, opt.value);
      setButtonLabel(btn, opt.label);
      closeMenu();
    });
    menu.appendChild(item);
  }

  document.body.appendChild(menu);

  // 向上弹出并水平居中于按钮
  const br = btn.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const upTop = br.top - mr.height - 6;
  menu.style.position = "fixed";
  menu.style.top = `${Math.round(
    upTop >= 8 ? upTop : Math.min(br.bottom + 6, window.innerHeight - mr.height - 8),
  )}px`;
  let left = Math.round(br.left + br.width / 2 - mr.width / 2);
  left = Math.max(8, Math.min(left, window.innerWidth - mr.width - 8));
  menu.style.left = `${left}px`;

  return menu;
};

const toggleMenu = (): void => {
  const btn = document.getElementById("mori-approval-btn");
  if (!btn) return;
  if (openBtn === btn) {
    closeMenu();
    return;
  }
  closeMenu();
  openBtn = btn;
  btn.setAttribute("aria-expanded", "true");
  openMenu = buildMenu(btn);
};

/* ==================== 初始化 ==================== */

export function initSubStripMenu(): void {
  const btn = document.getElementById("mori-approval-btn");
  if (!btn) return;

  const cur = readStore(STORE_APPROVAL, "ask");
  const opt = APPROVALS.find((o) => o.value === cur);
  if (opt) setButtonLabel(btn, opt.label);

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMenu();
  });

  document.addEventListener("click", (e) => {
    if (!openMenu) return;
    const t = e.target;
    if (t instanceof Node && (openMenu.contains(t) || openBtn?.contains(t))) return;
    closeMenu();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openMenu) closeMenu();
  });

  window.addEventListener("resize", () => closeMenu());
}