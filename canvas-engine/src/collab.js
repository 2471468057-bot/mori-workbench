import { createContext, useContext } from "react";

// Shared by node components: lets a node write its data back into the Yjs doc
// without owning the provider itself.
export const CollabContext = createContext({ updateNodeData: () => {} });

export function useCollab() {
  return useContext(CollabContext);
}

export const DEFAULT_WS = "ws://127.0.0.1:1234";
export const DEFAULT_ROOM = "mori-lobby";

// Deterministic seeds: concurrent seeding from several clients converges because
// Y.Map keys are identical.
export function seedNodes() {
  return [
    {
      id: "seed-comfy",
      type: "comfy",
      position: { x: 60, y: 120 },
      data: {
        title: "ComfyUI \u751f\u6210",
        prompt: "a cat astronaut, cinematic light, 4k",
        serverUrl: "http://127.0.0.1:8188",
        workflow: "",
        status: "",
        image: "",
      },
    },
    {
      id: "seed-api",
      type: "api",
      position: { x: 440, y: 120 },
      data: {
        title: "API \u751f\u6210",
        prompt: "a cat astronaut, cinematic light, 4k",
        baseUrl: "",
        apiKey: "",
        model: "",
        size: "1024x1024",
        status: "",
        image: "",
      },
    },
  ];
}