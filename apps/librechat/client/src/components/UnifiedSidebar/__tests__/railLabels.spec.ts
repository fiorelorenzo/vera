import { MessagesSquare } from 'lucide-react';
import type { NavLink } from '~/common';
import { railLabelKey } from '../railLabels';

const link = (id: string, title: NavLink['title']): NavLink => ({
  id,
  title,
  icon: MessagesSquare,
});

describe('railLabelKey', () => {
  it('gives the long entries a short caption of their own', () => {
    expect(railLabelKey(link('schedules', 'com_ui_schedules'))).toBe('com_nav_rail_schedules');
    expect(railLabelKey(link('approvals', 'com_ledger_navigation'))).toBe('com_nav_rail_approvals');
    expect(railLabelKey(link('conversations', 'com_ui_chat_history'))).toBe('com_ui_chats');
  });

  it("falls back to the entry's own title for an entry with no short name", () => {
    expect(railLabelKey(link('parameters', 'com_sidepanel_parameters'))).toBe(
      'com_sidepanel_parameters',
    );
  });
});
