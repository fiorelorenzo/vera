/**
 * The map's points and lines on WebGL: one draw call for the lines, then one for every point, so that the lines are always under the points
 * (and the labels, a canvas above). No library: two programs and three buffers.
 */
import type { Camera, Size } from './camera';
import type { Layout } from './payload';

/** `r, g, b` from 0 to 1. */
export type Rgb = [number, number, number];
export type Colours = { series: Rgb[]; grey: Rgb; line: Rgb };

/** How a point is drawn: as it is, dimmed because a filter leaves it out, or not at all because it was removed. */
export const POINT = { shown: 0, dimmed: 1, gone: 2 } as const;

/** As many colours as projects are told apart by; more wrap. */
const SERIES = 24;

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

const LINE_VERTEX = `
attribute vec2 a_pos;
uniform vec3 u_camera;
uniform vec2 u_view;
void main() {
  vec2 p = (a_pos - u_camera.xy) * u_camera.z;
  gl_Position = vec4(p.x * 2.0 / u_view.x, -p.y * 2.0 / u_view.y, 0.0, 1.0);
}`;

const LINE_FRAGMENT = `
precision mediump float;
uniform vec4 u_colour;
void main() {
  gl_FragColor = vec4(u_colour.rgb * u_colour.a, u_colour.a);
}`;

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
    lines: gl.createBuffer(),
  };
  let count = 0;
  let lineCount = 0;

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
    /** Segments as `x1, y1, x2, y2` in map units. */
    segments(values: number[]) {
      lineCount = values.length / 2;
      fill(buffers.lines, new Float32Array(values));
    },
    draw(
      camera: Camera,
      size: Size,
      ratio: number,
      colours: Colours,
      { pointSize, focus }: { pointSize: number; focus: number },
    ) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (lineCount > 0) {
        gl.useProgram(lines);
        const at = attribute(lines, 'a_pos', buffers.lines, 2, gl.FLOAT);
        gl.uniform3f(uniform(lines, 'u_camera'), camera.x, camera.y, camera.k);
        gl.uniform2f(uniform(lines, 'u_view'), size.width, size.height);
        gl.uniform4f(uniform(lines, 'u_colour'), ...colours.line, 0.55);
        gl.drawArrays(gl.LINES, 0, lineCount);
        gl.disableVertexAttribArray(at);
      }
      if (count === 0) return;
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
    },
    /** Frees what the page holds on the card. */
    dispose() {
      Object.values(buffers).forEach((buffer) => gl.deleteBuffer(buffer));
      gl.deleteProgram(points);
      gl.deleteProgram(lines);
    },
  };
}
export type Renderer = NonNullable<ReturnType<typeof createRenderer>>;
