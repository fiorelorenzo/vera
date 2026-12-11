/**
 * The routes that are a page of their own, not a panel of the side bar: Insights, the artifacts,
 * the memory browser, the scheduled chats, the approval ledger and Settings (which holds Connections since LOR-1078). A page has no panel to put beside it, so on one the
 * desktop side bar shows its icon rail only and leaves the last panel's list (the skills, the
 * prompts) out: before this the list stayed open next to a page that had nothing to do with it
 * (LOR-654). Leaving the page, from any rail icon or the open button, goes back to a new chat.
 */
const PAGE_ROUTES = [
  '/insights',
  '/artifacts',
  '/memory',
  '/schedules',
  '/approvals',
  '/settings',
] as const;

export function isPageRoute(pathname: string): boolean {
  return PAGE_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}
