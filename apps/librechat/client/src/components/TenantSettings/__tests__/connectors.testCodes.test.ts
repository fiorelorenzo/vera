import { TEST_CODES } from '../connectors/TestResult';
/* eslint-disable @typescript-eslint/no-require-imports */
const en = require('~/locales/en/translation.json') as Record<string, string>;
const italianStrings = require('~/locales/it/translation.json') as Record<string, string>;
/* eslint-enable @typescript-eslint/no-require-imports */

// The codes `src/services/settings/connector-test.mjs` answers with (its spec asserts them): each one has a label in both languages.
const SERVER_CODES = [
  'bad_url',
  'blocked',
  'bad_key',
  'bad_header',
  'no_key',
  'auth',
  'redirect',
  'not_mcp',
  'not_speaking',
  'handshake',
  'certificate',
  'unreachable',
];

describe('the connector test result is labelled by its code, in both languages', () => {
  it('has a label for every code the service names', () => {
    expect(Object.keys(TEST_CODES).sort()).toEqual([...SERVER_CODES].sort());
    for (const key of Object.values(TEST_CODES)) {
      const english = en[key];
      const italian = italianStrings[key];
      expect(english).toBeTruthy();
      expect(italian).toBeTruthy();
      expect(italian).not.toBe(english);
    }
  });

  it('carries the status of a non-MCP answer into both languages', () => {
    const key = TEST_CODES.not_mcp;
    expect(en[key]).toContain('{{status}}');
    expect(italianStrings[key]).toContain('{{status}}');
  });
});
