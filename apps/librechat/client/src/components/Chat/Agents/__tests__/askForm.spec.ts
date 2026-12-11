import { askProblems, buildAskData, hasControls, initialAskState, parseAskForm } from '../askForm';
import { foldHelpers, foldTranscript } from '../transcriptModel';

const FORM = `<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset><legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file</label>
    <label><input type="radio" name="store" value="redis"> Redis</label>
  </fieldset>
  <p>Which features?</p>
  <label><input type="checkbox" name="features" value="auth"> Auth</label>
  <label><input type="checkbox" name="features" value="search" checked> Search</label>
  <label>Lifetime (days) <input type="number" name="ttl" value="30" min="1" max="90" required></label>
  <label>Notes <textarea name="note"></textarea></label>
  <label><input type="checkbox" name="confirm" value="yes"> I understand</label>
  <input type="hidden" name="step" value="2">
  <script>alert(1)</script>
</form>`;

describe('the agent form as the panel reads it', () => {
  const form = parseAskForm(FORM);

  it('reads words, options with a free-text Other, fields and what is preselected', () => {
    expect(form.blocks[0]).toMatchObject({
      kind: 'text',
      text: 'Sessions live in memory and are lost on restart.',
    });
    const store = form.blocks.find((b) => b.kind === 'choice' && b.name === 'store');
    expect(store).toMatchObject({ label: 'Session store', multi: false, other: true });
    expect(
      (store as { options: { label: string; checked: boolean }[] }).options.map((o) => [
        o.label,
        o.checked,
      ]),
    ).toEqual([
      ['SQLite: one file', true],
      ['Redis', false],
    ]);
    const features = form.blocks.find((b) => b.kind === 'choice' && b.name === 'features');
    expect(features).toMatchObject({ label: 'Which features?', multi: true });
    expect(form.blocks.find((b) => b.kind === 'choice' && b.name === 'confirm')).toMatchObject({
      other: false,
    });
    expect(
      form.blocks.some(
        (b) => b.kind === 'field' && b.name === 'ttl' && b.type === 'number' && b.required,
      ),
    ).toBe(true);
    expect(JSON.stringify(form)).not.toContain('alert');
    expect(hasControls(form)).toBe(true);
  });

  it('answers as a browser would submit it: one value, a list, a number, a lone checkbox only when ticked, hidden values kept', () => {
    const state = initialAskState(form);
    expect(buildAskData(form, state)).toEqual({
      step: '2',
      store: 'sqlite',
      features: ['search'],
      ttl: 30,
      note: '',
    });
    const next = {
      ...state,
      single: { ...state.single, store: 'redis', ttl: '45' },
      multi: { ...state.multi, features: ['auth', 'search'], confirm: ['yes'] },
      other: { ...state.other, features: { on: true, text: ' graphql ' } },
    };
    expect(buildAskData(form, next)).toEqual({
      step: '2',
      store: 'redis',
      features: ['auth', 'search', 'graphql'],
      ttl: 45,
      note: '',
      confirm: 'yes',
    });
    const other = { ...state, other: { ...state.other, store: { on: true, text: 'DuckDB' } } };
    expect(buildAskData(form, other).store).toBe('DuckDB');
  });

  it('refuses what omp would fail the whole question for: required, a number out of range', () => {
    const state = initialAskState(form);
    expect(askProblems(form, state)).toEqual({});
    expect(askProblems(form, { ...state, single: { ...state.single, ttl: '' } })).toEqual({
      ttl: 'required',
    });
    expect(askProblems(form, { ...state, single: { ...state.single, ttl: '500' } })).toEqual({
      ttl: 'max',
    });
    expect(askProblems(form, { ...state, single: { ...state.single, ttl: 'abc' } })).toEqual({
      ttl: 'number',
    });
  });

  it('draws a deck of cards as true, false or skipped', () => {
    const deck = parseAskForm(
      '<form><booldeck yes="Fix" no="Ignore"><card name="a"><p>N+1 in orders</p></card><card name="b"><p>Stale badge</p></card></booldeck></form>',
    );
    const state = initialAskState(deck);
    expect(buildAskData(deck, { ...state, deck: { a: true, b: false } })).toEqual({
      a: true,
      b: false,
    });
    expect(buildAskData(deck, { ...state, deck: { a: true } })).toEqual({ a: true });
  });

  it('a select answers its value, a multiple select a list', () => {
    const f = parseAskForm(
      '<form><label>Pick <select name="s"><option value="a">A</option><option value="b" selected>B</option></select></label><select name="m" multiple><option value="x" selected>X</option><option value="y">Y</option></select></form>',
    );
    expect(buildAskData(f, initialAskState(f))).toEqual({ s: 'b', m: ['x'] });
  });
});

describe('what the agent started and said to the person, from the events', () => {
  it('folds the helpers by id in omp order, with their cost and result', () => {
    const helpers = foldHelpers([
      {
        seq: 1,
        type: 'subagent',
        id: 'b',
        index: 1,
        agent: 'task',
        status: 'running',
        description: 'Rewrite the parser',
      },
      {
        seq: 2,
        type: 'subagent',
        id: 'a',
        index: 0,
        agent: 'explore',
        status: 'running',
        tool: 'grep: router',
        intent: null,
      },
      {
        seq: 3,
        type: 'subagent',
        id: 'a',
        status: 'completed',
        costUsd: 0.02,
        result: 'Found 12 routes.',
      },
    ]);
    expect(helpers.map((h) => [h.id, h.status, h.doing, h.costUsd, h.result])).toEqual([
      ['a', 'completed', null, 0.02, 'Found 12 routes.'],
      ['b', 'running', null, null, null],
    ]);
  });

  it('turns a plan, a question and a note into rows that change in place', () => {
    const { items } = foldTranscript(
      [
        { seq: 1, type: 'plan.proposed', id: 'p1', title: 'split', status: 'asked' },
        { seq: 2, type: 'plan.proposed', id: 'p1', status: 'refine', feedback: 'tests first' },
        { seq: 3, type: 'person', to: 'agent', text: 'use staging', via: 'steer' },
        { seq: 4, type: 'ask', id: 'u1', status: 'asked', text: 'Which store?' },
        { seq: 5, type: 'ask', id: 'u1', status: 'answered', answers: 'store: redis' },
      ],
      { live: true },
    );
    expect(items.map((i) => i.kind)).toEqual(['plan-proposal', 'person', 'ask']);
    expect(items[0]).toMatchObject({ title: 'split', status: 'refine', feedback: 'tests first' });
    expect(items[2]).toMatchObject({
      status: 'answered',
      text: 'Which store?',
      answers: 'store: redis',
    });
  });
});
