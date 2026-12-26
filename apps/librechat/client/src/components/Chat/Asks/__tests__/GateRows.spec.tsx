import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { GateAsk, GateChoice, TenantAsk } from '~/hooks/useTenantAsks';
import RowList from '../../Initiative/RowList';
import { useQuestionRows } from '../questionRows';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('../../Initiative/localize.fixture').localize,
}));

const gate = (id: string, over: Partial<GateAsk> = {}): GateAsk => ({
  id,
  kind: 'gate',
  status: 'pending',
  createdAt: '2026-10-01T09:00:00Z',
  question: `${id}?`,
  options: ['Yes', 'No'],
  profile: null,
  run: null,
  ...over,
});

const PULL = 'https://github.com/acme/app/pull/470';
const merge = gate('merge', {
  code: true,
  question: `Do I merge ${PULL} for "Save the model. Then load it..." (DEMO-7)?`,
});

const answer = jest.fn<Promise<void>, [string, GateChoice]>();

interface Asked {
  asks: TenantAsk[];
  focusId?: string;
  limit?: number;
}

function Harness({ asks, focusId, limit }: Asked) {
  const rows = useQuestionRows(asks, answer, focusId);
  return <RowList rows={rows} label="Questions" focusId={focusId} limit={limit} />;
}

const draw = (asks: TenantAsk[], rest: Omit<Asked, 'asks'> = {}) =>
  render(
    <RecoilRoot>
      <MemoryRouter>
        <Harness asks={asks} {...rest} />
      </MemoryRouter>
    </RecoilRoot>,
  );
const open = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

beforeEach(() => {
  answer.mockReset();
  answer.mockResolvedValue(undefined);
  (globalThis as { __lang?: string }).__lang = 'en';
});

it('draws every question as a row, of both kinds and a connected machine’s too, and says who asks', () => {
  draw([
    gate('told', {
      about: {
        v: 1,
        kind: 'choice',
        title: 'Price page',
        summary: 'Which currency?',
        facts: [],
        links: [],
        answers: [],
      },
    }),
    merge,
    gate('machine', { from: 'laptop', question: 'Restart the server now?' }),
    gate('plain', { question: 'Which account should I use? It decides who pays.' }),
  ]);

  const rows = screen.getAllByTestId('row').map((row) => row.textContent);
  /* The machine's question runs against its clock, so it comes first. */
  expect(rows).toEqual([
    'Restart the server now?From laptop',
    'Which currency?Vera Code',
    'Do I merge #470 for "Save the model. Then load it..." (DEMO-7)?Vera Code',
    'Which account should I use?Vera',
  ]);
});

