import { MaterialPluginBase, ShaderLanguage, type StandardMaterial } from "@babylonjs/core";

/** Large enough to preserve the dome's angular geometry when the scene uses large world coordinates. */
export const DOME_RADIUS_METERS = 1e10;

/** Keep the dome behind terrain using the same projection and depth range as that terrain. */
export class SkyDomeDepth extends MaterialPluginBase {
  constructor(material: StandardMaterial) {
    super(material, "SkyDomeDepth", 100, undefined, true, true);
  }

  override isCompatible(language: ShaderLanguage): boolean {
    return language === ShaderLanguage.GLSL || language === ShaderLanguage.WGSL;
  }

  override getCustomCode(shaderType: string, language = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "vertex") return null;
    const position = language === ShaderLanguage.WGSL ? "vertexOutputs.position" : "gl_Position";
    return { CUSTOM_VERTEX_MAIN_END: `
      #ifdef USE_REVERSE_DEPTHBUFFER
        #ifdef IS_NDC_HALF_ZRANGE
          ${position}.z = 0.0;
        #else
          ${position}.z = -${position}.w;
        #endif
      #else
        ${position}.z = ${position}.w;
      #endif
    ` };
  }
}
