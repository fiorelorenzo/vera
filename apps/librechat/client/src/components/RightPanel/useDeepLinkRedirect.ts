/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * A deep link for a right panel (`?browser=`, `?ask=`, `?task=`, LOR-678) names a panel, and the panels live beside a
 * chat. On any other route of the head (a page, the settings, a search) there is no slot to open, so the link is carried
 * to a new chat with its parameters, once, and the slot there reads it.
 */
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { intentFromSearch } from './rightPanelModel';

const CHAT_ROUTE = /^\/c\/[^/]+\/?$/;

export default function useDeepLinkRedirect(enabled: boolean) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!enabled || CHAT_ROUTE.test(pathname) || intentFromSearch(search, 0) == null) {
      return;
    }
    navigate({ pathname: '/c/new', search }, { replace: true });
  }, [enabled, pathname, search, navigate]);
}
