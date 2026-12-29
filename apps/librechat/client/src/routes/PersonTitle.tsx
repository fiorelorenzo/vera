import { useEffect } from 'react';
import { useGetStartupConfig } from '~/data-provider';
import { setDocumentTitle } from '~/utils';
import useIsPerson from '~/utils/person';

/**
 * TENANT-ONLY: the tab of somebody only in a team wears the product's name on every page of theirs, the first screens and a page
 * opened by its address included: what is there until a chat is opened is the installation's name, from the sign-in page.
 */
function Title() {
  const appTitle = useGetStartupConfig().data?.appTitle;
  useEffect(() => {
    if (appTitle) {
      setDocumentTitle(appTitle, true);
    }
  }, [appTitle]);
  return null;
}

export default function PersonTitle() {
  return useIsPerson() ? <Title /> : null;
}
