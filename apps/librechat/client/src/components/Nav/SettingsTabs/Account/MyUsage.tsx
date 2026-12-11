/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * "My usage" (LOR-705, LOR-706) in the person's own Account settings, beside the ChatGPT plan block: how close their own plans and
 * allowance are to their limits, and their own rows of the ledger. Every person has it. The head returns nobody else's rows and
 * windows whatever is asked (`scope=all` from a member is answered with their own), so nothing here filters.
 */
import { useRecoilValue } from 'recoil';
import UsagePanel from '~/components/TenantSettings/usage/UsagePanel';
import UsageWindows from '~/components/TenantSettings/usage/UsageWindows';
import { useLocalize } from '~/hooks';
import store from '~/store';

export default function MyUsage() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  return (
    <div className="flex flex-col gap-5" data-testid="my-usage">
      <p className="text-text-secondary text-sm">{localize('com_ui_usage_my_text')}</p>
      <section aria-label={localize('com_ui_usage_windows_title')} className="flex flex-col gap-2">
        <h4 className="text-text-secondary text-xs font-semibold">
          {localize('com_ui_usage_windows_title')}
        </h4>
        <UsageWindows scope="own" lang={lang} />
      </section>
      <UsagePanel scope="own" lang={lang} defaultGroupBy="day" />
    </div>
  );
}
