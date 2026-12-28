import React, { useState } from "react";
import { Handle, Position } from "@xyflow/react";
import { useCollab } from "../collab.js";
import { L } from "../i18n.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default function ApiNode({ id, data, selected }) {
  const { updateNodeData } = useCollab();
  const [busy, setBusy] = useState(false);
  const update = (patch) => updateNodeData(id, patch);

  const generate = async () => {
    if (busy) return;
    const base = String(data.baseUrl || "").replace(/\/+$/, "");
    if (!base) { update({ status: L.failed + "\uff1a\u672a\u586b\u5199 Base URL" }); return; }
    const promptText = String(data.prompt || "");
    if (!promptText.trim()) { update({ status: L.emptyPrompt }); return; }

    const url = /\/v1$/.test(base) ? base + "/images/generations" : base + "/v1/images/generations";
    setBusy(true);
    update({ status: L.generating });
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(data.apiKey ? { authorization: "Bearer " + data.apiKey } : {}),
        },
        body: JSON.stringify({
          model: data.model || "",
          prompt: promptText,
          n: 1,
          size: data.size || "1024x1024",
          response_format: "b64_json",
        }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error("HTTP " + res.status + " " + text.slice(0, 160));
      let body;
      try { body = JSON.parse(text); } catch (_) { throw new Error("\u975e JSON \u54cd\u5e94"); }
      const item = body && body.data && body.data[0];
      const image = item && (item.b64_json ? "data:image/png;base64," + item.b64_json : item.url || "");
      if (!image) throw new Error(L.noImage);
      update({ image, status: L.done });
    } catch (err) {
      update({ status: L.failed + "\uff1a" + String(err && err.message ? err.message : err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={"mori-node" + (selected ? " is-selected" : "")}>
      <Handle type="target" position={Position.Left} />
      <div className="mori-node-head">
        <span className="mori-node-title">{data.title || L.apiTitle}</span>
        <span className="mori-node-tag">API</span>
      </div>
      <label className="mori-field">
        <span>{L.prompt}</span>
        <textarea rows={2} value={data.prompt || ""} placeholder={L.prompt}
                  onChange={(e) => update({ prompt: e.target.value })} />
      </label>
      <label className="mori-field">
        <span>{L.baseUrl}</span>
        <input value={data.baseUrl || ""} placeholder="https://api.example.com"
               onChange={(e) => update({ baseUrl: e.target.value })} />
      </label>
      <label className="mori-field">
        <span>{L.apiKey}</span>
        <input type="password" value={data.apiKey || ""} placeholder="sk-..."
               onChange={(e) => update({ apiKey: e.target.value })} />
      </label>
      <div className="mori-row">
        <label className="mori-field mori-field--half">
          <span>{L.model}</span>
          <input value={data.model || ""} placeholder="gpt-image-1"
                 onChange={(e) => update({ model: e.target.value })} />
        </label>
        <label className="mori-field mori-field--half">
          <span>{L.size}</span>
          <input value={data.size || ""} placeholder="1024x1024"
                 onChange={(e) => update({ size: e.target.value })} />
        </label>
      </div>
      <button className="mori-btn mori-btn--primary mori-node-btn" disabled={busy} onClick={generate}>
        {busy ? L.generating : L.generate}
      </button>
      {data.status ? <div className="mori-node-status">{data.status}</div> : null}
      {data.image ? <img className="mori-node-img" src={data.image} alt="result" /> : null}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}