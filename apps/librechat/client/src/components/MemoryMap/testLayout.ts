/** An invented layout download, built as `src/services/memory-map/payload.mjs` writes it: two projects, a theme in each, four points. */
export type Point = { x: number; y: number; day: number; cell: number; type: number };

export const HEADER = {
  format: 1,
  projects: [
    { name: 'homebase', x: 20000, y: 20000, r: 8000, count: 3 },
    { name: 'acme', x: 50000, y: 40000, r: 6000, count: 1 },
  ],
  themes: [{ id: 'th-aaaaaaaaaa', name: 'Garden' }],
  cells: [
    [0, 0, 20000, 20000, 6000, 3],
    [1, -1, 50000, 40000, 4000, 1],
  ],
  links: [],
};

export const POINTS: Point[] = [
  { x: 19000, y: 20000, day: 20000, cell: 0, type: 0 },
  { x: 21000, y: 19000, day: 20100, cell: 0, type: 1 },
  { x: 18000, y: 22000, day: 20200, cell: 0, type: 2 },
  { x: 50000, y: 40000, day: 20300, cell: 1, type: 0 },
];

/** An invented links download, built as `payload.mjs` writes it: each point's closest ones, closest first, empty slots left out. */
export function linksDownload(closest: number[][]): ArrayBuffer {
  const per = Math.max(1, ...closest.map((of) => of.length));
  const head = Buffer.alloc(12);
  head.write('VMLK', 0, 'latin1');
  head.writeUInt32LE(closest.length, 4);
  head.writeUInt32LE(per, 8);
  const values: number[] = [];
  closest.forEach((of, point) => {
    for (let e = 0; e < per; e += 1) {
      const to = of[e];
      const distance = to === undefined ? 0 : to - point;
      let value = distance >= 0 ? distance * 2 : -distance * 2 - 1;
      while (value >= 128) {
        values.push((value & 127) | 128);
        value >>>= 7;
      }
      values.push(value);
    }
  });
  const body = Buffer.concat([head, Buffer.from(values)]);
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer;
}

export function download(points: Point[] = POINTS): ArrayBuffer {
  let header = JSON.stringify({ ...HEADER, points: points.length });
  if (Buffer.byteLength(header) % 2) header += ' ';
  const head = Buffer.from(header);
  const body = Buffer.alloc(8 + head.length + points.length * 9);
  body.write('VMAP', 0, 'latin1');
  body.writeUInt32LE(head.length, 4);
  head.copy(body, 8);
  let at = 8 + head.length;
  for (const axis of ['x', 'y'] as const) {
    let before = 0;
    for (const point of points) {
      at = body.writeUInt16LE((point[axis] - before) & 0xffff, at);
      before = point[axis];
    }
  }
  for (const point of points) at = body.writeUInt16LE(point.day, at);
  for (const point of points) at = body.writeUInt16LE(point.cell, at);
  for (const point of points) at = body.writeUInt8(point.type, at);
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer;
}
