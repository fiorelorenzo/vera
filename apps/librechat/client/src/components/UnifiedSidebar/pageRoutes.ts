/**
 * The routes that are a page of their own, not a panel of the side bar: the agents, Insights, the artifacts, the files,
 * the memory browser, the scheduled chats, the approval ledger, Vera Code's queue and Settings (which holds Connections). A page has no panel to put beside it, so on one the
 * desktop side bar shows its icon rail only and leaves the last panel's list (the skills, the
 * prompts) out: before this the list stayed open next to a page that had nothing to do with it.
 * Leaving the page, from any rail icon or the open button, goes back to a new chat.
 */
const PAGE_ROUTES = [
  '/agents',
  '/insights',
  '/artifacts',
  '/files',
  '/memory',
  '/schedules',
  '/approvals',
  '/code',
  '/settings',
  '/guide',
] as const;

export function isPageRoute(pathname: string): boolean {
  return PAGE_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}
