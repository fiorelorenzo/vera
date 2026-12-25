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

function Harness({ asks }: { asks: TenantAsk[] }) {
  const rows = useQuestionRows(asks, answer);
  return <RowList rows={rows} label="Questions" />;
}

const draw = (asks: TenantAsk[]) =>
  render(
    <RecoilRoot>
      <MemoryRouter>
        <Harness asks={asks} />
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
  expect(rows).toEqual([
    'Which currency?Vera Code',
    'Do I merge #470 for "Save the model. Then load it..." (DEMO-7)?Vera Code',
    'Restart the server now?From laptop',
    'Which account should I use?Vera',
  ]);
});

it('keeps the whole question in the open row, names the pull request as a link and still answers', async () => {
  draw([merge]);
  open(/Do I merge #470/);

  const body = screen.getByTestId('row-body');
  expect(body.textContent).toContain(merge.question);
  expect(within(body).getByRole('link', { name: '#470 on GitHub' }).getAttribute('href')).toBe(PULL);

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