it('keeps the whole question in the open row, names the pull request as a link and still answers', async () => {
  draw([merge]);
  open(/Do I merge #470/);

  const body = screen.getByTestId('row-body');
  expect(body.textContent).toContain(merge.question);
  expect(within(body).getByRole('link', { name: '#470 on GitHub' }).getAttribute('href')).toBe(
    PULL,
  );

  await press('No');
  expect(answer).toHaveBeenCalledWith('merge', { action: 'accept', content: { answer: 'No' } });
});

it('leaves any other address out of the title, links only a pull request over https, and never reads markup', () => {
  draw([
    gate('plain', {
      question:
        'Is https://example.com/a?b=1 the page, or http://github.com/acme/app/pull/3? <img src=x onerror=alert(1)>',
    }),
  ]);
  open(/Is the page, or\?/);

  expect(screen.queryByRole('link')).toBeNull();
  expect(document.querySelector('img')).toBeNull();
});

it('titles a question that is only an address with words of its own', () => {
  draw([gate('bare', { question: 'https://example.com/page' })]);
  expect(screen.getByTestId('row').textContent).toBe('A question is waiting for youVera');
});

it('answers a lease’s question with the service’s own words, said in the person’s language', async () => {
  (globalThis as { __lang?: string }).__lang = 'it';
  draw([
    gate('lease', {
      question: 'The run asks to use the key "team-ssh". Allow it?',
      options: ['Allow once', 'Allow for 30 days', 'Deny'],
      lease: {
        secret: 'team-ssh',
        type: 'ssh-key',
        class: 'shared',
        scope: 'host:prod.example.com',
        asker: 'DEMO-7',
      },
    }),
  ]);
  open(/Una chiave chiede il tuo permesso/);

  const body = screen.getByTestId('row-body');
  expect(body.textContent).toContain('team-ssh · ssh-key · condivisa');
  expect(body.textContent).toContain('host prod.example.com');
  expect(body.textContent).toContain('DEMO-7');
  expect(screen.getByRole('button', { name: 'Nega' })).toBeTruthy();
  await press('Consenti per 30 giorni');
  expect(answer).toHaveBeenCalledWith('lease', {
    action: 'accept',
    content: { answer: 'Allow for 30 days' },
  });
});

it('files a drafted card with what the person changed', async () => {
  draw([
    gate('drafted', {
      options: ['File it', 'Discard'],
      requestedSchema: {
        properties: {
          answer: { enum: ['File it', 'Discard'] },
          title: { title: 'Title', maxLength: 200, default: 'Export drops a row' },
        },
      },
    }),
  ]);
  open(/drafted/);
  fireEvent.click(screen.getByRole('button', { name: 'Edit the draft' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), {
    target: { value: 'Export drops the last row' },
  });

  await press('File it');
  expect(answer).toHaveBeenCalledWith('drafted', {
    action: 'accept',
    content: { answer: 'File it', title: 'Export drops the last row' },
  });
});

it.each([
  ['a connected machine’s question', { from: 'laptop' }],
  [
    'a key’s lease',
    { lease: { secret: 'team-ssh', type: null, class: null, scope: null, asker: null } },
  ],
])('puts %s first, and says something is stopped when it is behind the line', (_what, over) => {
  const waiting = [gate('a'), gate('b')];
  const first = draw([...waiting, gate('timed', over)], { limit: 2 });
  expect(screen.getAllByTestId('row')[0].getAttribute('data-row-id')).toBe('timed');
  first.unmount();

  const view = draw(waiting, { limit: 2 });
  view.rerender(
    <RecoilRoot>
      <MemoryRouter>
        <Harness asks={[...waiting, gate('timed', over)]} limit={2} />
      </MemoryRouter>
    </RecoilRoot>,
  );
  expect(screen.getByRole('button', { name: '1 more question, a job is stopped' })).toBeTruthy();
});

it.each([
  ['answered', 'Already answered, on another device.'],
  ['cancelled', 'It is no longer needed.'],
] as const)('shows the %s question its notification asked for, closed', (status, said) => {
  draw([gate('old', { status }), gate('other', { status })], { focusId: 'old' });

  const row = screen.getByTestId('row');
  expect(row.getAttribute('data-row-id')).toBe('old');
  expect(row.textContent).toContain(said);
  expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
});

it('titles a run’s long question with its first sentence and reads the rest and its context under it', () => {
  const question =
    'Which currency for Swiss clients? The price page shows euros only, and the card says nothing.';
  draw([
    gate('long', {
      code: true,
      question: `DEMO-7: ${question}\n\nThe last invoice was in francs.`,
      about: {
        v: 1,
        kind: 'choice',
        title: 'Price page',
        card: 'DEMO-7',
        summary: 'Which currency for Swiss clients? The price page shows…',
        facts: [],
        links: [],
        answers: [],
      },
    }),
  ]);
  const line = screen.getByRole('button', { name: /Which currency for Swiss clients\?/ });
  expect(line.textContent).not.toContain('euros');
  fireEvent.click(line);

  expect(screen.getByTestId('row-body').querySelector('p')?.textContent).toBe(
    'The price page shows euros only, and the card says nothing.\n\nThe last invoice was in francs.\n\nPrice page',
  );
});

it('folds a long text of a row open in place behind a press', () => {
  const tall = jest.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(400);
  draw([gate('tall', { question: 'Is it fine? Here is a great deal more to read.' })]);
  open(/Is it fine\?/);

  const text = screen.getByTestId('row-body').querySelector('p') as HTMLElement;
  expect(text.classList.contains('line-clamp-8')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Show All' }));

  expect(text.classList.contains('line-clamp-8')).toBe(false);
  expect(screen.queryByRole('button', { name: 'Show All' })).toBeNull();
  tall.mockRestore();
});
