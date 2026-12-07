import { Effect, ShaderStore } from "@babylonjs/core";
import {
  EXPOSURE_HISTOGRAM_BINS,
  HISTOGRAM_INTERIOR_BINS,
  HISTOGRAM_MAX_REL_EV,
  HISTOGRAM_MIN_REL_EV,
} from "../exposure/exposureModel.js";

const WGSL_F32 = (value: number): string => (Number.isInteger(value) ? `${value}.0` : String(value));

/**
 * WGSL compute histogram (Stage 2) and WGSL/GLSL tone-mapping PostProcess (Stage 5)
 * shaders for the photometric exposure pipeline (`docs/docs/proposals/photometric-exposure.html`).
 */

export const EXPOSURE_TONEMAP_SHADER_NAME = "exposureToneMap";
const EXPOSURE_TONEMAP_PIXEL_KEY = `${EXPOSURE_TONEMAP_SHADER_NAME}PixelShader`;

/**
 * Stage 2 WebGPU compute histogram shader.
 *
 * Dispatched as 4x4 workgroups of 16x16 threads = 4,096 stratified viewport taps,
 * constant O(1) GPU cost independent of display resolution.
 *
 * Bin 0 collects space-floor / underflow taps (L_abs < 0.001 cd/m²).
 * Bins 1..254 span log2(L_rel) in [-26, +16] EV (0.165 EV/bin).
 * Bin 255 collects overflow taps (L_rel >= 2^+16).
 * The constants come from `exposureModel.ts` so shader and evaluator can never disagree.
 */
export const EXPOSURE_HISTOGRAM_WGSL = /* wgsl */ `
struct HistogramParams {
  pattern: u32,
  decodeMode: u32,
  spaceFloorRel: f32,
  ldrSigma: f32,
  ldrInvN: f32,
  lampBoost: f32,
  invLampBoost: f32,
  _pad2: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> globalBins: array<atomic<u32>, ${EXPOSURE_HISTOGRAM_BINS}>;
@group(0) @binding(2) var<uniform> params: HistogramParams;

var<workgroup> localBins: array<atomic<u32>, ${EXPOSURE_HISTOGRAM_BINS}>;

fn spatialWeight(pattern: u32, r2: f32) -> u32 {
  if (pattern == 0u) {
    // fovea (Human Eye)
    return u32(round(1.0 + 15.0 * exp(-r2 / 0.18)));
  }
  if (pattern == 1u) {
    // matrix (Digital Camera)
    return u32(round(4.0 + 12.0 * exp(-r2 / 0.65)));
  }
  if (pattern == 2u) {
    // spot (central 20% diameter)
    return select(0u, 16u, r2 < 0.04);
  }
  // average
  return 8u;
}

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let localIdx = lid.y * 16u + lid.x;
  if (localIdx < ${EXPOSURE_HISTOGRAM_BINS}u) {
    atomicStore(&localBins[localIdx], 0u);
  }
  workgroupBarrier();

  let dims = textureDimensions(srcTex, 0);
  if (dims.x > 0u && dims.y > 0u && gid.x < 64u && gid.y < 64u) {
    let uv = (vec2f(f32(gid.x), f32(gid.y)) + vec2f(0.5)) * (1.0 / 64.0);
    let ndc = uv * 2.0 - vec2f(1.0);
    let r2 = dot(ndc, ndc);
    let weight = spatialWeight(params.pattern, r2);

    if (weight > 0u) {
      let coord = min(vec2u(uv * vec2f(dims)), dims - vec2u(1u));
      let tex = textureLoad(srcTex, vec2i(coord), 0);

      // Depth-occluded virtual object bypass (sentinel alpha = 0.0 < 0.25).
      // Opaque terrain with boosted optimized night lights encodes lamp share in alpha ∈ [0.6, 1.0].
      if (tex.a >= 0.25) {
        var rgbLin: vec3f;
        if (params.decodeMode == 1u) {
          // ldr-gpu (Path 1B-ldr): decode sRGB and invert Naka-Rushton.
          let y = pow(clamp(tex.rgb, vec3f(0.0), vec3f(1.0)), vec3f(2.2));
          rgbLin = params.ldrSigma * pow(y / max(vec3f(1.0) - y, vec3f(0.004)), vec3f(params.ldrInvN));
        } else {
          // hdr-gpu (Path 1A): unclipped pow(2.2) linear recovery from rgba16float.
          rgbLin = pow(max(tex.rgb, vec3f(0.0)), vec3f(2.2));
        }

        var lRel = dot(rgbLin, vec3f(0.2126, 0.7152, 0.0722));
        if (params.lampBoost > 1.001 && tex.a < 0.999) {
          let lampShare = clamp((1.0 - tex.a) * 2.5, 0.0, 1.0);
          lRel = lRel * ((1.0 - lampShare) + lampShare * params.invLampBoost);
        }

        var bin: u32 = 0u;
        if (lRel > 0.0 && lRel >= params.spaceFloorRel) {
          let relEv = log2(lRel);
          if (relEv <= ${WGSL_F32(HISTOGRAM_MIN_REL_EV)}) {
            bin = 1u;
          } else if (relEv >= ${WGSL_F32(HISTOGRAM_MAX_REL_EV)}) {
            bin = ${EXPOSURE_HISTOGRAM_BINS - 1}u;
          } else {
            let scaled = (relEv - (${WGSL_F32(HISTOGRAM_MIN_REL_EV)})) * ${WGSL_F32(HISTOGRAM_INTERIOR_BINS / (HISTOGRAM_MAX_REL_EV - HISTOGRAM_MIN_REL_EV))};
            bin = 1u + min(${HISTOGRAM_INTERIOR_BINS - 1}u, u32(max(0.0, floor(scaled))));
          }
        }
        atomicAdd(&localBins[bin], weight);
      }
    }
  }

  workgroupBarrier();

  if (localIdx < ${EXPOSURE_HISTOGRAM_BINS}u) {
    let count = atomicLoad(&localBins[localIdx]);
    if (count > 0u) {
      atomicAdd(&globalBins[localIdx], count);
    }
  }
}
`;

