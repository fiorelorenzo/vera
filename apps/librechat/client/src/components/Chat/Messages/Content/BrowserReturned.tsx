/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The system line of a turn the head started because the person handed a browser back (LOR-1154): "You handed the Main
 * browser back", drawn with the same header a subagent wake-up uses, never as a message in the person's name.
 */
import { Globe } from 'lucide-react';
import {
  SystemEventHeader,
  SystemEventIcon,
  systemEventHeaderClasses,
} from '@librechat/chat/components';
import type { BrowserReturned as Returned } from './Parts/browserReturned';
import { useLocalize } from '~/hooks';

export default function BrowserReturned({ returned }: { returned: Returned }) {
  const localize = useLocalize();
  return (
    <div className={systemEventHeaderClasses} data-testid="browser-returned">
      <SystemEventHeader
        icon={
          <SystemEventIcon>
            <Globe className="size-4" />
          </SystemEventIcon>
        }
        label={localize('com_ui_browser_returned', { 0: returned.browser })}
      />
    </div>
  );
}
