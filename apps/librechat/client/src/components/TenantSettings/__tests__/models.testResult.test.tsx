import React from 'react';
import { render, screen } from '@testing-library/react';
import { MODEL_TEST_CODES, ModelTestOutcome, failureText, verdictOf } from '../models/TestResult';
/* eslint-disable @typescript-eslint/no-require-imports */
const en = require('~/locales/en/translation.json') as Record<string, string>;
const italianStrings = require('~/locales/it/translation.json') as Record<string, string>;
/* eslint-enable @typescript-eslint/no-require-imports */

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (
        strings[
          typeof values?.count === 'number' ? `${key}_${values.count === 1 ? 'one' : 'other'}` : key
        ] ??
        strings[key] ??
        key
      ).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(values?.[name] ?? '')),
  };
});
jest.mock('../useTenantSettings', () => ({ problemText: () => '', useTestModel: () => ({}) }));

// The codes `POST /models/test` answers with (docs/develop/servers/settings.md): each one has a label in both languages.
const SERVICE_CODES = [
  'no_key',
  'bad_key',
  'bad_url',
  'blocked',
  'certificate',
  'unreachable',
  'timeout',
  'auth',
  'not_found',
  'rate_limited',
  'refused',
  'server',
  'not_testable',
  'no_model',
  'wrong_region',
  'unknown_model',
  'access_denied',
  'expired',
  'bad_credential',
  'no_credential',
  'needs_profile',
];

describe('a model test result is labelled by its code, in both languages', () => {
  it('has a label for every code the service names', () => {
    expect(Object.keys(MODEL_TEST_CODES).sort()).toEqual([...SERVICE_CODES].sort());
    for (const key of Object.values(MODEL_TEST_CODES)) {
      expect(en[key]).toBeTruthy();
      expect(italianStrings[key]).toBeTruthy();
      expect(italianStrings[key]).not.toBe(en[key]);
    }
  });

  it('says each failure in words, never with the English reason of the service', () => {
    for (const code of SERVICE_CODES) {
      const { unmount } = render(
        <ModelTestOutcome verdict={{ ok: false, code, reason: 'SERVICE ENGLISH REASON' }} />,
      );
      const text = screen.getByRole('status').textContent ?? '';
      expect(text).not.toContain('SERVICE ENGLISH REASON');
      expect(text).not.toContain('com_tenant_settings');
      unmount();
    }
  });

  it('falls back to the service reason only for a code this page does not know', () => {
    const say = (key: string) => key;
    expect(failureText(say as never, 'brand_new', 'It broke')).toBe('It broke');
    expect(failureText(say as never, undefined, undefined)).toBe(
      'com_tenant_settings_models_test_code_unknown',
    );
    expect(failureText(say as never, 'auth', 'x')).toBe(
      'com_tenant_settings_models_test_code_auth',
    );
  });
});

describe('ModelTestOutcome', () => {
  it('says why a Bedrock model failed once, beside that model', () => {
    render(
      <ModelTestOutcome
        verdict={{
          ok: false,
          code: 'access_denied',
          bedrock: {
            region: 'eu-west-1',
            checks: [
              { model: 'eu.a', ok: true, latencyMs: 12 },
              { model: 'eu.b', ok: false, code: 'access_denied' },
            ],
          },
        }}
      />,
    );
    const text = screen.getByRole('status').textContent ?? '';
    expect(text).toContain('1 of 2');
    expect(text.split(en.com_tenant_settings_models_test_code_access_denied)).toHaveLength(2);
  });

  it('says how fast it worked and how many models it offered', () => {
    render(
      <ModelTestOutcome
        verdict={{ ok: true, latencyMs: 420.4, models: [{ id: 'a' }, { id: 'b' }] }}
      />,
    );
    expect(screen.getByRole('status').textContent).toContain('It works: it answered in 420 ms.');
    expect(screen.getByRole('status').textContent).toContain('It offers 2 models.');
  });

  it('says a provider with no list of models needs them typed, without calling it a failure', () => {
    render(<ModelTestOutcome verdict={{ ok: true, listed: false }} />);
    expect(screen.getByRole('status').textContent).toContain('It works.');
    expect(screen.getByRole('status').textContent).toContain('type them by hand');
  });

  it('draws a failure as a warning, and "nothing to test here" as a note', () => {
    const { rerender } = render(<ModelTestOutcome verdict={{ ok: false, code: 'auth' }} />);
    expect(screen.getByRole('status').className).toContain('status-warning');
    expect(screen.getByRole('status').textContent).toContain('The provider refused the key.');
    rerender(<ModelTestOutcome verdict={{ ok: false, code: 'not_testable' }} />);
    expect(screen.getByRole('status').className).toContain('status-info');
    expect(screen.getByRole('status').querySelector('svg')).not.toBeNull();
  });

  it('draws nothing before a test ran', () => {
    const { container } = render(<ModelTestOutcome verdict={null} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('verdictOf', () => {
  it('keeps what the page words and drops the rest', () => {
    expect(
      verdictOf({ ok: true, latencyMs: 5, models: [{ id: 'a' }], modelsListed: true, status: 200 }),
    ).toEqual({ ok: true, latencyMs: 5, models: [{ id: 'a' }], listed: true });
    expect(verdictOf({ ok: false, code: 'server', status: 502, reason: 'bad gateway' })).toEqual({
      ok: false,
      code: 'server',
      status: 502,
      reason: 'bad gateway',
    });
  });
});
