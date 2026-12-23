import { useId } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { hostOfAddress } from '../connectors/ops';
import { Callout, Checklist, CONTROL, FormRow } from '../ui';
import { GivenPanel } from './GivenTo';
import { needsAddress, needsRegion } from './kinds';
import type { ProviderKind } from './kinds';
import { providerKindName } from './kindUi';
import { ModelRows } from './ModelRows';
import { pickableRoles, tidyName, toggleOffered } from './ops';
import { ModelTestOutcome } from './TestResult';
import type { KeyDraft } from './useKeyDraft';

const ADDRESS_TEXT = {
  scheme: 'com_tenant_settings_connectors_addr_scheme',
  space: 'com_tenant_settings_connectors_addr_space',
  malformed: 'com_tenant_settings_connectors_addr_malformed',
  userinfo: 'com_tenant_settings_connectors_addr_userinfo',
} as const;

const describe = (base: string, help: boolean, problem: string | null) =>
  [help ? `${base}-help` : null, problem ? `${base}-problem` : null].filter(Boolean).join(' ') ||
  undefined;

/** The Test button and what it said, with the reason a test cannot be asked for yet. */
function TestBlock({
  draft,
  help,
  label,
  need,
}: {
  draft: KeyDraft;
  help: string;
  label: string;
  /** Said under the button while a model id is still to be typed. */
  need: boolean;
}) {
  const t = useLocalize();
  return (
    <div className="border-border-light flex flex-col gap-2 border-t pt-3">
      <p className="text-text-secondary text-xs">{help}</p>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 self-start"
        disabled={draft.testing || !draft.detailsOk || draft.tryModel.trim() === ''}
        onClick={draft.runTest}
      >
        {draft.testing ? t('com_tenant_settings_models_test_busy') : label}
      </Button>
      {need && draft.tryModel.trim() === '' ? (
        <p className="text-text-secondary text-xs">
          {t('com_tenant_settings_models_lookup_need_id')}
        </p>
      ) : null}
      <ModelTestOutcome verdict={draft.verdict} />
    </div>
  );
}

/**
 * Step 2 of a key: its name, the address or region the kind needs, the key in a password field (typed once, never rendered back) and a
 * Test that asks one tiny answer of a model the person names and lists what else the service offers. A kind that cannot be tried from
 * here says so, and its models are typed on the last step.
 */
export function KeyDetails({
  draft,
  kind,
  canKeys,
}: {
  draft: KeyDraft;
  kind: ProviderKind;
  canKeys: boolean;
}) {
  const t = useLocalize();
  const ids = { name: useId(), address: useId(), region: useId(), key: useId(), model: useId() };

  let keyHelp: TranslationKeys = 'com_tenant_settings_models_key_help';
  if (kind === 'vertex') keyHelp = 'com_tenant_settings_models_key_help_vertex';
  if (!canKeys) keyHelp = 'com_tenant_settings_models_need_keys';

  const labelMessage = draft.labelBad === 'long' ? t('com_tenant_settings_models_name_long') : null;
  const addressMessage =
    draft.url.trim() !== '' && draft.urlBad && draft.urlBad !== 'empty'
      ? t(ADDRESS_TEXT[draft.urlBad])
      : null;
  const regionMessage =
    draft.region.trim() !== '' && draft.regionBad === 'space'
      ? t('com_tenant_settings_models_region_space')
      : null;

  return (
    <div className="flex flex-col gap-4">
      <FormRow
        htmlFor={ids.name}
        label={t('com_tenant_settings_models_name_label')}
        help={t('com_tenant_settings_models_name_help')}
        problem={labelMessage}
      >
        <Input
          id={ids.name}
          className={CONTROL}
          autoComplete="off"
          value={draft.label}
          aria-invalid={labelMessage !== null}
          aria-describedby={describe(ids.name, true, labelMessage)}
          onChange={(e) => draft.setLabel(e.target.value)}
        />
        {draft.id !== '' && draft.id !== kind ? (
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_models_id_hint', { id: draft.id })}
          </p>
        ) : null}
      </FormRow>
      {needsAddress(kind) ? (
        <FormRow
          htmlFor={ids.address}
          label={t('com_tenant_settings_models_addr_label')}
          help={t('com_tenant_settings_models_addr_help')}
          problem={addressMessage}
        >
          <Input
            id={ids.address}
            className={CONTROL}
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="https://"
            value={draft.url}
            aria-invalid={addressMessage !== null}
            aria-describedby={describe(ids.address, true, addressMessage)}
            onChange={(e) => draft.setUrl(e.target.value)}
          />
        </FormRow>
      ) : null}
      {needsRegion(kind) ? (
        <FormRow
          htmlFor={ids.region}
          label={t('com_tenant_settings_models_region_label')}
          help={t('com_tenant_settings_models_region_help')}
          problem={regionMessage}
        >
          <Input
            id={ids.region}
            className={CONTROL}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={draft.region}
            aria-invalid={regionMessage !== null}
            aria-describedby={describe(ids.region, true, regionMessage)}
            onChange={(e) => draft.setRegion(e.target.value)}
          />
        </FormRow>
      ) : null}
      {draft.keyed ? (
        <FormRow
          htmlFor={ids.key}
          label={t('com_tenant_settings_models_key_label')}
          help={t(keyHelp)}
        >
          <Input
            id={ids.key}
            className={CONTROL}
            type="password"
            autoComplete="new-password"
            value={draft.key}
            disabled={!canKeys}
            aria-describedby={describe(ids.key, true, null)}
            onChange={(e) => draft.setKey(e.target.value)}
          />
          {draft.cleared && !draft.keyTyped ? (
            <p role="status" className="text-text-secondary text-xs">
              {t('com_tenant_settings_models_key_cleared')}
            </p>
          ) : null}
        </FormRow>
      ) : (
        <p className="text-text-secondary text-sm">{t('com_tenant_settings_models_key_none')}</p>
      )}
      {draft.testable ? (
        <>
          <FormRow
            htmlFor={ids.model}
            label={t('com_tenant_settings_adddialog_try_label')}
            help={t('com_tenant_settings_adddialog_try_help')}
          >
            <Input
              id={ids.model}
              className={CONTROL}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={draft.tryModel}
              aria-describedby={describe(ids.model, true, null)}
              onChange={(e) => draft.setTryModel(e.target.value)}
            />
          </FormRow>
          <TestBlock
            draft={draft}
            help={t('com_tenant_settings_adddialog_test_help')}
            label={t('com_tenant_settings_adddialog_test')}
            need
          />
        </>
      ) : (
        <p className="text-text-secondary text-xs">{t('com_tenant_settings_models_lookup_none')}</p>
      )}
    </div>
  );
}

