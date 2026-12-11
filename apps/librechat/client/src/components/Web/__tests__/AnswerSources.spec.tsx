import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ContentTypes } from 'librechat-data-provider';
import type { SearchResultData, TMessageContentParts } from 'librechat-data-provider';
import { Citation, CompositeCitation } from '../Citation';
import { AnswerSourcesProvider, SourcesList } from '../AnswerSources';
import { SearchContext } from '~/Providers';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values == null ? key : `${key} ${Object.values(values).join(' ')}`,
}));
jest.mock('~/components/Chat/Messages/Content/FilePreviewDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@librechat/client', () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
}));

const searchResults = {
  '0': {
    organic: [
      {
        link: 'https://www.garanteprivacy.it/a',
        title: 'Linee guida sul trattamento dei dati sanitari',
      },
      {
        link: 'https://salute.gov.it/b',
        title: 'Conservazione della documentazione sanitaria',
        snippet: 'I termini cambiano secondo il tipo di documento.',
      },
      { link: 'https://eur-lex.europa.eu/c', title: 'Regolamento (UE) 2016/679, articolo 13' },
    ],
  },
} as unknown as Record<string, SearchResultData>;

const citation = (index: number) => ({ turn: 0, refType: 'search', index });
const text = (value: string) =>
  [{ type: ContentTypes.TEXT, text: value }] as unknown as TMessageContentParts[];

function Answer({ body, citations }: { body: string; citations: number[] }) {
  return (
    <SearchContext.Provider value={{ searchResults }}>
      <AnswerSourcesProvider content={text(body)} searchResults={searchResults}>
        <p>
          {citations.map((index) => (
            <Citation
              key={index}
              citationId={`c${index}`}
              citationType="standalone"
              node={{ properties: { citation: citation(index), citationId: `c${index}` } }}
            />
          ))}
        </p>
        <SourcesList />
      </AnswerSourcesProvider>
    </SearchContext.Provider>
  );
}

const body = (...indexes: number[]) => indexes.map((i) => `Frase.\\ue202turn0search${i}`).join(' ');

describe('an answer with three web sources', () => {
  it('shows numbered markers in the text and the list under the answer with logo, title and domain', () => {
    render(<Answer body={body(2, 0, 1)} citations={[2, 0, 1]} />);

    expect(screen.getAllByTestId('source-marker').map((el) => el.textContent)).toEqual([
      '1',
      '2',
      '3',
    ]);
    const list = within(screen.getByTestId('answer-sources'));
    const rows = list.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Regolamento (UE) 2016/679, articolo 13');
    expect(rows[0]).toHaveTextContent('eur-lex.europa.eu');
    expect(rows[1]).toHaveTextContent('garanteprivacy.it');
    expect(rows[2]).toHaveTextContent('salute.gov.it');
    rows.forEach((row) => expect(row.querySelector('img')).not.toBeNull());
    expect(within(rows[1]).getByRole('link')).toHaveAttribute(
      'href',
      'https://www.garanteprivacy.it/a',
    );
  });

  it('opens the source card from a tap on the number, with the page one step away', async () => {
    render(<Answer body={body(1)} citations={[1]} />);

    expect(screen.queryByTestId('source-card')).toBeNull();
    fireEvent.click(screen.getByTestId('source-marker'));

    const card = await screen.findByTestId('source-card');
    expect(card).toHaveTextContent('Conservazione della documentazione sanitaria');
    expect(card).toHaveTextContent('salute.gov.it');
    expect(card).toHaveTextContent('I termini cambiano secondo il tipo di documento.');
    expect(within(card).getByRole('link', { name: 'com_ui_open_source' })).toHaveAttribute(
      'href',
      'https://salute.gov.it/b',
    );
  });

  it('draws a group of citations as one marker per source, once each', () => {
    render(
      <SearchContext.Provider value={{ searchResults }}>
        <AnswerSourcesProvider
          content={text('Frase.\\ue200\\ue202turn0search0\\ue202turn0search2\\ue201')}
          searchResults={searchResults}
        >
          <CompositeCitation
            node={{
              properties: {
                citations: [citation(0), citation(2), citation(0)],
                citationId: 'g',
              },
            }}
          />
          <SourcesList />
        </AnswerSourcesProvider>
      </SearchContext.Provider>,
    );

    expect(screen.getAllByTestId('source-marker').map((el) => el.textContent)).toEqual(['1', '2']);
    expect(within(screen.getByTestId('answer-sources')).getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('an answer without sources', () => {
  it('draws no marker and no list', () => {
    const { container } = render(
      <SearchContext.Provider value={{ searchResults: undefined }}>
        <AnswerSourcesProvider content={text('Nessuna fonte qui.')} searchResults={undefined}>
          {/* eslint-disable-next-line i18next/no-literal-string */}
          <p>Nessuna fonte qui.</p>
          <SourcesList />
        </AnswerSourcesProvider>
      </SearchContext.Provider>,
    );

    expect(screen.queryByTestId('source-marker')).toBeNull();
    expect(screen.queryByTestId('answer-sources')).toBeNull();
    expect(container).toHaveTextContent('Nessuna fonte qui.');
  });
});
