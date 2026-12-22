import type { ConversationSpend } from './spendModel';
import { useLocalize } from '~/hooks';
import { formatUsd } from '~/utils';

/** A row of the cost table: the two columns are what an API key was charged and what a plan would have cost. */
function PartRow({
  label,
  spentUsd,
  planUsd,
  lang,
  testId,
}: {
  label: string;
  spentUsd: number;
  planUsd: number;
  lang: string;
  testId: string;
}) {
  return (
    <tr data-testid={testId}>
      <th
        scope="row"
        className="text-text-primary py-1 pr-2 text-left text-sm font-normal whitespace-nowrap"
      >
        {label}
      </th>
      <td className="text-text-primary py-1 pl-2 text-right text-sm tabular-nums">
        {formatUsd(spentUsd, lang)}
      </td>
      <td className="text-text-primary py-1 pl-2 text-right text-sm tabular-nums">
        {formatUsd(planUsd, lang)}
      </td>
    </tr>
  );
}

export default function CostTable({ spend, lang }: { spend: ConversationSpend; lang: string }) {
  const localize = useLocalize();
  return (
    <section aria-labelledby="spend-cost-title" className="flex flex-col gap-1.5">
      <h3 id="spend-cost-title" className="text-text-primary m-0 text-sm font-medium">
        {localize('com_ui_spend_cost_title')}
      </h3>
      <table className="w-full border-collapse" data-testid="spend-table">
        <thead>
          <tr className="border-border-light text-text-secondary border-b text-xs">
            <td className="pb-1" />
            <th scope="col" className="pb-1 pl-2 text-right font-normal whitespace-nowrap">
              {localize('com_ui_spend_col_spent')}
            </th>
            <th scope="col" className="pb-1 pl-2 text-right font-normal whitespace-nowrap">
              {localize('com_ui_spend_col_plan')}
            </th>
          </tr>
        </thead>
        <tbody>
          <PartRow
            testId="spend-total"
            label={localize('com_ui_spend_total')}
            spentUsd={spend.spentUsd}
            planUsd={spend.planUsd}
            lang={lang}
          />
        </tbody>
      </table>
    </section>
  );
}
