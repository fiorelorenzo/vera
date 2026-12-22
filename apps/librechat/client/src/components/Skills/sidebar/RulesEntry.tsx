import { useTranslation } from 'react-i18next';
import { PinnedRules } from '../library/PinnedRules';
import { useProposals, useRules } from '../library/api';
import { useLocalize } from '~/hooks';
import { formatNumber } from '~/utils';

/** The panel's rules entry: what the always-on text holds, its size against the limit and the proposals that wait. */
export default function RulesEntry({
  active,
  ready,
  unreachable,
}: {
  active: boolean;
  /** The library answered, so its rules and proposals can be asked. */
  ready: boolean;
  unreachable: boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const lang = i18n?.language ?? 'en';
  const proposals = useProposals('open', ready);
  const { data } = useRules(ready);
  return (
    <PinnedRules
      active={active}
      unreachable={unreachable}
      proposals={proposals.data?.proposals.length ?? 0}
      description={localize('com_skills_rules_holds')}
      detail={
        data
          ? localize('com_skills_rules_budget', {
              used: formatNumber(data.tokens, lang),
              limit: formatNumber(data.limit, lang),
            })
          : ''
      }
    />
  );
}
