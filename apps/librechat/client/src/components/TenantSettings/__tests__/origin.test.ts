import { classifySkill, readersOf } from '../skills/origin';

/** What a person's own skills page can tell about a row from what the list answers. */
describe('classifySkill', () => {
  const deployment = (meta: Record<string, unknown>) => ({
    source: 'deployment',
    sourceMetadata: { deployment: true, ...meta },
  });

  it('tells the product trees, the team, the owner’s learned skills and a person’s own apart', () => {
    expect(classifySkill(deployment({ root: 'shared' }))).toEqual({
      origin: 'product',
      group: 'shared',
    });
    expect(classifySkill(deployment({ root: 'head' }))).toEqual({
      origin: 'product',
      group: 'head',
    });
    expect(classifySkill(deployment({ root: 'team' }))).toEqual({ origin: 'team', group: null });
    // The administrators' guide is owner-only too, and still the product's: never "learned".
    expect(classifySkill(deployment({ root: 'admin', ownerOnly: true }))).toEqual({
      origin: 'product',
      group: 'head',
    });
    expect(classifySkill(deployment({ root: 'skills', ownerOnly: true }))).toEqual({
      origin: 'learned',
      group: null,
    });
    expect(classifySkill({ source: 'inline' })).toEqual({ origin: 'personal', group: null });
    expect(classifySkill({})).toEqual({ origin: 'personal', group: null });
  });

  it('tells a skill of the person’s own library from the product’s: it is personal', () => {
    expect(classifySkill(deployment({ root: 'people', person: 'alice' }))).toEqual({
      origin: 'personal',
      group: null,
    });
  });

  it('reaches the coding agents only with the product’s shared and worker skills', () => {
    const readers = (meta: Record<string, unknown>) => readersOf(classifySkill(deployment(meta)));
    expect(readers({ root: 'shared' })).toEqual({ voices: true, agents: true });
    expect(readers({ root: 'head' })).toEqual({ voices: true, agents: false });
    expect(readers({ root: 'worker' })).toEqual({ voices: false, agents: true });
    expect(readers({ root: 'team' })).toEqual({ voices: true, agents: false });
    expect(readers({ root: 'skills', ownerOnly: true })).toEqual({ voices: true, agents: false });
    expect(readersOf(classifySkill({ source: 'inline' }))).toEqual({
      voices: true,
      agents: false,
    });
  });
});
