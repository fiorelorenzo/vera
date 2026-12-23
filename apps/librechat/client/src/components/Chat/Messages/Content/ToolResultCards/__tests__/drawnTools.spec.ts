import { RESULT_CARD_TOOLS } from 'librechat-data-provider';
import { RESULT_CARD_PARSERS } from '../index';

it('draws no result card whose result a reload would cut: each parser is in the list the server reads', () => {
  expect(Object.keys(RESULT_CARD_PARSERS).sort()).toEqual(Object.keys(RESULT_CARD_TOOLS).sort());
});
