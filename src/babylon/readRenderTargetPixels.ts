import type { RenderTargetTexture } from "@babylonjs/core";

type ReadableEngine = {
  isWebGPU?: boolean;
  webGLVersion?: number;
  _gl?: WebGL2RenderingContext;
  _readPixelsAsync?(x: number, y: number, w: number, h: number, format: number, type: number, out: ArrayBufferView): Promise<ArrayBufferView> | null;
  bindFramebuffer(target: unknown): void;
  unBindFramebuffer(target: unknown): void;
};

/** WebGL 2 reads through a pixel buffer and a fence, so the CPU never waits for the GPU; WebGPU's own read is asynchronous; WebGL 1 has only the read that waits. */
export function readRenderTargetPixels(target: RenderTargetTexture, buffer: Uint8Array): Promise<ArrayBufferView | null> | null {
  const engine = target.getScene()?.getEngine() as unknown as ReadableEngine | undefined;
  const renderTarget = target.renderTarget;
  if (engine && !engine.isWebGPU && (engine.webGLVersion ?? 1) >= 2 && engine._readPixelsAsync && engine._gl && renderTarget) {
    engine.bindFramebuffer(renderTarget);
    const gl = engine._gl;
    try {
      const { width, height } = target.getSize();
      return engine._readPixelsAsync(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
    } finally {
      engine.unBindFramebuffer(renderTarget);
    }
  }
  // Babylon's own buffer here: on WebGPU it reads rows padded to 256 bytes, and copies only what fits of them into a caller's.
  return target.readPixels() as Promise<ArrayBufferView | null> | null;
}
