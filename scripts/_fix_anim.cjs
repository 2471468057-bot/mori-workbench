// 重写工作区弹窗的入场/退场动画
const fs = require("fs");
const P = "G:\\_ref-mori-legacy\\hypergryph-launcher\\src\\shell.css";
let s = fs.readFileSync(P, "utf8");

const before = s;

// 1) .mori-modal：只过渡 opacity，backdrop-filter 不参与过渡（闪烁源头）
s = s.replace(/\.mori-modal \{[^}]*\}/, `.mori-modal {
  position: absolute;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  border-radius: inherit;
  overflow: hidden;
  opacity: 1;
  visibility: visible;
  /* 只过渡 opacity：backdrop-filter 参与过渡会在中间帧突变，看起来像闪一下 */
  transition:
    opacity 0.26s cubic-bezier(0.4, 0, 0.2, 1),
    visibility 0s linear 0s;
}`);

// 2) .is-hidden：visibility 延迟到 opacity 跑完
s = s.replace(/\.mori-modal\.is-hidden \{[^}]*\}/, `.mori-modal.is-hidden {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  /* visibility 必须延迟到 opacity 结束后，否则退场到一半元素就消失 */
  transition:
    opacity 0.20s cubic-bezier(0.4, 0, 1, 1),
    visibility 0s linear 0.20s;
}`);

// 3) picker：用 transform 做位移+缩放
s = s.replace(/  opacity: 1;\n  scale: 1;\n/, "  opacity: 1;\n  transform: translateY(0) scale(1);\n");
s = s.replace(
  /  transition:\n    opacity 0\.22s ease,\n    scale 0\.26s cubic-bezier\(0\.25, 1, 0\.5, 1\);/,
  `  will-change: opacity, transform;
  transition:
    opacity 0.26s cubic-bezier(0.4, 0, 0.2, 1),
    transform 0.34s cubic-bezier(0.16, 1.16, 0.3, 1);`
);

// 4) 入场/退场姿态：加大动感
s = s.replace(
  /\.mori-modal\.is-entering \.mori-fs-picker \{[^}]*\}/,
  ".mori-modal.is-entering .mori-fs-picker { opacity: 0; transform: translateY(10px) scale(0.90); }"
);
s = s.replace(
  /\.mori-modal\.is-closing \.mori-fs-picker \{[^}]*\}/,
  ".mori-modal.is-closing .mori-fs-picker { opacity: 0; transform: translateY(8px) scale(0.92); }"
);

fs.writeFileSync(P, s, "utf8");
const changed = s !== before;
const o = (s.match(/\{/g) || []).length;
const c = (s.match(/\}/g) || []).length;
console.log("changed:", changed);
console.log("balance:", o + "/" + c, o === c);
console.log("entering:", s.includes("translateY(10px) scale(0.90)"));
console.log("closing:", s.includes("translateY(8px) scale(0.92)"));
console.log("backdrop transition removed:", !/backdrop-filter 0\.2/.test(s));
console.log("picker transform:", s.includes("transform: translateY(0) scale(1)"));
