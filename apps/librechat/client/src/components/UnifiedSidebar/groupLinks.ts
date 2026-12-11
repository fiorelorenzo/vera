import type { NavLink } from '~/common';

/**
 * The sidebar's entries in the two groups the person sees (LOR-680): the ones everybody has, then the administration group
 * below them. The hook decides who is given an admin entry; this only keeps the order and the split in one place for the icon
 * rail and the phone's menu.
 */
export function groupLinks(links: NavLink[]): { common: NavLink[]; admin: NavLink[] } {
  return {
    common: links.filter((link) => link.group !== 'admin'),
    admin: links.filter((link) => link.group === 'admin'),
  };
}
