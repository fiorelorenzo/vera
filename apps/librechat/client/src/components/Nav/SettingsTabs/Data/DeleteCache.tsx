import React, { useState, useCallback, useEffect } from 'react';
import { clearTTSCache, hasLegacyTTSCache, hasCachedTTSAudio } from '~/utils';
import { useLocalize } from '~/hooks';
import DangerDialog from './DangerDialog';
import type { Settle } from './DangerDialog';

export const DeleteCache = ({ disabled = false }: { disabled?: boolean }) => {
  const localize = useLocalize();
  const [isCacheEmpty, setIsCacheEmpty] = useState(true);

  const checkCache = useCallback(async () => {
    try {
      setIsCacheEmpty(!hasCachedTTSAudio() && !(await hasLegacyTTSCache()));
    } catch {
      // A browser that will not open the cache has nothing stored in it.
      setIsCacheEmpty(true);
    }
  }, []);

  useEffect(() => {
    checkCache();
  }, [checkCache]);

  const clearCache = useCallback(
    async ({ done, fail }: Settle) => {
      try {
        await clearTTSCache();
        done();
      } catch {
        fail();
      }
      /** A legacy delete that failed leaves the action available for another try. */
      await checkCache();
    },
    [checkCache],
  );

  return (
    <DangerDialog
      id="delete-cache"
      title={localize('com_nav_delete_cache_storage')}
      help={localize('com_settings_clear_cache_help')}
      trigger={localize('com_settings_clear_cache_action')}
      dialogTitle={localize('com_nav_confirm_clear')}
      message={localize('com_nav_clear_cache_confirm_message')}
      confirm={localize('com_settings_clear_cache_action')}
      failed={localize('com_settings_clear_cache_failed')}
      disabled={disabled || isCacheEmpty}
      run={clearCache}
    />
  );
};