/**
 * Stage 5 WGSL PostProcess 0 shader (`ExposureToneMap`).
 *
 * Applies smooth 60 fps `exposureGain = 2^((evBase - evDisplay) + rendererExposureEV)`
 * and selectable tone mapping (`naka-rushton`, `agx`, `pbr-neutral`, `linear`), then sRGB encode.
 */
export const EXPOSURE_TONEMAP_FRAGMENT_WGSL = /* wgsl */ `
varying vUV: vec2f;
var textureSamplerSampler: sampler;
var textureSampler: texture_2d<f32>;

uniform exposureGain: f32;
// x: operator (0=naka-rushton, 1=agx, 2=pbr-neutral, 3=linear)
// y: nakaExponent (n)
// z: scotopicStrength (0..1)
// w: decodeMode (0=hdr-gpu, 1=ldr-gpu)
uniform toneParams: vec4f;
// x: displayWhiteCdPerM2
// y: ldrSigma
// z: ldrInvN
// w: precomputed sigmaPowN = pow(0.18, n) * (0.79 / 0.21) (<= 0 falls back to shader compute)
uniform photometryParams: vec4f;

const LUMA_WEIGHTS = vec3f(0.2126, 0.7152, 0.0722);
const SCOTOPIC_WEIGHTS = vec3f(0.06, 0.62, 0.32);

const AGX_INSET = mat3x3f(
  vec3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051),
  vec3f(0.0784335999999992, 0.878468636469772, 0.0784336),
  vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
);

const AGX_OUTSET = mat3x3f(
  vec3f( 1.19687900512017,  -0.0528968517574562, -0.0529716355144438),
  vec3f(-0.0980208811401368, 1.15190312990417,   -0.0980434501171241),
  vec3f(-0.0990297440797205, -0.0989611768448433, 1.15107367264116)
);

fn agxContrastApprox(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2
       - 40.14 * x4 * x
       + 31.96 * x4
       - 6.868 * x2 * x
       + 0.4298 * x2
       + 0.1191 * x
       - 0.00232;
}

fn toneMapAgxSrgb(lin: vec3f) -> vec3f {
  let minEv = -12.47393;
  let maxEv = 4.026069;
  var val = AGX_INSET * max(lin, vec3f(0.0));
  val = clamp(log2(max(val, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv));
  val = (val - vec3f(minEv)) / (maxEv - minEv);
  val = agxContrastApprox(val);
  val = AGX_OUTSET * val;
  return clamp(val, vec3f(0.0), vec3f(1.0));
}

fn toneMapPbrNeutral(colorIn: vec3f) -> vec3f {
  let startCompression = 0.8 - 0.04;
  let desaturation = 0.15;
  var color = max(colorIn, vec3f(0.0));
  let x = min(color.r, min(color.g, color.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  color -= vec3f(offset);
  let peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) {
    return color;
  }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3f(newPeak), g);
}

fn toneMapNakaRushton(linIn: vec3f, n: f32, scotopicStrength: f32, displayWhiteCd: f32, sigmaPowNIn: f32) -> vec3f {
  var lin = max(linIn, vec3f(0.0));
  let yInRaw = dot(lin, LUMA_WEIGHTS);
  var yIn = yInRaw;

  // Optional Purkinje scotopic rod shift below 0.1 cd/m².
#if !defined(TONEMAP_SPECIALIZED) || defined(TONEMAP_SCOTOPIC)
  if (scotopicStrength > 0.001) {
    let yCd = yInRaw * displayWhiteCd;
    if (yCd < 0.1) {
      let rodFactor = scotopicStrength * (1.0 - smoothstep(0.002, 0.1, yCd));
      if (rodFactor > 0.001) {
        let scotopicY = dot(lin, SCOTOPIC_WEIGHTS);
        let scotopicRgb = vec3f(scotopicY) * vec3f(0.84, 0.96, 1.15);
        lin = mix(lin, scotopicRgb, rodFactor);
        yIn = dot(lin, LUMA_WEIGHTS);
      }
    }
  }
#endif

  if (yIn <= 1e-7) {
    return vec3f(0.0);
  }
  // Anchor sigma so middle gray (0.18) maps consistently across exponents n.
  let sigmaPowN = select(pow(0.18, n) * (0.79 / 0.21), sigmaPowNIn, sigmaPowNIn > 0.0);
  let yPow = pow(yIn, n);
  let yOut = yPow / (yPow + sigmaPowN);
  let mapped = lin * (yOut / yIn);

  // Smooth cone highlight desaturation above Y = 0.8 (leaves map mid-tones untouched).
  let desat = smoothstep(0.8, 6.0, yIn) * 0.85;
  return clamp(mix(mapped, vec3f(yOut), desat), vec3f(0.0), vec3f(1.0));
}

@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
  let raw = textureSampleLevel(textureSampler, textureSamplerSampler, input.vUV, 0.0);
  // Depth-occluded virtual object bypass (sentinel alpha = 0.0 < 0.25).
  if (raw.a < 0.25) {
    fragmentOutputs.color = vec4f(raw.rgb, 1.0);
    return fragmentOutputs;
  }

#ifdef TONEMAP_SPECIALIZED
  #ifdef TONEMAP_DECODE_LDR
    let yDec = pow(clamp(raw.rgb, vec3f(0.0), vec3f(1.0)), vec3f(2.2));
    let lin = uniforms.photometryParams.y * pow(yDec / max(vec3f(1.0) - yDec, vec3f(0.004)), vec3f(uniforms.photometryParams.z)) * uniforms.exposureGain;
  #else
    let lin = pow(max(raw.rgb, vec3f(0.0)), vec3f(2.2)) * uniforms.exposureGain;
  #endif

  #ifdef TONEMAP_OP_AGX
    let displaySrgb = toneMapAgxSrgb(lin);
  #elif defined(TONEMAP_OP_NAKA)
    let mappedLin = toneMapNakaRushton(lin, uniforms.toneParams.y, uniforms.toneParams.z, uniforms.photometryParams.x, uniforms.photometryParams.w);
    let displaySrgb = pow(clamp(mappedLin, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  #elif defined(TONEMAP_OP_PBR_NEUTRAL)
    let mappedLin = toneMapPbrNeutral(lin);
    let displaySrgb = pow(clamp(mappedLin, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  #else
    let mappedLin = clamp(lin, vec3f(0.0), vec3f(1.0));
    let displaySrgb = pow(mappedLin, vec3f(1.0 / 2.2));
  #endif
#else
  var lin: vec3f;
  if (uniforms.toneParams.w > 0.5) {
    // ldr-gpu (Path 1B-ldr): decode sRGB and invert Naka-Rushton.
    let y = pow(clamp(raw.rgb, vec3f(0.0), vec3f(1.0)), vec3f(2.2));
    lin = uniforms.photometryParams.y * pow(y / max(vec3f(1.0) - y, vec3f(0.004)), vec3f(uniforms.photometryParams.z)) * uniforms.exposureGain;
  } else {
    // hdr-gpu (Path 1A): unclipped pow(2.2) recovery from rgba16float.
    lin = pow(max(raw.rgb, vec3f(0.0)), vec3f(2.2)) * uniforms.exposureGain;
  }

  let op = uniforms.toneParams.x;
  var displaySrgb: vec3f;
  if (op > 0.5 && op < 1.5) {
    // AgX outputs display-encoded sRGB directly.
    displaySrgb = toneMapAgxSrgb(lin);
  } else {
    var mappedLin: vec3f;
    if (op < 0.5) {
      mappedLin = toneMapNakaRushton(lin, uniforms.toneParams.y, uniforms.toneParams.z, uniforms.photometryParams.x, uniforms.photometryParams.w);
    } else if (op < 2.5) {
      mappedLin = toneMapPbrNeutral(lin);
    } else {
      mappedLin = clamp(lin, vec3f(0.0), vec3f(1.0));
    }
    displaySrgb = pow(clamp(mappedLin, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  }
#endif

  fragmentOutputs.color = vec4f(displaySrgb, 1.0);
}
`;