/** The roles a new model can be given to: the pickable roles by index, then everyone in no role. */
function roleOptions(config: Record<string, any>, everyone: string) {
  return [
    ...pickableRoles(config).map(({ index, role }) => ({
      value: String(index),
      label: String(role.name),
    })),
    { value: 'member', label: everyone },
  ];
}

/**
 * Step 3 of a key, the one that sends: the models to turn on (ticked from what the test listed, none to start with, or typed when the
 * service has no list), the roles they are given to (nobody to start with, amber), what will change in words, and the test once more.
 */
export function KeyReview({
  draft,
  kind,
  config,
  canGive,
}: {
  draft: KeyDraft;
  kind: ProviderKind;
  config: Record<string, any>;
  /** Holds `users.manage`: giving models to roles. */
  canGive: boolean;
}) {
  const t = useLocalize();
  const rowsId = useId();
  const options = roleOptions(config, t('com_tenant_settings_models_roles_member'));
  const ticked = draft.offered
    .map((model) => model.id)
    .filter((id) => draft.rows.some((row) => row.id === id));
  const given = options.filter((option) => draft.roles.includes(option.value)).map((o) => o.label);
  const untested = draft.verdict && !draft.verdict.ok && draft.verdict.code !== 'not_testable';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">{t('com_tenant_settings_adddialog_models_title')}</p>
        {draft.offered.length > 0 ? (
          <div className="max-h-64 overflow-y-auto">
            <Checklist
              legend={t('com_tenant_settings_models_offered_legend')}
              help={t('com_tenant_settings_adddialog_models_help')}
              options={draft.offered.map((model) => ({
                value: model.id,
                label: model.label && model.label !== model.id ? model.label : model.id,
                hint: model.label && model.label !== model.id ? model.id : undefined,
              }))}
              value={ticked}
              onChange={(next) => {
                const flipped =
                  next.find((id) => !ticked.includes(id)) ??
                  ticked.find((id) => !next.includes(id));
                const model = draft.offered.find((entry) => entry.id === flipped);
                if (model) draft.setRows(toggleOffered(draft.rows, model));
              }}
            />
          </div>
        ) : (
          <>
            <p className="text-text-secondary text-xs">
              {t('com_tenant_settings_models_rows_help')}
            </p>
            <ModelRows rows={draft.rows} onChange={draft.setRows} idPrefix={rowsId} />
          </>
        )}
        {draft.models.length === 0 ? (
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_adddialog_models_need_any')}
          </p>
        ) : null}
      </div>

      <GivenPanel
        legend={t('com_tenant_settings_adddialog_roles_legend')}
        help={t('com_tenant_settings_adddialog_roles_help')}
        options={options}
        value={draft.roles}
        onChange={draft.setRoles}
        disabled={!canGive}
        denied={t('com_tenant_settings_models_roles_denied')}
        emptyWarning={t('com_tenant_settings_adddialog_roles_none')}
      />

      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>
          {t('com_tenant_settings_models_review_adds', {
            name: tidyName(draft.label),
            kind: t(providerKindName(kind)),
          })}
        </li>
        {needsAddress(kind) ? (
          <li>
            {t('com_tenant_settings_models_review_address', { host: hostOfAddress(draft.url) })}
          </li>
        ) : null}
        {needsRegion(kind) ? (
          <li>{t('com_tenant_settings_models_review_region', { region: draft.region.trim() })}</li>
        ) : null}
        <li>
          {t('com_tenant_settings_models_review_models', {
            count: draft.models.length,
            names: draft.models.map((model) => model.label).join(', '),
          })}
        </li>
        <li>
          {given.length > 0
            ? t('com_tenant_settings_adddialog_review_given', { names: given.join(', ') })
            : t('com_tenant_settings_adddialog_review_given_nobody')}
        </li>
        <li>
          {draft.keyed
            ? t('com_tenant_settings_models_review_key')
            : t('com_tenant_settings_models_review_nokey')}
        </li>
        <li>{t('com_tenant_settings_models_restart')}</li>
      </ul>

      {draft.testable ? (
        <TestBlock
          draft={draft}
          help={t('com_tenant_settings_models_test_help')}
          label={t('com_tenant_settings_models_test')}
          need={false}
        />
      ) : null}
      {untested ? (
        <Callout tone="warn">{t('com_tenant_settings_models_review_untested')}</Callout>
      ) : null}
      {draft.cleared && !draft.keyTyped ? (
        <p className="text-text-secondary text-xs">{t('com_tenant_settings_models_key_cleared')}</p>
      ) : null}
    </div>
  );
}
