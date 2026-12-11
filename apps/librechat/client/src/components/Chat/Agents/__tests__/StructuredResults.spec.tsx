import React from 'react';
import { render, screen } from '@testing-library/react';
import {
  StructuredResultsProvider,
  structuredByCall,
  useStructuredResult,
} from '../StructuredResults';

const structured = (toolCallId: unknown, value: unknown, type: unknown = 'structured_content') => ({
  type,
  toolCallId,
  structured_content: value,
});

describe('structuredByCall', () => {
  it('maps each call id to its structured content', () => {
    const map = structuredByCall([
      structured('call_1', { identifier: 'LOR-1' }),
      structured('call_2', { identifier: 'LOR-2' }),
    ]);
    expect(map.get('call_1')).toEqual({ identifier: 'LOR-1' });
    expect(map.get('call_2')).toEqual({ identifier: 'LOR-2' });
    expect(map.size).toBe(2);
  });

  it('ignores attachments of another type, even with a call id and the same field', () => {
    const map = structuredByCall([
      structured('call_1', { identifier: 'LOR-1' }, 'file_search'),
      structured('call_2', { identifier: 'LOR-2' }, 'ui_resources'),
      structured('call_3', { identifier: 'LOR-3' }, null),
    ]);
    expect(map.size).toBe(0);
  });

  it('ignores an attachment with an empty, missing or non-string call id', () => {
    const map = structuredByCall([
      structured('', { identifier: 'LOR-1' }),
      structured(undefined, { identifier: 'LOR-2' }),
      structured(7, { identifier: 'LOR-3' }),
      { type: 'structured_content', structured_content: { identifier: 'LOR-4' } },
    ]);
    expect(map.size).toBe(0);
  });

  it('skips null and undefined entries and keeps the valid ones', () => {
    const map = structuredByCall([null, undefined, structured('call_1', 'x')]);
    expect([...map.keys()]).toEqual(['call_1']);
  });

  it('lets the last attachment of a call win', () => {
    const map = structuredByCall([structured('call_1', 'first'), structured('call_1', 'last')]);
    expect(map.get('call_1')).toBe('last');
  });

  it('keeps a structured value that is itself undefined or null as a present key', () => {
    const map = structuredByCall([structured('call_1', null)]);
    expect(map.has('call_1')).toBe(true);
    expect(map.get('call_1')).toBeNull();
  });

  it('is empty for no attachments, an empty list or something that is not a list', () => {
    expect(structuredByCall(undefined).size).toBe(0);
    expect(structuredByCall([]).size).toBe(0);
    expect(structuredByCall('nope' as unknown as undefined).size).toBe(0);
  });

  it('returns the same empty map each time, so a consumer does not re-render for nothing', () => {
    expect(structuredByCall(undefined)).toBe(structuredByCall([]));
    expect(structuredByCall([structured('', 1)])).toBe(structuredByCall(undefined));
  });
});

function Reader({ callId }: { callId?: string | null }) {
  const value = useStructuredResult(callId);
  return <output data-testid="value">{JSON.stringify(value ?? null)}</output>;
}

describe('StructuredResultsProvider and useStructuredResult', () => {
  it('serves a call its own structured content', () => {
    render(
      <StructuredResultsProvider attachments={[structured('call_1', { identifier: 'LOR-1' })]}>
        <Reader callId="call_1" />
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('{"identifier":"LOR-1"}');
  });

  it('serves nothing to another call, to no id, to an empty id, or without a provider', () => {
    const { rerender } = render(
      <StructuredResultsProvider attachments={[structured('call_1', { identifier: 'LOR-1' })]}>
        <Reader callId="call_2" />
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('null');
    rerender(
      <StructuredResultsProvider attachments={[structured('call_1', { identifier: 'LOR-1' })]}>
        <Reader callId={null} />
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('null');
    rerender(
      <StructuredResultsProvider attachments={[structured('call_1', { identifier: 'LOR-1' })]}>
        <Reader callId="" />
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('null');
    rerender(<Reader callId="call_1" />);
    expect(screen.getByTestId('value')).toHaveTextContent('null');
  });

  it('follows the attachments when the message gains the result after the call row', () => {
    const { rerender } = render(
      <StructuredResultsProvider attachments={[]}>
        <Reader callId="call_1" />
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('null');
    rerender(
      <StructuredResultsProvider attachments={[structured('call_1', { identifier: 'LOR-1' })]}>
        <Reader callId="call_1" />
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('{"identifier":"LOR-1"}');
  });

  it('lets an inner provider (another message) shadow the outer one', () => {
    render(
      <StructuredResultsProvider attachments={[structured('call_1', 'outer')]}>
        <StructuredResultsProvider attachments={[structured('call_1', 'inner')]}>
          <Reader callId="call_1" />
        </StructuredResultsProvider>
      </StructuredResultsProvider>,
    );
    expect(screen.getByTestId('value')).toHaveTextContent('"inner"');
  });
});
