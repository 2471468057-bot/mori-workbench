/**
 * @mkkellogg/gaussian-splats-3d 没有自带 TypeScript 类型声明，
 * 这里只声明我们用到的部分。
 */
declare module "@mkkellogg/gaussian-splats-3d" {
  export const SceneFormat: {
    Splat: number;
    KSplat: number;
    Ply: number;
    Spz: number;
  };

  export const SceneRevealMode: {
    Default: number;
    Gradual: number;
    Instant: number;
  };

  export interface ViewerOptions {
    rootElement?: HTMLElement;
    cameraUp?: number[];
    initialCameraPosition?: number[];
    initialCameraLookAt?: number[];
    selfDrivenMode?: boolean;
    useBuiltInControls?: boolean;
    ignoreDevicePixelRatio?: boolean;
    sharedMemoryForWorkers?: boolean;
    gpuAcceleratedSort?: boolean;
    sceneRevealMode?: number;
  }

  export interface SplatSceneOptions {
    showLoadingUI?: boolean;
    progressiveLoad?: boolean;
    format?: number;
    /** 场景四元数 [x, y, z, w] */
    rotation?: number[];
    /** 场景位置 [x, y, z] */
    position?: number[];
    /** 场景缩放 [x, y, z] */
    scale?: number[];
    onProgress?: (percent: number, label: string, status: number) => void;
  }

  export class Viewer {
    constructor(options?: ViewerOptions);
    addSplatScene(path: string, options?: SplatSceneOptions): Promise<void>;
    start(): void;
    stop(): void;
    dispose(): Promise<void>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    controls: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    camera: any;
  }
}
