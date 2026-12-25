/**
 * @jest-environment jsdom
 */
import { CHARACTER_IDS, CREATURES, FACE_EXPRESSIONS, FACE_STYLES, MEN, WOMEN } from '../../ids';
import { CHARACTERS } from '../characters';
import { characterOf } from '../variant';
import { Puppet } from '../puppet';

/** jest-canvas-mock draws every call but has no `roundRect`. */
function canvasOf(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  const context = Object.getPrototypeOf(canvas.getContext('2d'));
  context.roundRect ??= function roundRect() {};
  return canvas;
}

const kindOf = (id: string) => {
  if ((WOMEN as readonly string[]).includes(id)) {
    return 'woman';
  }
  return (MEN as readonly string[]).includes(id) ? 'man' : 'creature';
};

describe('the cast', () => {
  it('has a drawing for every id the head knows, of the kind it is listed under', () => {
    expect(Object.keys(CHARACTERS).sort()).toEqual([...CHARACTER_IDS].sort());
    expect([WOMEN.length, MEN.length, CREATURES.length]).toEqual([27, 12, 24]);
    for (const id of CHARACTER_IDS) {
      expect([id, CHARACTERS[id].kind]).toEqual([id, kindOf(id)]);
    }
  });

  it('draws every character in every style, moving and at rest', () => {
    const canvas = canvasOf();
    for (const id of CHARACTER_IDS) {
      for (const style of FACE_STYLES) {
        const puppet = new Puppet(characterOf({ character: id }), style, 'idle', 7);
        for (const size of [20, 160]) {
          puppet.step(1 / 30);
          expect(() => puppet.paint(canvas, size, 2, false)).not.toThrow();
        }
      }
    }
  }, 60_000);

  it('draws every gesture on each family of body, dyed, with each accessory', () => {
    const canvas = canvasOf();
    const mate = characterOf({ character: 'livia' });
    const cast = [
      'rossella',
      'teo',
      'fox',
      'cat',
      'owl',
      'cloud',
      'bubble',
      'robot',
      'panda',
      'planet',
    ];
    for (const id of cast) {
      const puppet = new Puppet(
        characterOf({
          character: id as (typeof CHARACTER_IDS)[number],
          color: 'plum',
          accessory: 'headphones',
          glasses: true,
        }),
        'ink',
        'idle',
        3,
      );
      for (const expression of FACE_EXPRESSIONS) {
        puppet.rest(expression);
        for (let i = 0; i < 20; i++) {
          puppet.step(0.05);
        }
        expect(() => puppet.paint(canvas, 120, 1, true, mate)).not.toThrow();
      }
    }
  }, 60_000);

  it('keeps every spring finite through a long run of changes', () => {
    const puppet = new Puppet(characterOf({ character: 'bob' }), 'flat', 'idle', 11);
    for (let i = 0; i < 2000; i++) {
      puppet.rest(FACE_EXPRESSIONS[Math.floor(i / 30) % FACE_EXPRESSIONS.length]);
      puppet.step(i % 7 === 0 ? 0.05 : 1 / 60);
    }
    /* Bracket access reads the private pose, which nothing outside the puppet needs. */
    for (const [name, value] of Object.entries(puppet['pose'])) {
      if (typeof value === 'number') {
        expect([name, Number.isFinite(value)]).toEqual([name, true]);
      }
    }
  });
});
