import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  applyNodeChanges,
  applyEdgeChanges,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import ComfyNode from "./nodes/ComfyNode.jsx";
import ApiNode from "./nodes/ApiNode.jsx";
import { CollabContext, DEFAULT_WS, DEFAULT_ROOM, seedNodes } from "./collab.js";
import { L } from "./i18n.js";

const nodeTypes = { comfy: ComfyNode, api: ApiNode };
const COLORS = ["#ffb648", "#3ddc84", "#4aa3ff", "#c77dff", "#ff7a7a"];
const pickColor = () => COLORS[Math.floor(Math.random() * COLORS.length)];

export default function App() {
  const [nodes, setNodes] = useState([]);
  const [edges, setEdges] = useState([]);
  const [roomDraft, setRoomDraft] = useState(DEFAULT_ROOM);
  const [room, setRoom] = useState(DEFAULT_ROOM);
  const [wsUrl, setWsUrl] = useState(DEFAULT_WS);
  const [status, setStatus] = useState("connecting");
  const [peers, setPeers] = useState([]);
  const [addType, setAddType] = useState("comfy");

  const collab = useRef(null);
  const remote = useRef(false);
  const flowRef = useRef(null);
  const lastCursor = useRef(0);
  const user = useRef({
    name: "User-" + Math.random().toString(36).slice(2, 6).toUpperCase(),
    color: pickColor(),
  });

  // ---- Yjs session (room / server switchable) ----
  useEffect(() => {
    let alive = true;
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(wsUrl, room, doc, { connect: true });
    const nodeMap = doc.getMap("nodes");
    const edgeMap = doc.getMap("edges");
    const awareness = provider.awareness;
    awareness.setLocalStateField("user", user.current);

    const sync = () => {
      remote.current = true;
      const ns = [];
      nodeMap.forEach((v) => ns.push(v));
      const es = [];
      edgeMap.forEach((v) => es.push(v));
      setNodes(ns);
      setEdges(es);
      window.setTimeout(() => { remote.current = false; }, 0);
    };

    const onAware = () => {
      const out = [];
      awareness.getStates().forEach((st, clientId) => {
        if (clientId === awareness.clientID) return;
        if (st && st.user) out.push({ clientId, user: st.user, cursor: st.cursor || null });
      });
      setPeers(out);
    };

    awareness.on("change", onAware);
    provider.on("status", (evt) => {
      if (!alive) return;
      setStatus(evt.status === "connected" ? "connected" : "connecting");
    });
    provider.on("connection-error", () => { if (alive) setStatus("error"); });

    doc.transact(() => {
      if (nodeMap.size === 0) {
        seedNodes().forEach((n) => { if (!nodeMap.has(n.id)) nodeMap.set(n.id, n); });
      }
    });
    nodeMap.observe(sync);
    edgeMap.observe(sync);
    sync();

    collab.current = { doc, provider, nodeMap, edgeMap, awareness };
    return () => {
      alive = false;
      awareness.off("change", onAware);
      nodeMap.unobserve(sync);
      edgeMap.unobserve(sync);
      provider.destroy();
      doc.destroy();
      collab.current = null;
    };
  }, [room, wsUrl]);

  // ---- graph mutations ----
  const onNodesChange = useCallback((changes) => {
    setNodes((nds) => applyNodeChanges(changes, nds));
    const c = collab.current;
    if (!c) return;
    changes.forEach((ch) => { if (ch.type === "remove") c.nodeMap.delete(ch.id); });
  }, []);

  const onEdgesChange = useCallback((changes) => {
    setEdges((es) => applyEdgeChanges(changes, es));
    const c = collab.current;
    if (!c) return;
    changes.forEach((ch) => { if (ch.type === "remove") c.edgeMap.delete(ch.id); });
  }, []);

  const onNodeDragStop = useCallback((_evt, node) => {
    const c = collab.current;
    if (!c || remote.current) return;
    const cur = c.nodeMap.get(node.id);
    if (cur) c.nodeMap.set(node.id, { ...cur, position: node.position });
  }, []);

  const onConnect = useCallback((conn) => {
    const c = collab.current;
    if (!c) return;
    const id = "e-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
    c.edgeMap.set(id, { id, source: conn.source, target: conn.target, animated: true });
  }, []);

  // Notify the MORI shell so the sidebar hot zone pauses while the canvas owns focus.
  useEffect(() => {
    const onIn = (e) => {
      const m = document.getElementById("mori-canvas-mount");
      if (m && m.contains(e.target)) window.__MORI_CANVAS_FOCUSED__ = true;
    };
    const onOut = (e) => {
      const m = document.getElementById("mori-canvas-mount");
      if (!m || !m.contains(e.relatedTarget)) window.__MORI_CANVAS_FOCUSED__ = false;
    };
    document.addEventListener("focusin", onIn, true);
    document.addEventListener("focusout", onOut, true);
    return () => {
      document.removeEventListener("focusin", onIn, true);
      document.removeEventListener("focusout", onOut, true);
    };
  }, []);

  const updateNodeData = useCallback((id, patch) => {
    const c = collab.current;
    if (!c) return;
    const cur = c.nodeMap.get(id);
    if (!cur) return;
    c.nodeMap.set(id, { ...cur, data: { ...cur.data, ...patch } });
  }, []);

  const collabValue = useMemo(() => ({ updateNodeData, user: user.current }), [updateNodeData]);

  const addNode = useCallback(() => {
    const c = collab.current;
    if (!c) return;
    const id = "n-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
    const position = { x: 120 + Math.random() * 260, y: 180 + Math.random() * 180 };
    const node = addType === "comfy"
      ? { id, type: "comfy", position, data: { title: L.comfyTitle, prompt: "", serverUrl: "http://127.0.0.1:8188", workflow: "", status: "", image: "" } }
      : { id, type: "api", position, data: { title: L.apiTitle, prompt: "", baseUrl: "", apiKey: "", model: "", size: "1024x1024", status: "", image: "" } };
    c.nodeMap.set(id, node);
  }, [addType]);

  // ---- presence cursors (coordinates relative to the flow wrapper) ----
  const onPointerMove = useCallback((evt) => {
    const c = collab.current;
    if (!c) return;
    const now = Date.now();
    if (now - lastCursor.current < 40) return;
    lastCursor.current = now;
    const rect = flowRef.current ? flowRef.current.getBoundingClientRect() : { left: 0, top: 0 };
    c.awareness.setLocalStateField("cursor", {
      x: Math.round(evt.clientX - rect.left),
      y: Math.round(evt.clientY - rect.top),
    });
  }, []);

  return (
    <CollabContext.Provider value={collabValue}>
      <div className="mori-canvas-root">
        <div className="mori-canvas-toolbar">
          <span className="mori-dot" data-state={status} />
          <label>{L.room}</label>
          <input className="mori-input mori-input--room" value={roomDraft}
                 onChange={(e) => setRoomDraft(e.target.value)} placeholder={L.roomHolder} />
          <button className="mori-btn" onClick={() => setRoom((roomDraft || DEFAULT_ROOM).trim())}>{L.join}</button>
          <label>{L.server}</label>
          <input className="mori-input mori-input--ws" value={wsUrl} onChange={(e) => setWsUrl(e.target.value)} />
          <label>{L.nodeType}</label>
          <select className="mori-select" value={addType} onChange={(e) => setAddType(e.target.value)}>
            <option value="comfy">{L.comfyTitle}</option>
            <option value="api">{L.apiTitle}</option>
          </select>
          <button className="mori-btn mori-btn--primary" onClick={addNode}>{L.addNode}</button>
          <span className="mori-status">{status === "connected" ? L.connected : status === "error" ? L.connError : L.connecting}</span>
        </div>

        <div className="mori-canvas-flow" ref={flowRef} onPointerMove={onPointerMove}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={onNodeDragStop}
            onConnect={onConnect}
            fitView
            minZoom={0.15}
            maxZoom={2.5}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={22} size={1.6} color="rgba(255,255,255,0.10)" />
            <Controls position="bottom-right" />
            <MiniMap pannable zoomable position="bottom-left" />
          </ReactFlow>
          {peers.map((p) => p.cursor ? (
            <div key={p.clientId} className="mori-remote-cursor"
                 style={{ left: p.cursor.x, top: p.cursor.y, borderColor: p.user.color }}>
              <span className="mori-remote-name" style={{ background: p.user.color }}>{p.user.name}</span>
            </div>
          ) : null)}
        </div>
      </div>
    </CollabContext.Provider>
  );
}