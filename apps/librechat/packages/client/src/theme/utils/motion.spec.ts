import fs from 'node:fs';
import path from 'node:path';
import { motion } from './motion';

const style = fs.readFileSync(
  path.resolve(__dirname, '../../../../../client/src/style.css'),
  'utf8',
);
const variable = (name: string) => new RegExp(`--${name}:\\s*([^;]+);`).exec(style)?.[1].trim();

describe('motion tokens', () => {
  it('are the same in the JS module and in style.css', () => {
    expect(variable('motion-fast')).toBe(`${motion.fastMs}ms`);
    expect(variable('motion-enter')).toBe(`${motion.enterMs}ms`);
    expect(variable('motion-panel')).toBe(`${motion.panelMs}ms`);
    expect(variable('motion-panel-ease')).toBe(motion.panelEasing);
    expect(variable('motion-exit-ease')).toBe(motion.exitEasing);
  });

  it('keep the decided scale: 120 interactive, 200 fold or enter, 300 panel frame', () => {
    expect([motion.fastMs, motion.enterMs, motion.panelMs]).toEqual([120, 200, 300]);
    expect(motion.panelEasing).toBe('cubic-bezier(0.32, 0.72, 0, 1)');
  });
});
