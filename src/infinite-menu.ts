/**
 * infinite-menu.ts — MORI 工程页面（React Bits InfiniteMenu 纯 TS DOM 重制）
 *
 * 基于 React Bits 官方 InfiniteMenu（WebGL2 球面无限轮播 + 信息层）从零重写：
 *   · 项目（工程）以图片卡片贴在球面上，支持拖拽惯性旋转、点击聚焦、键盘方向键切换；
 *   · 停止运动后按用户偏好「先到位、再出现」显示工程标题 / 描述 / 打开按钮；
 *   · 没有项目时显示程序生成的占位图块，保证轮播始终可用；
 *   · 入口：侧栏「项目库」→ 全屏铺满主区的工程页面，彻底替换原项目库浮层。
 *
 * 原组件参考：scripts/infinite-menu-ref/InfiniteMenu.jsx / .css
 * （MIT + Commons Clause，保留于参考目录）。
 */

const VERTEX = `#version 300 es
in vec2 aCorner;
in vec4 aTile;
uniform vec4 uOrientation;
uniform mat4 uProjection;
uniform float uCamera;
uniform float uRadius;
uniform float uTileRadius;
uniform vec4 uSpin;
uniform float uStretch;
uniform float uShift;
out vec2 vUv;
out float vFront;
out float vItem;

vec3 rotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

void main() {
  vec3 center = normalize(rotate(uOrientation, aTile.xyz));
  vec3 reference = abs(center.y) > 0.999 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 tangent = normalize(cross(reference, center));
  vec3 bitangent = cross(center, tangent);
  float front = max(center.z, 0.0);
  vec3 offset = (tangent * aCorner.x + bitangent * aCorner.y) * uTileRadius * mix(0.5, 1.0, front);
  vec3 motion = cross(uSpin.xyz, center);
  float sweep = length(motion);
  if (sweep > 0.0001) {
    vec3 direction = motion / sweep;
    float amount = min(0.9, uSpin.w * uStretch * 0.12) * sweep;
    offset += direction * dot(offset, direction) * amount;
  }
  vec3 world = normalize(center * uRadius + offset) * uRadius * (1.0 + 0.003 * center.z);
  gl_Position = uProjection * vec4(world.xy, world.z - uCamera, 1.0);
  gl_Position.y += uShift * gl_Position.w;
  vUv = aCorner;
  vFront = center.z;
  vItem = aTile.w;
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uAtlas;
uniform float uCells;
uniform float uInset;
uniform float uRoundness;
uniform float uGrayscale;
uniform float uDim;
uniform float uReveal;
uniform vec3 uPlaceholder;
uniform vec3 uTone;
in vec2 vUv;
in float vFront;
in float vItem;
out vec4 outColor;

void main() {
  float corner = clamp(uRoundness, 0.0, 1.0);
  vec2 q = abs(vUv) - (1.0 - corner);
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - corner;
  float aa = max(fwidth(d), 0.0001);
  float mask = 1.0 - smoothstep(-aa, aa, d);
  float alpha = mask * smoothstep(0.02, 0.4, vFront) * uReveal;
  if (alpha < 0.002) discard;
  vec2 cell = vec2(mod(vItem, uCells), floor(vItem / uCells));
  vec2 local = vec2(vUv.x, -vUv.y) * 0.5 + 0.5;
  vec4 sampled = texture(uAtlas, (cell + uInset + local * (1.0 - 2.0 * uInset)) / uCells);
  vec3 color = mix(uPlaceholder, sampled.rgb, sampled.a);
  float focus = smoothstep(0.93, 0.997, vFront);
  float gray = dot(color, vec3(0.2126, 0.7152, 0.0722));
  color = mix(color, vec3(gray), uGrayscale * (1.0 - focus));
  color = mix(color, uTone, uDim * (1.0 - focus));
  outColor = vec4(color * alpha, alpha);
}`;

