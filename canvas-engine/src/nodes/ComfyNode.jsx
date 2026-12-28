import React, { useEffect, useRef, useState } from "react";
import { Handle, Position } from "@xyflow/react";
import { useCollab } from "../collab.js";
import { L } from "../i18n.js";

// A minimal ComfyUI API-format text2image workflow; {{PROMPT}} is substituted
// at generation time.
const SAMPLE_WORKFLOW = JSON.stringify({
  "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "v1-5-pruned-emaonly.safetensors" } },
  "2": { class_type: "CLIPTextEncode", inputs: { text: "{{PROMPT}}", clip: ["1", 1] } },
  "3": { class_type: "CLIPTextEncode", inputs: { text: "low quality, blurry", clip: ["1", 1] } },
  "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "5": {
    class_type: "KSampler",
    inputs: {
      seed: 1, steps: 20, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1,
      model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0],
    },
  },
  "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
  "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "mori" } },
}, null, 2);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default function ComfyNode({ id, data, selected }) {
  const { updateNodeData } = useCollab();
  const [busy, setBusy] = useState(false);
  const [showWf, setShowWf] = useState(false);
  const cancelled = useRef(false);

  useEffect(() => () => { cancelled.current = true; }, []);

  const update = (patch) => updateNodeData(id, patch);

  const generate = async () => {
    if (busy) return;
    const server = String(data.serverUrl || "").replace(/\/+$/, "");
    if (!server) { update({ status: L.failed + "\uff1a\u672a\u586b\u5199\u670d\u52a1\u5668" }); return; }
    const promptText = String(data.prompt || "");
    if (!promptText.trim()) { update({ status: L.emptyPrompt }); return; }

    const wfText = (data.workflow && data.workflow.trim()) ? data.workflow : SAMPLE_WORKFLOW;
    let wf;
    try { wf = JSON.parse(wfText); } catch (e) { update({ status: L.workflowParse + "\uff1a" + e.message }); return; }

    const escaped = JSON.stringify(promptText).slice(1, -1);
    const injected = JSON.parse(JSON.stringify(wf, (k, v) => (typeof v === "string" ? v.replace(/\{\{PROMPT\}\}/g, escaped) : v)));

    setBusy(true);
    cancelled.current = false;
    update({ status: L.generating });
    const clientId = "mori-" + Math.random().toString(36).slice(2, 10);

    // best-effort progress socket (ignored when the server has no ws endpoint)
    let ws = null;
    try {
      ws = new WebSocket(server.replace(/^http/, "ws") + "/ws?clientId=" + clientId);
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(ev.data);
          if (m.type === "progress" && m.data && typeof m.data.value === "number") {
            update({ status: L.generating + " " + m.data.value + "/" + m.data.max });
          }
        } catch (_) { /* ignore */ }
      };
    } catch (_) { ws = null; }

    try {
      const res = await fetch(server + "/prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: injected, client_id: clientId }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status + " " + (await res.text()).slice(0, 160));
      const body = await res.json();
      const promptId = body && (body.prompt_id || body.promptId);
      if (!promptId) throw new Error("\u54cd\u5e94\u4e2d\u7f3a\u5c11 prompt_id");

      for (let i = 0; i < 120; i++) {
        if (cancelled.current) return;
        await sleep(1000);
        const hist = await fetch(server + "/history/" + encodeURIComponent(promptId))
          .then((r) => r.json()).catch(() => null);
        const entry = hist && hist[promptId];
        if (entry && entry.outputs) {
          const images = Object.values(entry.outputs).flatMap((o) => o.images || []);
          if (images.length) {
            const im = images[0];
            const url = server + "/view?filename=" + encodeURIComponent(im.filename || "")
              + "&subfolder=" + encodeURIComponent(im.subfolder || "")
              + "&type=" + encodeURIComponent(im.type || "output");
            update({ image: url, status: L.done });
            return;
          }
        }
      }
      throw new Error("\u8d85\u65f6\uff1a120s \u5185\u672a\u53d6\u5230\u56fe\u7247");
    } catch (err) {
      update({ status: L.failed + "\uff1a" + String(err && err.message ? err.message : err) });
    } finally {
      if (ws) { try { ws.close(); } catch (_) {} }
      setBusy(false);
    }
  };

  return (
    <div className={"mori-node" + (selected ? " is-selected" : "")}>
      <Handle type="target" position={Position.Left} />
      <div className="mori-node-head">
        <span className="mori-node-title">{data.title || L.comfyTitle}</span>
        <span className="mori-node-tag">ComfyUI</span>
      </div>
      <label className="mori-field">
        <span>{L.prompt}</span>
        <textarea rows={2} value={data.prompt || ""} placeholder={L.prompt}
                  onChange={(e) => update({ prompt: e.target.value })} />
      </label>
      <label className="mori-field">
        <span>{L.serverUrl}</span>
        <input value={data.serverUrl || ""} placeholder="http://127.0.0.1:8188"
               onChange={(e) => update({ serverUrl: e.target.value })} />
      </label>
      <details className="mori-wf" open={showWf} onToggle={(e) => setShowWf(e.target.open)}>
        <summary>{L.workflow}</summary>
        <textarea rows={5} value={data.workflow || ""} placeholder={SAMPLE_WORKFLOW}
                  onChange={(e) => update({ workflow: e.target.value })} />
      </details>
      <button className="mori-btn mori-btn--primary mori-node-btn" disabled={busy} onClick={generate}>
        {busy ? L.generating : L.generate}
      </button>
      {data.status ? <div className="mori-node-status">{data.status}</div> : null}
      {data.image ? <img className="mori-node-img" src={data.image} alt="result" /> : null}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}