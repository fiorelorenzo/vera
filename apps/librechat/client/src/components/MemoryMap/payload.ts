/** The layout download and its links (`src/services/memory-map/payload.mjs` says the bytes), decoded into the arrays the canvas draws from. */

export type Project = { name: string; x: number; y: number; r: number; count: number };
export type Theme = { id: string; name: string };
/** A theme inside a project: `[project, theme (-1 for none), x, y, r, count]`, in the map's units. */
export type Cell = [number, number, number, number, number, number];

export type Layout = {
  count: number;
  /** x and y of each point, interleaved, 0 to 65535. */
  xy: Uint16Array;
  /** Days since 1970. */
  day: Uint16Array;
  cell: Uint16Array;
  /** 0 world, 1 experience, 2 observation. */
  type: Uint8Array;
  projects: Project[];
  themes: Theme[];
  cells: Cell[];
  /** `[theme, theme, weight]`: two themes that share people or things. */
  links: [number, number, number][];
};

/** Each point's closest ones, closest first: `per` point indices per point, -1 where there are fewer. */
export type Nearest = { per: number; closest: Int32Array };

export function decodeLinks(buffer: ArrayBuffer): Nearest {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'VMLK') {
    throw new Error('not the links of a map');
  }
  const view = new DataView(buffer);
  const points = view.getUint32(4, true);
  const per = view.getUint32(8, true);
  const closest = new Int32Array(points * per);
  let at = 12;
  for (let slot = 0; slot < closest.length; slot += 1) {
    let value = 0;
    let shift = 0;
    let byte = 0;
    do {
      byte = bytes[at];
      at += 1;
      value |= (byte & 127) << shift;
      shift += 7;
    } while (byte >= 128);
    /** 0 is none; else the zigzag distance from the point's own index. */
    closest[slot] = value === 0 ? -1 : Math.floor(slot / per) + ((value >>> 1) ^ -(value & 1));
  }
  return { per, closest };
}

export function decodeLayout(buffer: ArrayBuffer): Layout {
  const view = new DataView(buffer);
  if (buffer.byteLength < 8 || String.fromCharCode(...new Uint8Array(buffer, 0, 4)) !== 'VMAP') {
    throw new Error('not a map layout');
  }
  const length = view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, length)));
  const count: number = header.points;
  let at = 8 + length;
  const column = () => {
    const out = new Uint16Array(count);
    for (let i = 0; i < count; i += 1) out[i] = view.getUint16(at + i * 2, true);
    at += count * 2;
    return out;
  };
  /** x and y come as differences from the point before, modulo 65536, which the typed array's wrap undoes. */
  const xy = new Uint16Array(count * 2);
  for (let axis = 0; axis < 2; axis += 1) {
    let before = 0;
    for (let i = 0; i < count; i += 1) {
      before = (before + view.getUint16(at + i * 2, true)) & 0xffff;
      xy[i * 2 + axis] = before;
    }
    at += count * 2;
  }
  const day = column();
  const cell = column();
  return {
    count,
    xy,
    day,
    cell,
    type: new Uint8Array(buffer, at, count),
    projects: header.projects,
    themes: header.themes,
    cells: header.cells,
    links: header.links,
  };
}
