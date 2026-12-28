// 从 React Bits 官方 FaultyTerminal.jsx 生成纯 TS 模块。
// 做法：截取源码中「所有常量定义」原文（从 INTRO_SECONDS 到 MAIN_FRAGMENT 结束），
// 原样保留 shader 模板字符串，不重新拼接，避免反引号/分号截断问题。
import fs from "fs";

const SRC = process.env.TEMP + "/faulty-src/FaultyTerminal.jsx";
const OUT = "G:/_ref-mori-legacy/hypergryph-launcher/src/canvas/faulty-terminal-official.ts";
const code = fs.readFileSync(SRC, "utf8");

// 常量区：从 "const INTRO_SECONDS" 到 "const clamp =" 之前，原样保留
const start = code.indexOf("const INTRO_SECONDS");
const end = code.indexOf("const clamp =");
if (start < 0 || end < 0 || end <= start) throw new Error("常量区边界没找到");
const constants = code.slice(start, end).trim();

// 工具函数区：从 "const clamp =" 到 "export default function FaultyTerminal"
const fnStart = end;
const fnEnd = code.indexOf("export default function FaultyTerminal");
if (fnEnd < 0) throw new Error("组件边界没找到");
const helpers = code.slice(fnStart, fnEnd).trim();

// 给 JS 常量/函数补 TS 类型（最小改动，shader 字符串完全不动）
const helpersTs = helpers
  .replace("const clamp = (value, min, max) =>", "const clamp = (value: number, min: number, max: number): number =>")
  .replace("const compile = (gl, type, source) =>", "const compile = (gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null =>")
  .replace("const link = (gl, fragmentSource) =>", "const link = (gl: WebGL2RenderingContext, fragmentSource: string): { program: WebGLProgram; uniforms: Record<string, WebGLUniformLocation | null> } | null =>")
  .replace("const hexToRgb = hex =>", "const hexToRgb = (hex: string): number[] =>")
  // uniforms 字典需要索引签名，否则 tsc 报 TS7053
  .replace("const uniforms = {};", "const uniforms: Record<string, WebGLUniformLocation | null> = {};")
  // getActiveUniform 可能返回 null，count 是 number
  .replace("const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);", "const count = Number(gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) ?? 0);");

const tail = fs.readFileSync("G:/_ref-mori-legacy/hypergryph-launcher/scripts/faulty-tail.txt", "utf8");

const out = `/*
 * 由 scripts/extract-faulty-official.mjs 从 React Bits 官方源码自动生成。
 * 官方: https://github.com/DavidHDev/react-bits
 *       src/content/Backgrounds/FaultyTerminal/FaultyTerminal.jsx
 * shader 与渲染参数一字未改；仅去掉 React 生命周期，改为 TS 显式句柄。
 * 请勿手改 —— 重新运行脚本即可同步。
 */

${constants}

${helpersTs}

${tail}
`;

fs.writeFileSync(OUT, out, "utf8");
console.log("wrote", OUT, out.length, "chars");
