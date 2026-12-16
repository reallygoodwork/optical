import { CompositionError as GpuError } from "../core/backend.js";
import type { Backend, LayerFrame, NodeVideoEncodeOptions, SurfaceBox } from "../core/backend.js";
import type { TNode } from "../core/compile.js";

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Part = LayerFrame["layers"][number];
type Texture = { handle: WebGLTexture; width: number; height: number; origin?: [number, number] };

const vertex = `#version 300 es
uniform vec2 size;
uniform vec4 rect;
uniform vec2 centre;
uniform vec2 shift;
uniform vec2 rotation;
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 p = rect.xy + uv * rect.zw - centre;
  vec2 q = mat2(rotation.x,rotation.y,-rotation.y,rotation.x)*p + centre + shift;
  gl_Position = vec4(q/size*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
}`;
const fragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D image;
uniform float opacity;
out vec4 colour;
void main() { colour = texture(image, uv) * opacity; }`;


/** A render owns one context. Decoded canvases stay on the graphics path all the way to VideoSample. */
export class Compositor {
  private readonly textures = new Map<string, Texture>();
  private bytes = 0;
  private readonly uniforms: Record<string, WebGLUniformLocation> = {};
  private readonly program: WebGLProgram;
  readonly canvas: OffscreenCanvas;

  static create(backend: Backend, o: NodeVideoEncodeOptions, force: boolean) {
    if (typeof OffscreenCanvas === "undefined") return null;
    const canvas = new OffscreenCanvas(o.width, o.height);
    const gl = canvas.getContext("webgl2", {
      antialias: false, depth: false, preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: !force,
    });
    if (!gl) return null;
    try {
      if (Math.max(o.renderWidth, o.renderHeight) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) throw new GpuError("Texture too large");
      return new Compositor(backend, o, gl, canvas);
    } catch {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return null;
    }
  }

  private constructor(private backend: Backend, private o: NodeVideoEncodeOptions, private gl: WebGL2RenderingContext, canvas: OffscreenCanvas) {
    this.canvas = canvas;
    const program = this.program = gl.createProgram()!;
    for (const [kind, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new GpuError(gl.getProgramInfoLog(program) ?? "Shader link failed");
    gl.useProgram(program);
    for (const name of ["size", "rect", "centre", "shift", "rotation", "opacity"]) this.uniforms[name] = gl.getUniformLocation(program, name)!;
    gl.uniform2f(this.uniforms.size!, o.width, o.height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  }

  private async texture(key: string, node: TNode, timeMs: number, canvas?: Canvas) {
    const { gl, o, textures } = this;
    let tex = textures.get(key);
    if (tex) {
      textures.delete(key);
      textures.set(key, tex);
      gl.bindTexture(gl.TEXTURE_2D, tex.handle);
      if (!canvas) return tex;
    }
    const { width, height } = canvas ?? { width: o.renderWidth, height: o.renderHeight };
    if (!tex || tex.width !== width || tex.height !== height) {
      if (tex) this.remove(key, tex);
      while (textures.size && this.bytes + width * height * 4 > 128 * 1024 * 1024) {
        const [old, value] = textures.entries().next().value!;
        this.remove(old, value);
      }
      tex = { handle: gl.createTexture()!, width, height };
      textures.set(key, tex);
      this.bytes += width * height * 4;
      gl.bindTexture(gl.TEXTURE_2D, tex.handle);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    }
    if (canvas) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    } else {
      const ps = o.composition!.ps;
      const pixels = await this.backend.render(node, { width: ps.width, height: ps.height, dpr: o.dpr, images: o.images, css: o.css, format: "raw", timeMs });
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
    return tex;
  }

  private draw(tex: Texture, part?: Part, box?: SurfaceBox) {
    const { gl, uniforms: u, o: { dpr } } = this;
    const [x, y, w, h] = box ? [box.left * dpr, box.top * dpr, box.width * dpr, box.height * dpr] as const : [0, 0, tex.width, tex.height] as const;
    const angle = (part?.rotate ?? 0) * Math.PI / 180, scale = part?.scale ?? 1;
    gl.uniform4f(u.rect!, x, y, w, h);
    gl.uniform2f(u.centre!, tex.origin?.[0] ?? x + w / 2, tex.origin?.[1] ?? y + h / 2);
    gl.uniform2f(u.shift!, (part?.x ?? 0) * dpr, (part?.y ?? 0) * dpr);
    gl.uniform2f(u.rotation!, scale * Math.cos(angle), scale * Math.sin(angle));
    gl.uniform1f(u.opacity!, Math.min(1, part?.opacity ?? 1));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  async paint(frame: LayerFrame, timeMs: number, surface: (id: string) => Promise<Canvas | null | undefined>) {
    const { gl, o } = this;
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.draw(await this.texture(frame.baseKey, frame.base, timeMs));
    for (const part of frame.layers) {
      const canvas = part.surface && await surface(part.surface.id);
      if (canvas === null || part.opacity <= 0 || part.scale <= 0) continue;
      const tex = await this.texture(canvas ? "media:" + part.surface!.id : part.key, part.node, timeMs, canvas);
      if (!canvas && !tex.origin && (part.scale !== 1 || part.rotate)) {
        const ps = o.composition!.ps;
        let m = await this.backend.measureLayout!(part.node, { width: ps.width, height: ps.height, images: o.images, css: o.css });
        for (const index of part.path) m = m.children[index]!;
        const [a,b,c,d,e,f] = m.transform;
        tex.origin = [(a*m.width/2 + c*m.height/2 + e)*o.dpr, (b*m.width/2 + d*m.height/2 + f)*o.dpr];
      }
      this.draw(tex, part, canvas ? part.surface : undefined);
    }
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new GpuError("WebGL composition failed");
  }

  private remove(key: string, texture: Texture) {
    this.textures.delete(key);
    this.bytes -= texture.width * texture.height * 4;
    this.gl.deleteTexture(texture.handle);
  }

  close() {
    for (const [key, tex] of this.textures) this.remove(key, tex);
    this.gl.deleteProgram(this.program);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