/** Minimal GLSL equivalent so NullEngine/non-WebGPU test environments compile cleanly. */
export const EXPOSURE_TONEMAP_FRAGMENT_GLSL = /* glsl */ `precision highp float;
varying vec2 vUV;
uniform sampler2D textureSampler;
uniform float exposureGain;
uniform vec4 toneParams;
uniform vec4 photometryParams;

void main(void) {
  vec4 raw = texture2D(textureSampler, vUV);
  if (raw.a < 0.25) {
    gl_FragColor = vec4(raw.rgb, 1.0);
    return;
  }
  vec3 lin = pow(max(raw.rgb, vec3(0.0)), vec3(2.2)) * exposureGain;
  vec3 mapped = clamp(lin, 0.0, 1.0);
  gl_FragColor = vec4(pow(mapped, vec3(1.0 / 2.2)), 1.0);
}
`;

/** Builds Babylon `#define` directives specializing `ExposureToneMap` to the active operator/decode/scotopic path. */
export function exposureToneMapDefines(
  pipeline: "hdr-gpu" | "ldr-gpu",
  toneOperator: "naka-rushton" | "agx" | "pbr-neutral" | "linear",
  scotopicStrength: number,
): string {
  let defines = "#define TONEMAP_SPECIALIZED";
  if (pipeline === "ldr-gpu") defines += "\n#define TONEMAP_DECODE_LDR";
  switch (toneOperator) {
    case "naka-rushton":
      defines += "\n#define TONEMAP_OP_NAKA";
      if (scotopicStrength > 0.001) defines += "\n#define TONEMAP_SCOTOPIC";
      break;
    case "agx":
      defines += "\n#define TONEMAP_OP_AGX";
      break;
    case "pbr-neutral":
      defines += "\n#define TONEMAP_OP_PBR_NEUTRAL";
      break;
    case "linear":
      defines += "\n#define TONEMAP_OP_LINEAR";
      break;
  }
  return defines;
}

export function registerExposureShaders(): void {
  Effect.ShadersStore[EXPOSURE_TONEMAP_PIXEL_KEY] = EXPOSURE_TONEMAP_FRAGMENT_GLSL;
  ShaderStore.ShadersStore[EXPOSURE_TONEMAP_PIXEL_KEY] = EXPOSURE_TONEMAP_FRAGMENT_GLSL;
  ShaderStore.ShadersStoreWGSL[EXPOSURE_TONEMAP_PIXEL_KEY] = EXPOSURE_TONEMAP_FRAGMENT_WGSL;
}

registerExposureShaders();
