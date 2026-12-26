import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import type { Agents } from 'librechat-data-provider';
import { ArgumentsPreview } from '../ArgumentsPreview';
import ApprovalProvider from '../../Messages/Content/ApprovalContext';
import { buildApprovalPreview } from '@librechat/chat';

jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
}));

/** The real English strings, so the assertions read what the screen says. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) => {
      /** A counted string is the `_one` or `_other` entry, as the app's localize resolves it. */
      const form = values?.count === 1 ? 'one' : 'other';
      const text = (values?.count != null ? en[`${key}_${form}`] : undefined) ?? en[key] ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(values?.[/^\d+$/.test(name) ? Number(name) : name] ?? ''),
      );
    },
  };
});

jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: undefined }),
  useSubmitToolApprovalMutation: () => ({ mutate: jest.fn() }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/store/agents', () => ({
  useGetEphemeralAgent: () => () => undefined,
}));

function renderArguments(name: string, args: Agents.ToolApprovalRequest['arguments']) {
  const request: Agents.ToolApprovalRequest = { name, tool_call_id: 'call-1', arguments: args };
  return render(
    <RecoilRoot>
      <ApprovalProvider>
        <ArgumentsPreview
          request={request}
          preview={buildApprovalPreview(request)}
          actionId="action-1"
        />
      </ApprovalProvider>
    </RecoilRoot>,
  );
}

describe('a workspace file handed to a tool', () => {
  const DRIVE = 'create_drive_file_mcp_gws-personal';
  const args = {
    file_name: 'Fattura Wix.pdf',
    base64_content: { workspace_path: 'invoices/2026-11/Fattura Wix.pdf' },
  };
  const renderWith = (files: Agents.ToolApprovalRequest['files']) => {
    const request: Agents.ToolApprovalRequest = {
      name: DRIVE,
      tool_call_id: 'call-1',
      arguments: args,
      files,
    };
    return render(
      <RecoilRoot>
        <ApprovalProvider>
          <ArgumentsPreview
            request={request}
            preview={buildApprovalPreview(request)}
            actionId="action-1"
          />
        </ApprovalProvider>
      </RecoilRoot>,
    );
  };

  test('names the file and its size, and the arguments still carry the path only', () => {
    renderWith([
      {
        argument: 'base64_content',
        path: 'invoices/2026-11/Fattura Wix.pdf',
        name: 'Fattura Wix.pdf',
        type: 'application/pdf',
        sizeBytes: 300 * 1024 + 20,
        sha256: 'ab12cd34ef56a1b2c3d4e5f6',
      },
    ]);

    expect(screen.getByTestId('workspace-files')).toHaveTextContent(
      'Fattura Wix.pdf (300 KB, sha256 ab12cd34ef56), sent from your workspace',
    );
    expect(document.body.textContent).toContain(
      '"workspace_path": "invoices/2026-11/Fattura Wix.pdf"',
    );
  });

  test('says the file is not verified, with no size, when the voice that owns the call is not known', () => {
    renderWith([{ argument: 'base64_content', path: 'a.pdf', unverified: true }]);
    expect(screen.getByTestId('workspace-files')).toHaveTextContent(
      'File not verified, so its size is not shown: a.pdf',
    );
    expect(screen.getByTestId('workspace-files')).not.toHaveTextContent('sha256');
  });

  test('says so when the head cannot read the file, instead of a size', () => {
    renderWith([{ argument: 'base64_content', path: 'gone.pdf', error: 'not found' }]);
    expect(screen.getByTestId('workspace-files')).toHaveTextContent(
      'Cannot be read from your workspace: gone.pdf',
    );
  });

  test('draws no file row for a call that names none', () => {
    renderWith(undefined);
    expect(screen.queryByTestId('workspace-files')).not.toBeInTheDocument();
  });
});

describe('long string arguments', () => {
  const WIX = 'ExecuteWixAPI_mcp_wix';
  const code = Array.from(
    { length: 280 },
    (_, i) => `await wix.items.insert("c${i}", { n: ${i} });`,
  )
    .join('\n')
    .slice(0, 7000);
  const args = { siteId: 's1', code };

  test('draws a 7,000 character code argument whole, without entering edit mode', () => {
    renderArguments(WIX, args);

    expect(screen.getByTestId('long-argument-code').textContent).toBe(code);
    expect(screen.queryByTestId('preview-edited')).toBeNull();
    expect(screen.getByText('siteId', { exact: false })).toBeInTheDocument();
    expect(document.querySelector('pre')?.textContent).not.toContain('wix.items.insert');
  });

  test('keeps short arguments in the JSON block and draws no long block for them', () => {
    renderArguments(WIX, { siteId: 's1', code: 'return 1;' });
    expect(screen.queryByTestId('long-arguments')).toBeNull();
    expect(document.querySelector('pre')?.textContent).toContain('return 1;');
  });
});
