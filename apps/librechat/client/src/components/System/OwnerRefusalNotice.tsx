import { useEffect } from 'react';
import { useToastContext } from '@librechat/client';
import { useLocalize } from '~/hooks';

/**
 * TENANT-ONLY. Says that Vera refused a query that named no owner (`VERA_OWNER_REFUSE`, docs/develop/identity.md): a screen
 * whose list could not be read would otherwise look empty, as if the person's data were gone.
 */
export default function OwnerRefusalNotice() {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  useEffect(() => {
    const say = () => showToast({ message: localize('com_ui_owner_refused'), status: 'error' });
    window.addEventListener('ownerRefused', say);
    return () => window.removeEventListener('ownerRefused', say);
  }, [localize, showToast]);

  return null;
}
