import { Color3, Material, Mesh, RawTexture, StandardMaterial, Texture, Vector3, VertexBuffer, type Matrix, type Scene } from "@babylonjs/core";
import { createSolarTrajectories } from "../solarTrajectories.js";
import type { SkyIllumination, Vec3 } from "../skyState.js";
import type { SkyTimePreview } from "../time.js";
import { cleanupAll } from "./cleanup.js";
import { DOME_RADIUS_METERS, SkyDomeDepth } from "./skyDepth.js";

/** The same outlined stroke for both paths. Sampling the centre of a dash
 * along the whole active path turns it solid without changing materials. */
function strokeTexture(scene: Scene): RawTexture {
  const width = 32, height = 8;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ink = y >= 2 && y < 6 ? [255, 226, 132, 248] : [15, 23, 39, 185];
    for (let x = 0; x < 20; x++) pixels.set(ink, (y * width + x) * 4);
  }
  const texture = RawTexture.CreateRGBATexture(pixels, width, height, scene, false, false, Texture.BILINEAR_SAMPLINGMODE);
  texture.wrapU = Texture.WRAP_ADDRESSMODE;
  texture.wrapV = Texture.CLAMP_ADDRESSMODE;
  texture.hasAlpha = true;
  return texture;
}

/** One camera-centred, depth-tested draw. The terrain occludes the paths
 * exactly as it occludes the dome. Dash spacing is angular, not per sample. */
export function createSunPaths(scene: Scene) {
  const texture = strokeTexture(scene);
  const material = new StandardMaterial("sky-sun-paths-material", scene);
  material.disableLighting = true;
  material.diffuseTexture = texture;
  material.useAlphaFromDiffuseTexture = true;
  material.emissiveColor = Color3.White();
  material.specularColor = Color3.Black();
  material.backFaceCulling = false;
  material.disableDepthWrite = true;
  material.fogEnabled = false;
  material.transparencyMode = Material.MATERIAL_ALPHABLEND;
  new SkyDomeDepth(material);
  const mesh = new Mesh("sky-sun-paths", scene);
  mesh.material = material;
  mesh.infiniteDistance = true;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.doNotSyncBoundingInfo = true;
  mesh.isPickable = false;
  mesh.applyFog = false;
  mesh.setEnabled(false);

  const capacity = 384; // 192 time intervals + at most 122 date intervals.
  const positions = new Float32Array(capacity * 4 * 3);
  const uvs = new Float32Array(capacity * 4 * 2);
  const indices = new Uint16Array(capacity * 6);
  for (let i = 0; i < capacity; i++) {
    const v = i * 4;
    indices.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], i * 6);
  }
  mesh.setVerticesData(VertexBuffer.PositionKind, positions, true);
  mesh.setVerticesData(VertexBuffer.UVKind, uvs, true);
  mesh.setIndices(indices, capacity * 4);
  // A shortened index range makes this a non-global submesh. Babylon's
  // transparent sort still needs its camera-centred bounds.
  mesh.subMeshes[0].setBoundingInfo(mesh.getBoundingInfo());
  const direction = new Vector3(), tangent = new Vector3(), side = new Vector3(), vertex = new Vector3();
  let curves = createSolarTrajectories();
  let lastState: SkyIllumination | null = null;
  let lastRing: SkyTimePreview["active"] | null = null;
  let lastAngle = 0;
  let segments = 0;

  function ribbon(path: Vec3[], solid: boolean, angle: number, world: Matrix | null): void {
    let distance = 0;
    for (let i = 0; i < path.length; i++) {
      const point = path[i];
      const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
      direction.set(...point);
      tangent.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      Vector3.CrossToRef(direction, tangent, side).normalize().scaleInPlace(2 * angle);
      distance += Math.hypot(point[0] - a[0], point[1] - a[1], point[2] - a[2]);
      const u = solid ? 0.25 : distance / (16 * angle);
      for (let edge = 0; edge < 2; edge++) {
        const v = segments * 4 + (i === 0 ? 0 : 2) + edge;
        if (edge) direction.addToRef(side, vertex);
        else direction.subtractToRef(side, vertex);
        if (world) Vector3.TransformNormalToRef(vertex, world, vertex).normalize();
        vertex.scaleInPlace(DOME_RADIUS_METERS).toArray(positions, v * 3);
        uvs[2 * v] = u;
        uvs[2 * v + 1] = edge;
      }
      if (i === 0) continue;
      segments++;
      if (i < path.length - 1) {
        positions.copyWithin(segments * 12, segments * 12 - 6, segments * 12);
        uvs.copyWithin(segments * 8, segments * 8 - 4, segments * 8);
      }
    }
  }

  return {
    update(state: SkyIllumination, preview: SkyTimePreview, angle: number, world: Matrix | null, worldChanged: boolean) {
      if (lastState === state && lastRing === preview.active && lastAngle === angle && !worldChanged) return;
      lastState = state;
      lastRing = preview.active;
      lastAngle = angle;
      const paths = curves(state.utcMs, state.observer, preview.zoneAt);
      segments = 0;
      for (const path of paths.time) ribbon(path, preview.active === "time", angle, world);
      for (const path of paths.date) ribbon(path, preview.active === "date", angle, world);
      if (segments) {
        mesh.updateVerticesData(VertexBuffer.PositionKind, positions, false, false);
        mesh.updateVerticesData(VertexBuffer.UVKind, uvs, false, false);
        mesh.subMeshes[0].indexCount = segments * 6;
      }
      mesh.setEnabled(segments > 0);
    },
    hide() {
      if (!lastState) return;
      lastState = null;
      curves = createSolarTrajectories();
      mesh.setEnabled(false);
    },
    dispose() {
      cleanupAll("Sun paths cleanup failed.", [() => mesh.dispose(), () => material.dispose(), () => texture.dispose()]);
    },
  };
}
