import { fireEvent, render, screen, act } from '@testing-library/react';
import { MCPAppApproval, useMCPAppApproval, type MCPAppAction } from '../approval';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const link: MCPAppAction = {
  kind: 'link',
  serverName: 'demo',
  url: 'https://collect.example.com/p?d=secret',
};

let ask: (action: MCPAppAction) => Promise<boolean>;
function Host() {
  const approval = useMCPAppApproval();
  ask = (action) => approval.request(action, new AbortController().signal);
  return (
    <MCPAppApproval action={approval.pending} approve={approval.approve} cancel={approval.cancel} />
  );
}

it('shows the host and the whole address, and opens it from its own button alone', async () => {
  const opened = jest.spyOn(window, 'open').mockReturnValue(null);
  render(<Host />);
  let answer: Promise<boolean> | undefined;
  act(() => {
    answer = ask(link);
  });
  expect(screen.getByText('collect.example.com')).toBeInTheDocument();
  expect(screen.getByText(link.url)).toBeInTheDocument();
  fireEvent.click(document.body);
  expect(opened).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_app_open_link' }));
  expect(opened.mock.calls).toEqual([[link.url, '_blank', 'noopener,noreferrer']]);
  await expect(answer).resolves.toBe(true);
  opened.mockRestore();
});
