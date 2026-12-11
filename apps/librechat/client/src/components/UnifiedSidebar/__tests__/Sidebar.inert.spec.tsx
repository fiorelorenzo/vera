import { render, screen } from '@testing-library/react';
import Sidebar from '../Sidebar';

jest.mock('../ExpandedPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/SidePanel/Nav', () => ({
  __esModule: true,
  default: () => <input aria-label="search" />,
}));

const noop = () => undefined;
const renderSidebar = (expanded: boolean) =>
  render(
    <Sidebar
      links={[]}
      expanded={expanded}
      width={300}
      minWidth={200}
      maxWidth={400}
      onCollapse={noop}
      onExpand={noop}
      onLeaveInsights={noop}
      switchToHistory={false}
      onResizeStart={noop}
      onResizeKeyboard={noop}
    />,
  );

describe('the closed side panel (LOR-729)', () => {
  it('is inert as well as aria-hidden, so its search box and buttons leave the tab order', () => {
    renderSidebar(false);
    const nav = screen.getByLabelText('search').closest('nav');
    expect(nav).toHaveAttribute('aria-hidden', 'true');
    expect(nav).toHaveAttribute('inert');
  });

  it('takes inert off once it is open', () => {
    renderSidebar(true);
    const nav = screen.getByLabelText('search').closest('nav');
    expect(nav).not.toHaveAttribute('inert');
    expect(nav).toHaveAttribute('aria-hidden', 'false');
  });
});
