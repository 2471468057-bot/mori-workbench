# ai-canvas 副本管理机制

> 2026-11-23 建立。取代旧的「三份手工同步」机制。

---

## 一、三层目录结构

```
G:\_ref-mori-legacy\hypergryph-launcher\canvas-store\
├── base\                  固定基底（只读，永不改动）
│   └── ai-canvas\         812 个文件，初始化快照
├── active\                唯一运行来源（dev / prod / iframe 全部只读这一份）
│   └── ai-canvas\
└── backup\                唯一备份槽（只保留最新一份）
    ├── ai-canvas_画布引擎完整快照_YYYY-MM-DD\
    │   └── manifest.json
    └── .last-backup       上次备份时间戳
```

### 各层职责

| 层 | 读写规则 |
|---|---|
| `base/` | **只读**。初始化后永不写入、永不覆盖、不参与轮换。Windows 只读属性已设置；删除会破坏基线。 |
| `active/` | **唯一运行来源**。dev 伺服、prod 打包、iframe 加载、画布回退全部只读这一份。 |
| `backup/` | **唯一备份槽**。永远只有一份，新备份覆盖旧的，不堆积多版本。 |

---

## 二、唯一运行来源配置

### dev（Vite）

`vite.config.ts` 的 `serve-official-live` 插件与 `localFirst()`：

```ts
// URL /official/ai-canvas/xxx → canvas-store/active/ai-canvas/xxx
// 注意去掉 URL 里的 official/ 一层，active 目录本身就叫 ai-canvas
const file = rel.startsWith("official/ai-canvas/")
  ? resolve(process.cwd(), "canvas-store", "active", rel.slice("official/".length))
  : resolve(process.cwd(), "public", rel);
```

✅ 已验证：临时在 active 的 `index.html` 加标记，dev server 返回的页面立即包含该标记。

### prod（Tauri）

`npm run build` 现在先执行同步脚本：

```json
"build": "node scripts/sync-canvas.mjs && tsc && vite build"
```

`scripts/sync-canvas.mjs` 把 `canvas-store/active/ai-canvas` 全量覆盖到 `dist/official/ai-canvas`。Tauri 的 `frontendDist: "../dist"` 只读这一份。

### iframe

`src/shell.ts`：`PROD_SRC = "/official/ai-canvas/index.html"`。经上面的 dev 插件，最终仍落到 active。

---

## 三、备份脚本

`scripts/canvas-backup.mjs`：

| 命令 | npm script | 说明 |
|---|---|---|
| `node scripts/canvas-backup.mjs --rotate` | `npm run canvas:rotate` | 每 7 天轮换；未到期跳过 |
| `node scripts/canvas-backup.mjs --backup` | `npm run canvas:backup` | 手动立即备份（覆盖旧备份）|
| `node scripts/canvas-backup.mjs --info` | `npm run canvas:info` | 查看当前备份的 manifest |
| `node scripts/canvas-backup.mjs --restore` | `npm run canvas:restore` | 从备份恢复到 active（需输入 yes）|

### 轮换规则

- 周期 **7 天**，以 `.last-backup` 的时间戳为准
- 到周期后：把 active 全量快照复制到 backup，**覆盖**上一份
- base 不参与轮换，永不被覆盖
- 失败安全：先写暂存目录 → 再替换旧备份 → 最后更新时间戳；任何一步失败都不触碰 base 与 active

### 命名规范

```
ai-canvas_画布引擎完整快照_2026-11-23
```

格式：`组件名_用途简述_YYYY-MM-DD`，禁止乱码或纯时间命名。

### manifest.json

每次备份写入：

```json
{
  "timestamp": "2026-11-23 16:37",
  "component": "ai-canvas",
  "purpose": "无限画布前端：React Flow 画布引擎、节点/连线渲染、生成面板与交互逻辑的完整构建产物",
  "sourceHash": "b82321d09ea22c5c",
  "fileCount": 812,
  "task": "no-git",
  "reason": "手动触发",
  "note": "基底 base/ 永不改动；本备份仅保存 active 的一份快照，新备份会覆盖旧备份。"
}
```

字段：时间戳 / 组件 / 中文用途 / 版本来源哈希 / 所属任务或分支 / 备份原因。

---

## 四、恢复备份

```powershell
cd G:\_ref-mori-legacy\hypergryph-launcher
npm run canvas:restore
# 提示「确认恢复？输入 yes 继续：」→ 输入 yes
```

恢复流程：

1. 找到 backup 下唯一的备份目录，打印时间与哈希
2. 二次确认
3. 复制备份内容到暂存目录（**排除 manifest.json**）
4. 旧 active 改名为 `.active-old`（保留，不直接删）
5. 暂存目录转正为 active

恢复后确认无误，可手动删除 `.active-old`。**base 全程不受影响。**

---

## 五、只读保护

`base/ai-canvas` 下所有文件已设置 Windows **ReadOnly** 属性。

脚本层面：`canvas-backup.mjs` 只写 backup，不引用 base 作为目标；`sync-canvas.mjs` 只读 active、只写 dist。

如需修改基线，必须人工：

```powershell
# 1) 解除只读
Get-ChildItem 'G:\_ref-mori-legacy\hypergryph-launcher\canvas-store\base\ai-canvas' -Recurse -File | ForEach-Object { $_.Attributes = 'Normal' }
# 2) 人工确认修改
# 3) 重新加只读
Get-ChildItem '...\base\ai-canvas' -Recurse -File | ForEach-Object { $_.Attributes = 'ReadOnly' }
```

---

## 六、验证记录（2026-11-23）

| 项 | 结果 |
|---|---|
| 三层目录建立 | base 812 / active 812 / backup 0 文件 |
| base 只读属性 | 已设置 |
| `--backup` 手动备份 | ✅ 生成 `ai-canvas_画布引擎完整快照_2026-11-23`，812 文件，哈希 `b82321d09ea22c5c` |
| manifest 生成 | ✅ 8 个字段齐全 |
| `--info` 查看 | ✅ 正确输出 manifest |
| `--rotate` 未到期 | ✅ 正确跳过（已过 0 天，周期 7 天）|
| 重复备份覆盖 | ✅ 备份目录数始终为 **1** |
| dev 从 active 读取 | ✅ 临时标记测试通过 |
| prod 同步 | `sync-canvas.mjs` 已接入 build |

---

## 七、迁移后的旧副本

旧的三份副本**未删除**（你要求先保留）：

| 路径 | 状态 |
|---|---|
| `hypergryph-launcher\official\ai-canvas` | 保留，不再作为运行来源 |
| `hypergryph-launcher\public\official\ai-canvas` | 保留，不再作为运行来源 |
| `hypergryph-launcher\dist\official\ai-canvas` | 由 `sync-canvas.mjs` 从 active 覆盖 |

现在唯一的运行来源是 `canvas-store/active/ai-canvas`。
