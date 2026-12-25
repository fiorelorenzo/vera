/**
 * The map's points and links on WebGL: a draw call for each layer of links and one for every point, all under the labels (a canvas above).
 * The open memory's links are the one layer drawn over the points, which would cover the short ones. No library: two programs, a buffer each.
 */
import type { Camera, Size } from './camera';
import { PROJECT_COLOURS } from './colours';
import type { Layout } from './payload';

/** `r, g, b` from 0 to 1. */
export type Rgb = [number, number, number];
export type Colours = { series: Rgb[]; grey: Rgb; link: Rgb; ink: Rgb; ground: Rgb };

/** The layers of links, in the order they are drawn; those of `OVER` after the points. */
export const UNDER = ['projects', 'themes', 'near', 'focus'] as const;
export const OVER = ['halo', 'open'] as const;
export type LayerName = (typeof UNDER)[number] | (typeof OVER)[number];
/** A layer as drawn: its colour, its opacity and its width in CSS pixels. */
export type Stroke = { colour: Rgb; alpha: number; width: number };

/** How a point is drawn: as it is, dimmed because a filter leaves it out, or not at all because it was removed. */
export const POINT = { shown: 0, dimmed: 1, gone: 2 } as const;

const SERIES = PROJECT_COLOURS;

const POINT_VERTEX = `
attribute vec2 a_pos;
attribute float a_colour;
attribute float a_state;
attribute float a_theme;
uniform vec3 u_camera;
uniform vec2 u_view;
uniform float u_size;
uniform float u_focus;
uniform vec3 u_series[${SERIES}];
uniform vec3 u_grey;
varying vec4 v_colour;
void main() {
  vec2 p = (a_pos - u_camera.xy) * u_camera.z;
  gl_Position = vec4(p.x * 2.0 / u_view.x, -p.y * 2.0 / u_view.y, 0.0, 1.0);
  gl_PointSize = a_state > 1.5 ? 0.0 : u_size;
  vec3 colour = u_grey;
  for (int i = 0; i < ${SERIES}; i++) {
    if (float(i) == a_colour) colour = u_series[i];
  }
  float alpha = a_state > 0.5 ? 0.12 : 0.85;
  if (u_focus >= 0.0 && a_theme != u_focus) alpha *= 0.3;
  v_colour = vec4(colour, alpha);
}`;

const POINT_FRAGMENT = `
precision mediump float;
varying vec4 v_colour;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  float a = v_colour.a * (1.0 - smoothstep(0.7, 1.0, d));
  if (a < 0.01) discard;
  gl_FragColor = vec4(v_colour.rgb * a, a);
}`;

/** A link as two triangles: each corner is one end of it, moved to the side of the line by half the width, in screen pixels. */
const LINE_VERTEX = `
attribute vec2 a_pos;
attribute vec2 a_other;
attribute float a_side;
attribute float a_strength;
uniform vec3 u_camera;
uniform vec2 u_view;
uniform float u_width;
varying float v_strength;
void main() {
  vec2 p = (a_pos - u_camera.xy) * u_camera.z;
  vec2 along = (a_other - a_pos) * u_camera.z;
  float span = max(length(along), 0.001);
  p += vec2(-along.y, along.x) / span * a_side * u_width * 0.5;
  gl_Position = vec4(p.x * 2.0 / u_view.x, -p.y * 2.0 / u_view.y, 0.0, 1.0);
  v_strength = a_strength;
}`;

const LINE_FRAGMENT = `
precision mediump float;
uniform vec4 u_colour;
varying float v_strength;
void main() {
  float a = u_colour.a * v_strength;
  gl_FragColor = vec4(u_colour.rgb * a, a);
}`;

/** Per corner: where it is, the other end, the side and the strength. */
const CORNER = 6;
/** The corners of a link's two triangles, as `[from the first end, side]`. */
const CORNERS = [
  [true, 1],
  [true, -1],
  [false, -1],
  [false, -1],
  [true, -1],
  [false, 1],
] as const;

/** Segments `x1, y1, x2, y2, strength` as the corners of their triangles. */
export function corners(segments: number[]): Float32Array {
  const count = segments.length / 5;
  const out = new Float32Array(count * CORNERS.length * CORNER);
  let at = 0;
  for (let from = 0; from < count * 5; from += 5) {
    for (const [first, side] of CORNERS) {
      const near = first ? from : from + 2;
      const far = first ? from + 2 : from;
      out[at] = segments[near];
      out[at + 1] = segments[near + 1];
      out[at + 2] = segments[far];
      out[at + 3] = segments[far + 1];
      /** Seen from the second end the line runs the other way, and so does its side. */
      out[at + 4] = side;
      out[at + 5] = segments[from + 4];
      at += CORNER;
    }
  }
  return out;
}

function program(gl: WebGLRenderingContext, vertex: string, fragment: string): WebGLProgram {
  const out = gl.createProgram() as WebGLProgram;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type) as WebGLShader;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(out, shader);
  }
  gl.linkProgram(out);
  if (!gl.getProgramParameter(out, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(out) ?? 'the map could not be drawn');
  }
  return out;
}

