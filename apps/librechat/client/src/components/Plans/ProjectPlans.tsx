/**
 * TENANT-ONLY. The plans of a project on its page: every member reads them, what each rests on and what was answered; the
 * person who started one also opens its chat, answers its questions there or in the rows here, tries again and drops it.
 * A project with no plan shows nothing.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@librechat/client';
import { ChevronDown } from 'lucide-react';
import type { Plan, PlanSource } from '~/hooks/usePlans';
import RowList from '~/components/Chat/Initiative/RowList';
import { planOf, useQuestionRows } from '~/components/Chat/Asks/questionRows';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import { isPlanDone, usePlans } from '~/hooks/usePlans';
import { useLocalize } from '~/hooks';
import PlanHeader from './PlanHeader';
import { cn } from '~/utils';

const sourceWords = (source: PlanSource) =>
  source.url ??
  source.page ??
  `${source.repository}@${source.commit?.slice(0, 7)} ${source.command ?? `${source.path}${source.line ? `:${source.line}` : ''}`}`;

const linkClasses =
  'text-text-primary rounded-sm text-sm font-medium underline underline-offset-4 focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none';

function PlanCard({
  plan,
  act,
}: {
  plan: Plan;
  act: (planId: string, action: 'retry' | 'drop') => Promise<void>;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const { asks, answerGate } = useTenantAsks();
  const rows = useQuestionRows(
    asks.filter((ask) => planOf(ask)?.id === plan.id),
    answerGate,
  );
  const answered = plan.questions.filter((question) => question.answer != null || question.skipped);
  return (
    <li className="border-border-light rounded-xl border px-3 py-2">
      <PlanHeader plan={plan} act={act}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={open}
          aria-label={localize('com_ui_plan_details', { 0: plan.title })}
          onClick={() => setOpen(!open)}
        >
          <ChevronDown
            aria-hidden="true"
            className={cn('size-4 motion-safe:transition-transform', open && 'rotate-180')}
          />
        </Button>
      </PlanHeader>
      {rows.length > 0 && (
        <div className="mt-2">
          <RowList
            /* The plan is named above them. */
            rows={rows.map((row) => ({ ...row, voice: undefined, note: undefined }))}
            label={localize('com_ui_waiting_title')}
          />
        </div>
      )}
      {open && (
        <div className="border-border-light mt-2 space-y-3 border-t pt-2 text-sm">
          {plan.goal !== '' && (
            <p className="text-text-primary [overflow-wrap:anywhere] whitespace-pre-wrap">
              {plan.goal}
            </p>
          )}
          {plan.findings.length > 0 && (
            <div>
              <h3 className="text-text-secondary text-xs font-medium">
                {localize('com_ui_plan_found')}
              </h3>
              <ul className="divide-border-light divide-y">
                {plan.findings.map((finding, index) => (
                  <li key={index} className="py-1.5 [overflow-wrap:anywhere]">
                    <span className="text-text-primary">{finding.claim}</span>
                    {!finding.verified && (
                      <span className="border-border-medium text-text-secondary ml-2 rounded-md border px-1.5 text-xs">
                        {localize('com_ui_plan_unverified')}
                      </span>
                    )}
                    {finding.sources.map((source) => (
                      <code key={sourceWords(source)} className="text-text-secondary block text-xs">
                        {sourceWords(source)}
                      </code>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {answered.length > 0 && (
            <dl className="space-y-1.5">
              {answered.map((question) => (
                <div key={question.id} className="[overflow-wrap:anywhere]">
                  <dt className="text-text-secondary">{question.text}</dt>
                  <dd className="text-text-primary">
                    {question.answer ?? localize('com_ui_plan_skipped')}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {plan.proposal != null && (
            <div>
              <h3 className="text-text-secondary text-xs font-medium">{plan.proposal.title}</h3>
              <ol className="list-decimal pl-5">
                {plan.proposal.cards.map((card, index) => (
                  <li key={index} className="text-text-primary [overflow-wrap:anywhere]">
                    {card.title}
                    {card.created != null && (
                      <span className="text-text-secondary"> {card.created}</span>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {plan.mine && (
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {plan.conversationId != null && (
                <Link to={`/c/${plan.conversationId}`} className={linkClasses}>
                  {localize('com_ui_plan_open_chat')}
                </Link>
              )}
              {!isPlanDone(plan) && plan.waitsFor?.kind !== 'filing' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void act(plan.id, 'drop').catch(() => undefined)}
                >
                  {localize('com_ui_plan_drop')}
                </Button>
              )}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export default function ProjectPlans({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const { plans, act } = usePlans({ project: projectId });
  const shown = plans.filter((plan) => plan.stage !== 'dropped');
  if (shown.length === 0) {
    return null;
  }
  return (
    <section className="min-w-0" data-testid="project-plans">
      <h2 className="text-text-primary mb-2 text-sm font-semibold">{localize('com_ui_plans')}</h2>
      <ul className="space-y-2">
        {shown.map((plan) => (
          <PlanCard key={plan.id} plan={plan} act={act} />
        ))}
      </ul>
    </section>
  );
}
