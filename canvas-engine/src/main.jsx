/**
 * MORI canvas host: embeds the real AI Canvas Tauri web build
 * (built from the upstream repo into /official/ai-canvas/).
 *
 * The MORI shell strips every child of <main> except this mount node,
 * so the iframe stays.
 */
import "./styles.css";

const FRAME_SRC = "/official/ai-canvas/index.html";

function ensureMount() {
  var main = document.querySelector("#root main");
  if (!main) return null;
  var el = document.getElementById("mori-canvas-mount");
  if (!el) {
    el = document.createElement("div");
    el.id = "mori-canvas-mount";
    main.appendChild(el);
  }
  return el;
}

var frame = null;

function boot() {
  var el = ensureMount();
  if (!el) return false;
  if (frame && frame.isConnected) return true;
  if (el.querySelector("#mori-ai-canvas-frame")) return true;

  frame = document.createElement("iframe");
  frame.id = "mori-ai-canvas-frame";
  frame.src = FRAME_SRC;
  frame.style.cssText = "width:100%;height:100%;border:0;display:block;background:#12151d";
  frame.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen");
  frame.setAttribute("frameborder", "0");
  el.appendChild(frame);

  // Let the MORI shell pause its sidebar hot zone while the embedded app owns focus.
  var mark = function (on) { window.__MORI_CANVAS_FOCUSED__ = on; };
  frame.addEventListener("load", function () {
    try {
      var doc = frame.contentDocument;
      if (!doc) return;
      doc.addEventListener("focusin", function () { mark(true); }, true);
      doc.addEventListener("focusout", function () { mark(false); }, true);
    } catch (err) {
      /* cross-origin guard */
    }
  });
  window.addEventListener("blur", function () { mark(false); });
  return true;
}

if (!boot()) {
  var timer = window.setInterval(function () {
    if (boot()) window.clearInterval(timer);
  }, 150);
  window.setTimeout(function () { window.clearInterval(timer); }, 30000);
}