/** Null where the browser has no WebGL: the page then offers the list. */
export function createRenderer(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl', { antialias: true, premultipliedAlpha: true });
  if (gl == null || gl.isContextLost()) return null;
  let points: WebGLProgram;
  let lines: WebGLProgram;
  try {
    points = program(gl, POINT_VERTEX, POINT_FRAGMENT);
    lines = program(gl, LINE_VERTEX, LINE_FRAGMENT);
  } catch {
    return null;
  }
  const buffers = {
    pos: gl.createBuffer(),
    colour: gl.createBuffer(),
    theme: gl.createBuffer(),
    state: gl.createBuffer(),
  };
  const layers = new Map(
    [...UNDER, ...OVER].map((name) => [name, { buffer: gl.createBuffer(), vertices: 0 }]),
  );
  let count = 0;

  const fill = (buffer: WebGLBuffer | null, data: ArrayBufferView) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  };
  const attribute = (
    of: WebGLProgram,
    name: string,
    buffer: WebGLBuffer | null,
    size: number,
    type: number,
  ) => {
    const at = gl.getAttribLocation(of, name);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, size, type, false, 0, 0);
    return at;
  };
  const uniform = (of: WebGLProgram, name: string) => gl.getUniformLocation(of, name);

  const drawLinks = (
    names: readonly LayerName[],
    camera: Camera,
    size: Size,
    strokes: Partial<Record<LayerName, Stroke>>,
  ) => {
    gl.useProgram(lines);
    gl.uniform3f(uniform(lines, 'u_camera'), camera.x, camera.y, camera.k);
    gl.uniform2f(uniform(lines, 'u_view'), size.width, size.height);
    for (const name of names) {
      const layer = layers.get(name);
      const stroke = strokes[name];
      if (!layer || !stroke || layer.vertices === 0 || stroke.alpha <= 0) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, layer.buffer);
      const used = (
        [
          ['a_pos', 2, 0],
          ['a_other', 2, 2],
          ['a_side', 1, 4],
          ['a_strength', 1, 5],
        ] as const
      ).map(([attributeName, length, offset]) => {
        const at = gl.getAttribLocation(lines, attributeName);
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, length, gl.FLOAT, false, CORNER * 4, offset * 4);
        return at;
      });
      gl.uniform1f(uniform(lines, 'u_width'), stroke.width);
      gl.uniform4f(uniform(lines, 'u_colour'), ...stroke.colour, stroke.alpha);
      gl.drawArrays(gl.TRIANGLES, 0, layer.vertices);
      used.forEach((at) => gl.disableVertexAttribArray(at));
    }
  };

  return {
    /** The points of a layout: where each is, its project's colour and its theme. */
    load(layout: Layout) {
      count = layout.count;
      const colour = new Uint8Array(count);
      const theme = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        const [project, of] = layout.cells[layout.cell[i]];
        colour[i] = layout.projects[project].name === '' ? SERIES : project % SERIES;
        theme[i] = of;
      }
      fill(buffers.pos, layout.xy);
      fill(buffers.colour, colour);
      fill(buffers.theme, theme);
      fill(buffers.state, new Uint8Array(count));
    },
    /** Per point, one of `POINT`. */
    states(values: Uint8Array) {
      fill(buffers.state, values);
    },
    /** The links of one layer, as segments `x1, y1, x2, y2, strength` in map units. */
    links(name: LayerName, segments: number[]) {
      const layer = layers.get(name);
      if (!layer) return;
      layer.vertices = (segments.length / 5) * CORNERS.length;
      fill(layer.buffer, corners(segments));
    },
    draw(
      camera: Camera,
      size: Size,
      ratio: number,
      colours: Colours,
      {
        pointSize,
        focus,
        strokes,
      }: { pointSize: number; focus: number; strokes: Partial<Record<LayerName, Stroke>> },
    ) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (count === 0) return;
      drawLinks(UNDER, camera, size, strokes);
      gl.useProgram(points);
      const used = [
        attribute(points, 'a_pos', buffers.pos, 2, gl.UNSIGNED_SHORT),
        attribute(points, 'a_colour', buffers.colour, 1, gl.UNSIGNED_BYTE),
        attribute(points, 'a_theme', buffers.theme, 1, gl.FLOAT),
        attribute(points, 'a_state', buffers.state, 1, gl.UNSIGNED_BYTE),
      ];
      gl.uniform3f(uniform(points, 'u_camera'), camera.x, camera.y, camera.k);
      gl.uniform2f(uniform(points, 'u_view'), size.width, size.height);
      gl.uniform1f(uniform(points, 'u_size'), pointSize * ratio);
      gl.uniform1f(uniform(points, 'u_focus'), focus);
      gl.uniform3fv(uniform(points, 'u_series'), new Float32Array(colours.series.flat()));
      gl.uniform3f(uniform(points, 'u_grey'), ...colours.grey);
      gl.drawArrays(gl.POINTS, 0, count);
      used.forEach((at) => gl.disableVertexAttribArray(at));
      drawLinks(OVER, camera, size, strokes);
    },
    /** Frees what the page holds on the card. */
    dispose() {
      Object.values(buffers).forEach((buffer) => gl.deleteBuffer(buffer));
      layers.forEach(({ buffer }) => gl.deleteBuffer(buffer));
      gl.deleteProgram(points);
      gl.deleteProgram(lines);
    },
  };
}
export type Renderer = NonNullable<ReturnType<typeof createRenderer>>;
