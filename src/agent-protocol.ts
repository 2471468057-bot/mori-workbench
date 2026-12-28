/**
 * agent-protocol.ts — 注入给 Agent 的工具协议说明
 *
 * 说明两件事：
 *   1. 源码就在工作区里，可以直接用 fs / pwsh 工具改
 *   2. 无限画布通过 <工作区>/.mori/ 下的文件协议操控
 *
 * 这段文本只在会话里注入一次（见 dsh-client.ts）。
 */

/** 画布命令的完整清单，和 canvas-bridge.ts 的执行分支一一对应 */
const CANVAS_OPS = [
  '{"op":"add_node","kind":"image|text","x":0,"y":0,"title":"标题","body":"正文"}',
  '{"op":"move_node","id":"<节点id>","x":120,"y":80}',
  '{"op":"update_node","id":"<节点id>","patch":{"title":"新标题","width":320,"height":240}}',
  '{"op":"update_params","id":"<节点id>","patch":{"prompt":"提示词","quality":"2K","ratio":"16:9"}}',
  '{"op":"generate","id":"<节点id>","prompt":"要生成的画面描述","quality":"2K","ratio":"16:9"}',
  '{"op":"focus","id":"<节点id>"}',
  '{"op":"connect","from":"<节点id>","to":"<节点id>"}',
  '{"op":"remove_node","id":"<节点id>"}',
  '{"op":"select","id":"<节点id>"}',
  '{"op":"camera","x":0,"y":0,"scale":1}',
];

/**
 * 生成工具协议文本。
 * @param workspace 当前工作区绝对路径
 */
export function buildToolProtocol(workspace: string): string {
  const dir = `${workspace}\\.mori`;
  return [
    "【工具协议】",
    `工作区（沙箱根）：${workspace}`,
    "",
    "0) 只能用本地画布出图（硬性要求）",
    "用户要画面、卡片、排版、连线等任何画布操作时，一律走下面的「无限画布操控（文件协议）」。",
    "禁止使用这些外部服务：dreamina-canvas / 即梦 / jimeng / 任何网页版生图。",
    "禁止运行 dreamina-canvas 命令、禁止调用相关 skill、禁止上传素材到外部平台。",
    "本项目所有图像都必须由本地 ComfyUI 通过下面的 generate 命令生成。",
    "",
    "1) 源码操控",
    "你有文件读写（read_file / write_file / edit_file / list_dir / glob / grep）与 PowerShell 工具，",
    "工作区内的源码可以直接查看和修改。改完请自己跑类型检查或构建确认，不要只改不验。",
    "",
    "2) 无限画布操控（文件协议）",
    `命令文件：${dir}\\canvas.jsonl`,
    `状态文件：${dir}\\canvas-state.json`,
    `结果文件：${dir}\\canvas-results.jsonl`,
    "",
    "工作方式：",
    "· 先读 canvas-state.json 看当前有哪些节点、id、连线和相机；",
    "· 再把要做的操作按「一行一个 JSON」追加到 canvas.jsonl；",
    "· MORI 大约每 0.7 秒取一次命令并执行，执行结果写进 canvas-results.jsonl；",
    "· 执行后 canvas-state.json 会更新，确认结果再继续下一步。",
    "",
    "支持的 op（每行一个，不要包数组）：",
    ...CANVAS_OPS.map((op) => `  ${op}`),
    "",
    "注意：",
    "· add_node 产生的 id 会写进 canvas-results.jsonl，下一步要用就去那里取；",
    "· 追加命令用 PowerShell：Add-Content -Path '<工作区>\\.mori\\canvas.jsonl' -Value '<一行一个JSON>' -Encoding utf8；",
    "· 一次只追加一行 JSON，不要包数组；",
    "· 坐标是画布世界坐标，不是屏幕像素。",
    "",
    "要出图（用户要画面/配图/插画等）：",
    "· 只用本地画布的 generate 命令出图。绝对不要用 dreamina-canvas / 即梦 / 网页版生图；",
    "· 先 add_node 建一个 kind=image 的节点（不要自己编 x/y 坐标，省略即可，会放在当前视野中心），",
    "· 再发 generate 命令填 id 与 prompt，本地 ComfyUI 会真的出图并回填到节点；",
    "· 光设 prompt（update_params）不会出图，必须发 generate；",
    "· 多张图的做法：先给每张卡片 update_params 写好 prompt，再逐个 generate；",
    "· generate 返回「画布正在生成中，请稍后」时，说明上一张还在跑——等 60 秒再看",
    "  canvas-results.jsonl，不要连续重发，重发不会变快；",
    "· 一张图通常要 60~90 秒，请耐心等待结果再决定下一步；",
    "· 不要发 camera 命令去调坐标（容易跑偏）；想让人看到某张卡片就发 focus 并填它的 id；",
    "· 出图成功后告诉用户结果出现在画布上即可，不要贴外部链接。",
    "",
  ].join("\n");
}