const GRID = 12;
const RADIUS = 2;
const FOV = (30 * Math.PI) / 180;
const FRONT = [0, 0, 1] as const;
const STORE_KEY = "mori:projects:v1";
const COUNT = 160;
const TILE_SIZE = 0.63;
const ROUNDNESS = 0.2;
const ZOOM = 1.65;
const PULL_BACK = 1;
const STRETCH = 0.6;
const INERTIA = 0.6;
const GRAYSCALE = true;
const DIM = 0.5;

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

export interface Project {
  id: string;
  name: string;
  updatedAt: number;
  image?: string;
  description?: string;
}

interface MenuItem {
  title: string;
  description: string;
  image: string;
  project?: Project;
}

export function loadProjects(): Project[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveProjects(list: Project[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return sameDay ? `今天 ${t}` : `${d.getMonth() + 1}月${d.getDate()}日 ${t}`;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize3 = (v: Vec3): Vec3 => {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
};
const quatMultiply = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const quatAxisAngle = (axis: Vec3, angle: number): Quat => {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
};
const quatNormalize = (q: Quat): Quat => {
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
};
const rotate = (q: Quat, v: Vec3): Vec3 => {
  const t = cross3([q[0], q[1], q[2]], v).map((x) => x * 2) as Vec3;
  const u = cross3([q[0], q[1], q[2]], t);
  return [v[0] + q[3] * t[0] + u[0], v[1] + q[3] * t[1] + u[1], v[2] + q[3] * t[2] + u[2]];
};
const sphere = (count: number): Vec3[] => {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: count }, (_, i) => {
    const y = 1 - (2 * (i + 0.5)) / count;
    const ring = Math.sqrt(1 - y * y);
    return [Math.cos(golden * i) * ring, y, Math.sin(golden * i) * ring];
  });
};

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

/** 程序生成的占位封面：没有真实项目缩略图时仍能让球面轮播有内容 */
function placeholderImage(index: number): string {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  const hue = (index * 47 + 210) % 360;
  const g = ctx.createLinearGradient(0, 0, 256, 256);
  g.addColorStop(0, `hsl(${hue} 42% 24%)`);
  g.addColorStop(1, `hsl(${(hue + 55) % 360} 48% 14%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = "rgba(255,255,255,.14)";
  ctx.lineWidth = 1;
  for (let i = 32; i < 256; i += 32) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 256);
    ctx.moveTo(0, i);
    ctx.lineTo(256, i);
    ctx.stroke();
  }
  ctx.fillStyle = "rgba(255,255,255,.72)";
  ctx.font = "600 92px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(index + 1).padStart(2, "0"), 128, 128);
  return c.toDataURL("image/png");
}

let rootEl: HTMLElement | null = null;
let engineApi: {
  loadItems: (list: MenuItem[]) => void;
  resize: () => void;
  wake: () => void;
} | null = null;
let onOpenProject: ((p: Project) => void) | null = null;

function buildItems(projects: Project[]): MenuItem[] {
  const sorted = [...projects].sort((a, b) => b.updatedAt - a.updatedAt);
  if (sorted.length === 0) {
    return Array.from({ length: 6 }, (_, i) => ({
      title: `工程 ${String(i + 1).padStart(2, "0")}`,
      description: "在输入框里描述想法，回车即可创建第一个工程。",
      image: placeholderImage(i),
    }));
  }
  return sorted.map((p, i) => ({
    title: p.name,
    description: p.description || `上次编辑：${formatTime(p.updatedAt)}`,
    image: p.image || placeholderImage(i),
    project: p,
  }));
}

function ensureRoot(): HTMLElement {
  const main = document.getElementById("mori-main");
  const host = main ?? document.body;
  if (rootEl && rootEl.isConnected) return rootEl;
  const root = document.createElement("div");
  root.className = "infinite-menu mori-projects-page";
  root.id = "mori-projects-page";
  root.tabIndex = 0;
  root.setAttribute("role", "group");
  root.setAttribute("aria-roledescription", "carousel");
  root.setAttribute("aria-label", "工程页面");
  root.hidden = true;
  root.innerHTML = `
    <button type="button" class="mori-projects-back" title="返回首页" aria-label="返回首页">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
      <span>首页</span>
    </button>
    <canvas class="infinite-menu__canvas"></canvas>
    <div class="infinite-menu__info" data-moving="true" data-layout="side">
      <h2 class="infinite-menu__title"></h2>
      <p class="infinite-menu__description"></p>
      <button type="button" class="infinite-menu__action" aria-label="打开工程">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M7 17L17 7M17 7H9M17 7V15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>
  `;
  host.appendChild(root);
  rootEl = root;
  root.querySelector(".mori-projects-back")?.addEventListener("click", (e) => {
    e.stopPropagation();
    hideProjectsPage();
  });
  root.querySelector(".infinite-menu__action")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const list = currentItems;
    if (list.length && activeIndex >= 0) {
      const item = list[activeIndex % list.length];
      if (item.project) onOpenProject?.(item.project);
    }
  });
  initEngine(root);
  return root;
}

let currentItems: MenuItem[] = [];
let activeIndex = 0;

function initEngine(root: HTMLElement): void {
  const canvas = root.querySelector<HTMLCanvasElement>(".infinite-menu__canvas");
  const info = root.querySelector<HTMLElement>(".infinite-menu__info");
  const titleEl = root.querySelector<HTMLElement>(".infinite-menu__title");
  const descEl = root.querySelector<HTMLElement>(".infinite-menu__description");
  const gl = canvas?.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: true });
  if (!canvas || !gl || !info || !titleEl || !descEl) return;

  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);

  const uniformNames = [
    "uOrientation", "uProjection", "uCamera", "uRadius", "uTileRadius", "uSpin", "uStretch",
    "uShift", "uAtlas", "uCells", "uInset", "uRoundness", "uGrayscale", "uDim", "uReveal",
    "uPlaceholder", "uTone",
  ];
  const uniforms: Record<string, WebGLUniformLocation | null> = {};
  for (const name of uniformNames) uniforms[name] = gl.getUniformLocation(program, name);

  const corners: number[] = [];
  const indices: number[] = [];
  for (let y = 0; y <= GRID; y++) {
    for (let x = 0; x <= GRID; x++) corners.push((x / GRID) * 2 - 1, (y / GRID) * 2 - 1);
  }
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const i = y * (GRID + 1) + x;
      indices.push(i, i + 1, i + GRID + 1, i + 1, i + GRID + 2, i + GRID + 1);
    }
  }

  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const cornerBuffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW);
  const cornerLoc = gl.getAttribLocation(program, "aCorner");
  gl.enableVertexAttribArray(cornerLoc);
  gl.vertexAttribPointer(cornerLoc, 2, gl.FLOAT, false, 0, 0);
  const indexBuffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
  const tileBuffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, tileBuffer);
  const tileLoc = gl.getAttribLocation(program, "aTile");
  gl.enableVertexAttribArray(tileLoc);
  gl.vertexAttribPointer(tileLoc, 4, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(tileLoc, 1);
  gl.bindVertexArray(null);

  const atlasTexture = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, atlasTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
  gl.uniform1i(uniforms.uAtlas, 0);

  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const atlas = { canvas: document.createElement("canvas"), cells: 1, cell: 512, request: 0, dirty: false };
  const drag = { active: false, id: -1, x: 0, y: 0, dx: 0, dy: 0, moved: 0, start: 0 };
  const state = {
    width: 1, height: 1, tiles: [] as Vec3[], assign: [] as number[], count: 0,
    orientation: quatNormalize([0.08, -0.3, 0, 1]), axis: [0, 1, 0] as Vec3,
    speed: reduce ? 0 : 3.2, camera: 0, target: -1, front: 0, shown: -1,
    moving: true, reveal: 0, hovered: false, focused: false, idle: 0, settle: 0,
    tilePx: 0, layout: "side" as "side" | "stacked", shift: 0, started: false,
  };
  let raf = 0;
  let timer = 0;
  let last = 0;
  let visible = true;
  let alive = true;

  const tileRadius = (): number =>
    0.5 * RADIUS * Math.sqrt((4 * Math.PI) / Math.max(1, state.count)) * TILE_SIZE;
  const restDistance = (): number => {
    const aspect = state.width / state.height;
    const span = Math.tan(FOV / 2) * Math.min(1, aspect);
    return RADIUS + tileRadius() / (0.46 * ZOOM * span);
  };
  const measure = (): void => {
    const rest = restDistance();
    const radius = (tileRadius() / ((rest - RADIUS) * Math.tan(FOV / 2))) * (state.height / 2);
    const rounded = Math.round(radius);
    if (rounded !== state.tilePx) {
      state.tilePx = rounded;
      root.style.setProperty("--infinite-menu-tile", `${rounded}px`);
    }
    const mode = state.width / 2 - radius < 120 ? "stacked" : "side";
    state.layout = mode;
    info.dataset.layout = mode;
  };
  const nearest = (): number => {
    let best = 0;
    let bestZ = -2;
    for (let i = 0; i < state.tiles.length; i++) {
      const z = rotate(state.orientation, state.tiles[i])[2];
      if (z > bestZ) { bestZ = z; best = i; }
    }
    return best;
  };
  const neighbor = (from: number, direction: [number, number]): number => {
    const origin = rotate(state.orientation, state.tiles[from]);
    let best = -1;
    let bestScore = Infinity;
    for (let i = 0; i < state.tiles.length; i++) {
      if (i === from) continue;
      const c = rotate(state.orientation, state.tiles[i]);
      if (c[2] < 0) continue;
      const dx = c[0] - origin[0];
      const dy = c[1] - origin[1];
      const length = Math.hypot(dx, dy);
      if (length < 0.0001) continue;
      const align = (dx * direction[0] + dy * direction[1]) / length;
      if (align < 0.55) continue;
      const score = length * (2.2 - align);
      if (score < bestScore) { bestScore = score; best = i; }
    }
    return best;
  };
  const goTo = (index: number): void => {
    if (index < 0) return;
    state.target = index;
    state.speed = 0;
    state.idle = 0;
    wake();
  };
  const pick = (clientX: number, clientY: number): number => {
    const rect = canvas.getBoundingClientRect();
    const aspect = rect.width / rect.height;
    const span = Math.tan(FOV / 2);
    const x = (((clientX - rect.left) / rect.width) * 2 - 1) * aspect;
    const y = 1 - ((clientY - rect.top) / rect.height) * 2 - state.shift;
    const radius = tileRadius();
    let best = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < state.tiles.length; i++) {
      const c = rotate(state.orientation, state.tiles[i]);
      if (c[2] < 0.2) continue;
      const depth = state.camera - c[2] * RADIUS;
      const sx = (c[0] * RADIUS) / (depth * span);
      const sy = (c[1] * RADIUS) / (depth * span);
      const reach = (radius * (0.5 + 0.5 * c[2])) / (depth * span);
      const distance = Math.hypot(sx - x, sy - y);
      if (distance < reach && distance < bestDistance) { bestDistance = distance; best = i; }
    }
    return best;
  };
  const activate = (index: number): void => {
    const item = currentItems[state.assign[index] ?? 0];
    if (item?.project) onOpenProject?.(item.project);
  };
  const report = (): void => {
    const list = currentItems;
    const index = list.length ? (state.assign[state.front] ?? 0) % list.length : 0;
    if (!state.moving && index !== state.shown) {
      state.shown = index;
      activeIndex = index;
      titleEl.textContent = list[index]?.title ?? "";
      descEl.textContent = list[index]?.description ?? "";
      root.setAttribute("aria-label", list[index]?.title || "工程页面");
    }
  };
  const uploadAtlas = (): void => {
    atlas.dirty = false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
  };
  const layout = (): void => {
    if (COUNT === state.count) return;
    state.count = COUNT;
    state.tiles = sphere(COUNT);
    const items = Math.max(1, currentItems.length);
    const usage = new Array<number>(items).fill(0);
    state.assign = state.tiles.map(() => -1);
    state.tiles.forEach((tile, i) => {
      const near = state.tiles
        .map((other, j) => [j === i ? -2 : dot3(tile, other), j] as const)
        .sort((a, b) => b[0] - a[0])
        .slice(0, 6)
        .map(([, j]) => state.assign[j]);
      let chosen = -1;
      for (let k = 0; k < items; k++) {
        const candidate = (i + k) % items;
        if (near.includes(candidate)) continue;
        if (chosen < 0 || usage[candidate] < usage[chosen]) chosen = candidate;
      }
      if (chosen < 0) chosen = i % items;
      state.assign[i] = chosen;
      usage[chosen] += 1;
    });
    const data = new Float32Array(COUNT * 4);
    state.tiles.forEach((tile, i) => data.set([tile[0], tile[1], tile[2], state.assign[i]], i * 4));
    gl.bindBuffer(gl.ARRAY_BUFFER, tileBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    let first = -1;
    let firstZ = -2;
    state.tiles.forEach((tile, i) => {
      const z = rotate(state.orientation, tile)[2];
      if (state.assign[i] === 0 && z > firstZ) { firstZ = z; first = i; }
    });
    state.target = first;
  };
  const loadItems = (list: MenuItem[]): void => {
    currentItems = list;
    const request = ++atlas.request;
    const total = Math.max(1, list.length);
    atlas.cells = Math.ceil(Math.sqrt(total));
    atlas.cell = clamp(Math.floor(4096 / atlas.cells), 64, 512);
    atlas.canvas.width = atlas.cells * atlas.cell;
    atlas.canvas.height = atlas.cells * atlas.cell;
    const ctx = atlas.canvas.getContext("2d");
    ctx?.clearRect(0, 0, atlas.canvas.width, atlas.canvas.height);
    uploadAtlas();
    state.count = 0;
    state.shown = -1;
    layout();
    let pending = list.length;
    if (!pending) state.started = true;
    list.forEach((item, index) => {
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.decoding = "async";
      const done = (): void => { pending -= 1; if (pending <= 0) state.started = true; wake(); };
      image.onload = () => {
        if (!alive || request !== atlas.request || !ctx) return;
        const size = atlas.cell;
        const scale = Math.max(size / image.naturalWidth, size / image.naturalHeight);
        const width = image.naturalWidth * scale;
        const height = image.naturalHeight * scale;
        const x = (index % atlas.cells) * size;
        const y = Math.floor(index / atlas.cells) * size;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, size, size);
        ctx.clip();
        ctx.drawImage(image, x + (size - width) / 2, y + (size - height) / 2, width, height);
        ctx.restore();
        atlas.dirty = true;
        done();
      };
      image.onerror = () => { if (alive && request === atlas.request) done(); };
      image.src = item.image;
    });
  };

  const render = (): void => {
    const aspect = state.width / state.height;
    const f = 1 / Math.tan(FOV / 2);
    const near = 0.05;
    const far = 50;
    const projection = new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) / (near - far), -1,
      0, 0, (2 * far * near) / (near - far), 0,
    ]);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(program);
    gl.uniform4f(uniforms.uOrientation, state.orientation[0], state.orientation[1], state.orientation[2], state.orientation[3]);
    gl.uniformMatrix4fv(uniforms.uProjection, false, projection);
    gl.uniform1f(uniforms.uCamera, state.camera);
    gl.uniform1f(uniforms.uRadius, RADIUS);
    gl.uniform1f(uniforms.uTileRadius, tileRadius());
    gl.uniform4f(uniforms.uSpin, state.axis[0], state.axis[1], state.axis[2], reduce ? 0 : state.speed);
    gl.uniform1f(uniforms.uStretch, STRETCH);
    gl.uniform1f(uniforms.uShift, state.shift);
    gl.uniform1f(uniforms.uCells, atlas.cells);
    gl.uniform1f(uniforms.uInset, 2 / atlas.cell);
    gl.uniform1f(uniforms.uRoundness, ROUNDNESS);
    gl.uniform1f(uniforms.uGrayscale, GRAYSCALE ? 1 : 0);
    gl.uniform1f(uniforms.uDim, DIM * (0.45 + 0.55 * state.settle));
    gl.uniform1f(uniforms.uReveal, state.reveal);
    gl.uniform3f(uniforms.uPlaceholder, 0.13, 0.12, 0.15);
    gl.uniform3f(uniforms.uTone, 0.04, 0.035, 0.05);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasTexture);
    gl.bindVertexArray(vao);
    gl.drawElementsInstanced(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0, state.tiles.length);
    gl.bindVertexArray(null);
  };

  const frame = (now: number): void => {
    raf = 0;
    if (!alive || root.hidden) return;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    last = now;
    layout();
    if (atlas.dirty) uploadAtlas();
    if (state.started) state.reveal = Math.min(1, state.reveal + dt / (reduce ? 0.01 : 0.7));
    const minSide = Math.min(state.width, state.height);

    if (drag.active) {
      if (drag.dx || drag.dy) {
        const length = Math.hypot(drag.dx, drag.dy);
        const angle = (length / minSide) * 2.6;
        const axis = normalize3([drag.dy, drag.dx, 0]);
        state.orientation = quatNormalize(quatMultiply(quatAxisAngle(axis, angle), state.orientation));
        const blend = 1 - Math.exp(-dt * 30);
        state.axis = normalize3(state.axis.map((v, i) => v + (axis[i] - v) * blend) as Vec3);
        state.speed += (angle / dt - state.speed) * blend;
        drag.dx = 0;
        drag.dy = 0;
      } else {
        state.speed *= Math.exp(-dt * 14);
      }
    } else {
      if (state.speed > 0.0005) {
        state.orientation = quatNormalize(quatMultiply(quatAxisAngle(state.axis, state.speed * dt), state.orientation));
        state.speed *= Math.exp(-dt * (6 - 5 * INERTIA));
      } else {
        state.speed = 0;
      }
      const goal = state.target >= 0 ? state.target : nearest();
      const current = rotate(state.orientation, state.tiles[goal]);
      const angle = Math.acos(clamp(dot3(current, FRONT as unknown as Vec3), -1, 1));
      const pull = clamp(1 - state.speed / 1.4, 0, 1);
      if (angle > 0.0002 && pull > 0) {
        const axis = cross3(current, FRONT as unknown as Vec3);
        const step = angle * (1 - Math.exp(-dt * (state.target >= 0 ? 6 : 8))) * pull;
        if (Math.hypot(axis[0], axis[1], axis[2]) > 1e-6) {
          state.orientation = quatNormalize(quatMultiply(quatAxisAngle(normalize3(axis), step), state.orientation));
        }
      } else if (state.target >= 0 && state.speed === 0) {
        state.target = -1;
      }
      state.front = goal;
    }

    const settledAngle = Math.acos(clamp(rotate(state.orientation, state.tiles[state.front])[2], -1, 1));
    const moving = drag.active || state.speed > 0.08 || settledAngle > 0.01;
    if (moving !== state.moving) {
      state.moving = moving;
      info.dataset.moving = String(moving);
    }
    state.settle += ((moving ? 0 : 1) - state.settle) * (1 - Math.exp(-dt * (moving ? 10 : 3)));
    if (!moving) report();

    const rest = restDistance();
    const pullAmount = clamp(drag.active ? 1 : state.speed / 2.2, 0, 1);
    const target = rest + PULL_BACK * pullAmount * RADIUS * 1.25 + (1 - state.reveal) * RADIUS * 1.5;
    if (!state.camera) state.camera = target + RADIUS;
    state.camera += (target - state.camera) * (1 - Math.exp(-dt * 4.5));

    measure();
    const shiftTarget = state.layout === "stacked" ? Math.min(0.3, 72 / state.height) : 0;
    state.shift += (shiftTarget - state.shift) * (1 - Math.exp(-dt * 6));
    render();

    const busy =
      moving ||
      Math.abs(target - state.camera) > 0.001 ||
      Math.abs(shiftTarget - state.shift) > 0.0005 ||
      Math.abs((moving ? 0 : 1) - state.settle) > 0.002 ||
      state.reveal < 1 ||
      atlas.dirty ||
      !state.started;
    if (busy) raf = requestAnimationFrame(frame);
    else last = 0;
  };

  function wake(): void {
    clearTimeout(timer);
    if (raf || !alive || root.hidden) return;
    raf = requestAnimationFrame(frame);
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    canvas.setPointerCapture?.(event.pointerId);
    drag.active = true;
    drag.id = event.pointerId;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.dx = 0;
    drag.dy = 0;
    drag.moved = 0;
    drag.start = performance.now();
    state.target = -1;
    wake();
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (!drag.active || event.pointerId !== drag.id) return;
    drag.dx += event.clientX - drag.x;
    drag.dy += event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.moved += Math.hypot(drag.dx, drag.dy);
    wake();
  };
  const onPointerUp = (event: PointerEvent): void => {
    if (!drag.active || event.pointerId !== drag.id) return;
    drag.active = false;
    canvas.releasePointerCapture?.(event.pointerId);
    if (drag.moved < 6 && performance.now() - drag.start < 450) {
      const index = pick(event.clientX, event.clientY);
      if (index >= 0 && index === state.front) activate(index);
      else if (index >= 0) goTo(index);
    }
    wake();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const directions: Record<string, [number, number]> = {
      ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1],
    };
    if (directions[event.key]) {
      event.preventDefault();
      goTo(neighbor(state.target >= 0 ? state.target : state.front, directions[event.key]));
    } else if (event.key === "Enter" && event.target === root) {
      event.preventDefault();
      activate(state.front);
    }
  };
  const resize = (): void => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    state.width = Math.max(1, root.clientWidth);
    state.height = Math.max(1, root.clientHeight);
    canvas.width = Math.round(state.width * dpr);
    canvas.height = Math.round(state.height * dpr);
    render();
    wake();
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  root.addEventListener("keydown", onKeyDown);
  root.addEventListener("pointerenter", () => { state.hovered = true; });
  root.addEventListener("pointerleave", () => { state.hovered = false; wake(); });
  new ResizeObserver(resize).observe(root);
  new IntersectionObserver((entries) => {
    // 只做唤醒，不再用 visible 阻断渲染循环：
    // 之前 hidden 时 observer 把 visible 置 false，show 后就再也不画第一帧（黑屏）。
    if (entries.some((e) => e.isIntersecting)) {
      visible = true;
      last = 0;
      wake();
    }
  }).observe(root);

  engineApi = { loadItems, resize, wake };
  resize();
}

export function setOnOpenProject(fn: (p: Project) => void): void {
  onOpenProject = fn;
}

export function showProjectsPage(): void {
  window.dispatchEvent(new Event("mori:close-web-browser"));
  const root = ensureRoot();
  root.getAnimations().forEach((a) => a.cancel());
  root.hidden = false;
  engineApi?.resize();
  // 出现：透明度 + 轻微上浮，先就位再显示内容（WebGL 自带 reveal）
  root.animate(
    [
      { opacity: 0, transform: "translateY(10px) scale(0.985)" },
      { opacity: 1, transform: "translateY(0) scale(1)" },
    ],
    { duration: 320, easing: "ease-out" },
  );
  engineApi?.loadItems(buildItems(loadProjects()));
  engineApi?.wake();
  requestAnimationFrame(() => root.focus());
}

export function hideProjectsPage(): void {
  const root = rootEl;
  if (!root || root.hidden) return;
  root.getAnimations().forEach((a) => a.cancel());
  const anim = root.animate(
    [
      { opacity: 1, transform: "translateY(0) scale(1)" },
      { opacity: 0, transform: "translateY(10px) scale(0.985)" },
    ],
    { duration: 240, easing: "ease-in", fill: "both" },
  );
  const done = (): void => {
    root.hidden = true;
    anim.cancel();
  };
  anim.finished.then(done).catch(done);
}

export function isProjectsPageOpen(): boolean {
  return Boolean(rootEl && !rootEl.hidden);
}

export function createProject(prompt: string): Project {
  const first = prompt.split("\n")[0].trim();
  const name = first ? (first.length > 24 ? `${first.slice(0, 24)}…` : first) : "未命名项目";
  const project: Project = {
    id: `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    updatedAt: Date.now(),
  };
  saveProjects([...loadProjects(), project]);
  if (rootEl && !rootEl.hidden) engineApi?.loadItems(buildItems(loadProjects()));
  return project;
}
