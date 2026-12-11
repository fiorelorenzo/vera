import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button, EmptyState, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Cell, Grid, GridRow } from '~/components/TenantSettings/models/Grid';
import { PersonCell } from '~/components/TenantSettings/PersonMark';
import { Block, Callout, StepDialog } from '~/components/TenantSettings/ui';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import type { PeopleProfiles } from '~/components/TenantSettings/usePeople';
import { EXPIRING_DAYS, daysLeft, useApprovals, useWithdrawApproval } from './api';
import type { Approval } from './api';
import { scopeOf } from './model';

const SCOPE_WORD = {
  host: 'com_access_scope_host',
  repo: 'com_access_scope_repo',
} as const satisfies Record<'host' | 'repo', TranslationKeys>;

/** What an approval is for, in words: "host prod.example.com", "repository acme/site". */
function useScopeText() {
  const localize = useLocalize();
  return (scope: string | null) => {
    const parts = scopeOf(scope);
    return parts ? localize(SCOPE_WORD[parts.kind], { 0: parts.name }) : '';
  };
}

/** Taking one back asks once, and says what it does: the leases lent under it end, and the next lease asks. */
function WithdrawDialog({ approval, onClose }: { approval: Approval; onClose: () => void }) {
  const localize = useLocalize();
  const scopeText = useScopeText();
  const withdraw = useWithdrawApproval();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_access_withdraw_title', { 0: approval.secret })}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11"
            loading={withdraw.isLoading}
            onClick={() => withdraw.mutate(approval.id, { onSuccess: onClose })}
          >
            {localize('com_access_withdraw')}
          </Button>
        </>
      }
    >
      <p className="text-sm">
        {localize('com_access_withdraw_what', {
          0: approval.secret,
          1: scopeText(approval.scope),
        })}
      </p>
      {withdraw.error ? (
        <Callout tone="error">
          {problemText(withdraw.error) || localize('com_access_withdraw_failed')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}

/**
 * The standing approvals (LOR-1151): a person's yes to one key on one host or repository, which lets unattended work (a scheduled chat, a wave) lease it with no
 * question for 30 days. Each can be withdrawn here; the next lease then asks again. A person sees their own; whoever reads settings also sees those on keys they may see.
 */
export function ApprovalsBlock({
  profiles,
  showPerson,
}: {
  profiles: PeopleProfiles;
  showPerson: boolean;
}) {
  const localize = useLocalize();
  const scopeText = useScopeText();
  const approvals = useApprovals();
  const [withdrawing, setWithdrawing] = useState<Approval | null>(null);
  if (approvals.isLoading) return null;
  const standing = (approvals.data?.approvals ?? []).filter(
    (approval) => approval.kind === 'standing',
  );
  if (approvals.isError) {
    return (
      <Block title={localize('com_access_approvals_title')}>
        <Callout tone="error">{localize('com_access_approvals_unavailable')}</Callout>
      </Block>
    );
  }
  return (
    <Block
      title={localize('com_access_approvals_title')}
      help={localize('com_access_approvals_help')}
    >
      {standing.length === 0 ? (
        <EmptyState icon={ShieldCheck} description={localize('com_access_approvals_empty')} />
      ) : (
        <Grid
          label={localize('com_access_approvals_title')}
          columns="leaseApprovals"
          testId="access-approvals-grid"
          headers={[
            { id: 'key', label: localize('com_access_col_key') },
            { id: 'scope', label: localize('com_access_col_for') },
            { id: 'ends', label: localize('com_access_col_ends') },
            { id: 'used', label: localize('com_access_col_used') },
            { id: 'actions', label: localize('com_access_col_actions') },
          ]}
        >
          {standing.map((approval) => {
            const days = daysLeft(approval.expiresAt);
            return (
              <GridRow key={approval.id} columns="leaseApprovals" testId="access-approval-row">
                <Cell label={localize('com_access_col_key')}>
                  <span className="text-text-primary block text-sm font-semibold break-words">
                    {approval.secret}
                  </span>
                  {showPerson ? (
                    <PersonCell email={approval.person} profiles={profiles} className="mt-1" />
                  ) : null}
                </Cell>
                <Cell label={localize('com_access_col_for')} className="text-sm break-words">
                  {scopeText(approval.scope)}
                </Cell>
                <Cell label={localize('com_access_col_ends')} className="text-sm">
                  {days <= EXPIRING_DAYS ? (
                    <StatusBadge
                      {...LOOK.attention}
                      label={localize(
                        days === 1 ? 'com_access_ends_soon_one' : 'com_access_ends_soon_other',
                        { count: days },
                      )}
                    />
                  ) : (
                    localize(days === 1 ? 'com_access_ends_in_one' : 'com_access_ends_in_other', {
                      count: days,
                    })
                  )}
                </Cell>
                <Cell label={localize('com_access_col_used')} className="text-sm">
                  {localize(
                    approval.uses === 1 ? 'com_access_times_one' : 'com_access_times_other',
                    {
                      count: approval.uses,
                    },
                  )}
                </Cell>
                <Cell actions label={localize('com_access_col_actions')}>
                  <Button
                    type="button"
                    variant="destructive-soft"
                    onClick={() => setWithdrawing(approval)}
                  >
                    {localize('com_access_withdraw')}
                  </Button>
                </Cell>
              </GridRow>
            );
          })}
        </Grid>
      )}
      {withdrawing ? (
        <WithdrawDialog approval={withdrawing} onClose={() => setWithdrawing(null)} />
      ) : null}
    </Block>
  );
}
