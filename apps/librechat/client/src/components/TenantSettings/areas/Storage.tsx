import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatTime } from '~/utils';
import { Segmented } from '../Choices';
import { currentValue, stage, stageSecret } from '../ops';
import type { Staged } from '../ops';
import type { Path } from '../types';
import { AreaIntro, AreaLoading, Block, Callout, SettingRow, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { useStorage, useStorageTest } from '../useStorage';
import type { StorageAnswer, StorageDraft, StorageTest, StepResult } from '../useStorage';
import type { AreaProps } from './types';

/** The names the service gives the store's key in `credentials` (`FILES_CREDENTIAL_REFS`). */
const REFS = {
  accessKeyId: 'FILES_S3_ACCESS_KEY_ID',
  secretAccessKey: 'FILES_S3_SECRET_ACCESS_KEY',
  connectionString: 'FILES_AZURE_CONNECTION_STRING',
} as const;

/** A key the tenant file already names keeps its names, so a new value replaces the one in use. */
const refsOf = (saved: Files) => ({
  accessKeyId: saved.credentials?.accessKeyId ?? REFS.accessKeyId,
  secretAccessKey: saved.credentials?.secretAccessKey ?? REFS.secretAccessKey,
  connectionString: saved.connectionString ?? REFS.connectionString,
});

const TYPES = ['image', 'document', 'skills'] as const;

type Kind = 'local' | 's3' | 'azure-blob';
type Files = {
  kind?: Kind;
  bucket?: string;
  region?: string;
  endpoint?: string;
  account?: string;
  container?: string;
  connectionString?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string };
  types?: Partial<Record<(typeof TYPES)[number], string>>;
};

/** The count of the head's files each kind keeps. */
const STORE = { local: 'local', s3: 's3', 'azure-blob': 'azure_blob' } as const;

const ROOT: Path = ['storage', 'files'];

/** What the page shows of a setting: the staged value, else the saved one. */
function useDraft({ state, staged, onChange, onFile }: AreaProps) {
  const config = state.config;
  const saved: Files = config.storage?.files ?? {};
  const value = <K extends keyof Files>(key: K): Files[K] =>
    currentValue(config, staged, [...ROOT, key]) as Files[K];
  const dirty = (...path: Path) => JSON.stringify([...ROOT, ...path]) in staged.edits;
  const set = (path: Path, next: unknown) => onChange([...ROOT, ...path], next);
  const secret = (ref: string, next: string) => onFile((s) => stageSecret(s, ref, next));
  /** Another kind starts from the saved settings again: what was typed for the kind left behind is not sent. */
  const setKind = (kind: Kind) =>
    onFile((current: Staged) => {
      const edits = Object.fromEntries(
        Object.entries(current.edits).filter(([, edit]) => edit.path[0] !== 'storage'),
      );
      const { secrets: _typed, ...rest } = current;
      const next = { ...rest, edits };
      return kind === (saved.kind ?? 'local') ? next : stage(next, config, [...ROOT, 'kind'], kind);
    });
  return { saved, value, dirty, set, secret, setKind, staged };
}

type Draft = ReturnType<typeof useDraft>;

/** Under a control: whether it was edited, is what Vera chooses, is kept in the vault, or may not change. */
function Mark({ text }: { text: string | null }) {
  return text ? <p className="text-text-secondary mt-1 text-xs">{text}</p> : null;
}

function Row({
  id,
  label,
  help,
  mark,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  mark?: string | null;
  children: ReactNode;
}) {
  return (
    <SettingRow label={label} labelId={id} help={help}>
      {children}
      <Mark text={mark ?? null} />
    </SettingRow>
  );
}

function markOf(localize: ReturnType<typeof useLocalize>, locked: boolean, edited: boolean) {
  if (locked) return localize('com_tenant_settings_storage_locked');
  return edited ? localize('com_tenant_settings_storage_edited') : null;
}

/** One line of the store's address: a text to type, or the saved one once files are kept there. */
function TextRow({
  draft,
  field,
  label,
  help,
  placeholder,
  locked,
}: {
  draft: Draft;
  field: 'bucket' | 'region' | 'endpoint' | 'account' | 'container';
  label: TranslationKeys;
  help?: TranslationKeys;
  placeholder?: string;
  locked: boolean;
}) {
  const localize = useLocalize();
  const id = `storage-${field}`;
  const current = draft.value(field) ?? '';
  return (
    <Row
      id={id}
      label={localize(label)}
      help={help ? localize(help) : undefined}
      mark={markOf(localize, locked, draft.dirty(field))}
    >
      {locked ? (
        <p className="text-sm break-all">{current || placeholder}</p>
      ) : (
        <Input
          aria-labelledby={id}
          autoComplete="off"
          spellCheck={false}
          className="h-11"
          placeholder={placeholder}
          value={current}
          onChange={(e) =>
            draft.set(
              [field],
              e.target.value === '' && !draft.saved[field] ? undefined : e.target.value,
            )
          }
        />
      )}
    </Row>
  );
}

/** The key or connection string: saved and never read back, or the fields to type a new one into. */
function SecretRows({
  draft,
  data,
  kind,
}: {
  draft: Draft;
  data: StorageAnswer;
  kind: 's3' | 'azure-blob';
}) {
  const localize = useLocalize();
  const [replacing, setReplacing] = useState(false);
  /** A save reads the saved state again, and what it replaced is no longer being replaced. */
  useEffect(() => setReplacing(false), [data]);
  const azure = kind === 'azure-blob';
  const saved = azure ? data.saved.connectionString : data.saved.secretAccessKey;
  const typing = !saved || replacing;
  const refs = refsOf(draft.saved);
  const vault = localize('com_tenant_settings_storage_vault');
  const input = (ref: string, id: string, type: 'text' | 'password') => (
    <Input
      aria-labelledby={id}
      type={type}
      autoComplete={type === 'password' ? 'new-password' : 'off'}
      spellCheck={false}
      className="h-11"
      value={draft.staged.secrets?.[ref] ?? ''}
      onChange={(e) => draft.secret(ref, e.target.value)}
    />
  );
  const secretRow = (ref: string, id: string, label: TranslationKeys) => (
    <Row id={id} label={localize(label)} mark={vault}>
      {typing ? (
        input(ref, id, 'password')
      ) : (
        <p className="text-status-success text-sm font-medium">
          {localize('com_tenant_settings_storage_secret_saved')}
        </p>
      )}
      {saved ? (
        <Button
          variant="outline"
          className="mt-2 min-h-11"
          onClick={() => {
            if (replacing) {
              for (const name of Object.values(refs)) draft.secret(name, '');
            }
            setReplacing(!replacing);
          }}
        >
          {replacing ? localize('com_ui_cancel') : localize('com_tenant_settings_cred_replace')}
        </Button>
      ) : null}
    </Row>
  );
  if (azure) {
    return secretRow(
      refs.connectionString,
      'storage-connection',
      'com_tenant_settings_storage_connection',
    );
  }
  return (
    <>
      <Row id="storage-key-id" label={localize('com_tenant_settings_storage_key_id')} mark={vault}>
        {typing ? (
          input(refs.accessKeyId, 'storage-key-id', 'text')
        ) : (
          <p className="font-mono text-xs break-all">{data.saved.accessKeyId}</p>
        )}
      </Row>
      {secretRow(
        refs.secretAccessKey,
        'storage-key-secret',
        'com_tenant_settings_storage_key_secret',
      )}
    </>
  );
}

const stepText: Record<StepResult, TranslationKeys> = {
  ok: 'com_tenant_settings_storage_step_ok',
  failed: 'com_tenant_settings_storage_step_failed',
  skipped: 'com_tenant_settings_storage_step_skipped',
};

/** The heading of a failure, by its code. */
const failureTitle: Record<string, TranslationKeys> = {
  write_denied: 'com_tenant_settings_storage_fail_write',
  read_denied: 'com_tenant_settings_storage_fail_read',
  delete_denied: 'com_tenant_settings_storage_fail_delete',
  public_read: 'com_tenant_settings_storage_fail_public',
};

/** What a failure says, and what to do about it: worded by the service's code, in the person's language. */
function failureSentence(result: StorageTest, localize: ReturnType<typeof useLocalize>): string {
  const azure = result.kind === 'azure-blob';
  const values = {
    name: result.name,
    permission: result.failure?.permission ?? '',
    status: result.failure?.status ?? '',
    answer: result.failure?.answer ?? '',
  };
  const code = result.failure?.code ?? '';
  const keys: Record<string, [TranslationKeys, TranslationKeys]> = {
    write_denied: [
      'com_tenant_settings_storage_why_write',
      'com_tenant_settings_storage_why_write_azure',
    ],
    read_denied: [
      'com_tenant_settings_storage_why_read',
      'com_tenant_settings_storage_why_read_azure',
    ],
    delete_denied: [
      'com_tenant_settings_storage_why_delete',
      'com_tenant_settings_storage_why_delete_azure',
    ],
    public_read: [
      'com_tenant_settings_storage_why_public',
      'com_tenant_settings_storage_why_public_azure',
    ],
    bad_key: [
      'com_tenant_settings_storage_why_bad_key',
      'com_tenant_settings_storage_why_bad_key_azure',
    ],
    no_bucket: [
      'com_tenant_settings_storage_why_no_bucket',
      'com_tenant_settings_storage_why_no_bucket',
    ],
    wrong_region: [
      'com_tenant_settings_storage_why_region',
      'com_tenant_settings_storage_why_region',
    ],
    unreachable: [
      'com_tenant_settings_storage_why_unreachable',
      'com_tenant_settings_storage_why_unreachable_azure',
    ],
    no_key: ['com_tenant_settings_storage_why_no_key', 'com_tenant_settings_storage_why_no_key'],
    no_role: ['com_tenant_settings_storage_why_no_role', 'com_tenant_settings_storage_why_no_role'],
    no_connection_string: [
      'com_tenant_settings_storage_why_no_connection',
      'com_tenant_settings_storage_why_no_connection',
    ],
    bad_connection_string: [
      'com_tenant_settings_storage_why_bad_connection',
      'com_tenant_settings_storage_why_bad_connection',
    ],
    no_identity: [
      'com_tenant_settings_storage_why_no_identity',
      'com_tenant_settings_storage_why_no_identity',
    ],
  };
  const pair = keys[code];
  return pair
    ? localize(pair[azure ? 1 : 0], values)
    : localize('com_tenant_settings_storage_why_refused', values).trim();
}

function TestResult({ result, lang }: { result: StorageTest; lang: string }) {
  const localize = useLocalize();
  const azure = result.kind === 'azure-blob';
  const steps: Array<[keyof StorageTest['steps'], TranslationKeys]> = [
    ['write', 'com_tenant_settings_storage_step_write'],
    [
      'read',
      azure ? 'com_tenant_settings_storage_step_read' : 'com_tenant_settings_storage_step_signed',
    ],
    ['delete', 'com_tenant_settings_storage_step_delete'],
    ['unsigned', 'com_tenant_settings_storage_step_unsigned'],
  ];
  const stepValue = (step: keyof StorageTest['steps'], value: StepResult) => {
    if (step !== 'unsigned') return localize(stepText[value]);
    if (value === 'skipped') return localize(stepText.skipped);
    return localize(
      value === 'ok'
        ? 'com_tenant_settings_storage_step_refused'
        : 'com_tenant_settings_storage_step_allowed',
    );
  };
  const title = () => {
    if (result.ok) {
      return localize(
        azure ? 'com_tenant_settings_storage_ready_container' : 'com_tenant_settings_storage_ready',
        { time: formatTime(result.at, lang) },
      );
    }
    return localize(failureTitle[result.failure?.code ?? ''] ?? 'com_tenant_settings_storage_fail');
  };
  return (
    <div role="status" data-testid="storage-test-result">
      {result.ok ? (
        <p className="pt-3 text-sm font-medium">{title()}</p>
      ) : (
        <Callout tone="error" className="mt-3">
          <p className="font-medium">{title()}</p>
          <p className="mt-1 text-xs">
            {failureSentence(result, localize)}{' '}
            {localize('com_tenant_settings_storage_nothing_saved')}
          </p>
        </Callout>
      )}
      <dl className="py-3 text-sm">
        {steps.map(([step, label]) => (
          <div key={step} className="flex flex-wrap justify-between gap-x-3 py-0.5">
            <dt className="text-text-secondary">{localize(label)}</dt>
            <dd className="ml-auto">{stepValue(step, result.steps[step])}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Test({ draft, data, lang }: { draft: Draft; data: StorageAnswer; lang: string }) {
  const localize = useLocalize();
  const test = useStorageTest();
  const [asked, setAsked] = useState('');
  const kind = draft.value('kind') as 's3' | 'azure-blob';
  const secrets = draft.staged.secrets;
  const refs = refsOf(draft.saved);
  const azure = kind === 'azure-blob';
  const request: StorageDraft = {
    kind,
    ...(azure
      ? {
          account: draft.value('account'),
          container: draft.value('container'),
          auth: authOf(draft, data, kind),
          connectionString: secrets?.[refs.connectionString],
        }
      : {
          bucket: draft.value('bucket'),
          region: draft.value('region'),
          endpoint: draft.value('endpoint'),
          auth: authOf(draft, data, kind),
          accessKeyId: secrets?.[refs.accessKeyId],
          secretAccessKey: secrets?.[refs.secretAccessKey],
        }),
  };
  /** A result answers for what was asked: once the form changes it is not shown. */
  const current = asked === JSON.stringify(request);
  const button = localize(
    azure
      ? 'com_tenant_settings_storage_test_container'
      : 'com_tenant_settings_storage_test_bucket',
  );
  return (
    <Block
      title={localize('com_tenant_settings_storage_test_title')}
      help={localize('com_tenant_settings_storage_test_help')}
    >
      <div className={card}>
        <div className="flex flex-wrap items-center justify-between gap-3 py-3">
          <span className="text-sm font-medium">{button}</span>
          <Button
            variant="outline"
            className="min-h-11"
            loading={test.isLoading}
            onClick={() => {
              setAsked(JSON.stringify(request));
              test.mutate(request);
            }}
          >
            {button}
          </Button>
        </div>
        {current && test.data ? <TestResult result={test.data} lang={lang} /> : null}
        {current && test.error ? (
          <p role="alert" className="text-status-error py-3 text-sm">
            {problemText(test.error) || localize('com_tenant_settings_error')}
          </p>
        ) : null}
      </div>
      <Callout tone="warn" className="mt-3">
        <p className="font-medium">
          {localize(
            azure
              ? 'com_tenant_settings_storage_backup_container'
              : 'com_tenant_settings_storage_backup_bucket',
          )}
        </p>
        <p className="mt-1 text-xs">
          {localize(
            azure
              ? 'com_tenant_settings_storage_versioning_container'
              : 'com_tenant_settings_storage_versioning_bucket',
          )}
        </p>
      </Callout>
    </Block>
  );
}

/** How the store is reached: what the form says, else what is saved, else a key for a store that is new. */
function authOf(
  draft: Draft,
  data: StorageAnswer,
  kind: 's3' | 'azure-blob',
): StorageDraft['auth'] {
  const azure = kind === 'azure-blob';
  const named = azure ? draft.value('connectionString') : draft.value('credentials');
  const refs = refsOf(draft.saved);
  const typed = azure
    ? draft.staged.secrets?.[refs.connectionString]
    : draft.staged.secrets?.[refs.accessKeyId] || draft.staged.secrets?.[refs.secretAccessKey];
  const cleared = draft.dirty(azure ? 'connectionString' : 'credentials') && !named;
  const fresh = (draft.saved.kind ?? 'local') !== kind;
  const key = Boolean(named || typed) || (fresh && !cleared);
  if (azure) return key ? 'connection' : 'identity';
  return key ? 'key' : 'role';
}

function Auth({
  draft,
  data,
  kind,
}: {
  draft: Draft;
  data: StorageAnswer;
  kind: 's3' | 'azure-blob';
}) {
  const localize = useLocalize();
  const azure = kind === 'azure-blob';
  const field = azure ? 'connectionString' : 'credentials';
  const auth = authOf(draft, data, kind);
  const withKey = auth === 'key' || auth === 'connection';
  const choose = (next: string) => {
    if (next === 'key') {
      draft.set([field], draft.saved[field] ?? stagedRefs(azure));
      return;
    }
    for (const name of Object.values(refsOf(draft.saved))) draft.secret(name, '');
    draft.set([field], undefined);
  };
  return (
    <>
      <Row
        id="storage-auth"
        label={localize('com_tenant_settings_storage_auth')}
        help={localize(
          azure
            ? 'com_tenant_settings_storage_auth_help_azure'
            : 'com_tenant_settings_storage_auth_help',
        )}
        mark={draft.dirty(field) ? localize('com_tenant_settings_storage_edited') : null}
      >
        <Segmented
          label="storage-auth"
          labelledBy="storage-auth"
          value={withKey ? 'key' : 'machine'}
          onChange={choose}
          options={[
            {
              value: 'key',
              label: localize(
                azure
                  ? 'com_tenant_settings_storage_auth_connection'
                  : 'com_tenant_settings_storage_auth_key',
              ),
            },
            {
              value: 'machine',
              label: localize(
                azure
                  ? 'com_tenant_settings_storage_auth_identity'
                  : 'com_tenant_settings_storage_auth_role',
              ),
            },
          ]}
        />
      </Row>
      {withKey ? <SecretRows draft={draft} data={data} kind={kind} /> : null}
    </>
  );
}

const stagedRefs = (azure: boolean) =>
  azure
    ? REFS.connectionString
    : { accessKeyId: REFS.accessKeyId, secretAccessKey: REFS.secretAccessKey };

/** Where the files are today, in a sentence. */
function todayText(saved: Files, data: StorageAnswer, localize: ReturnType<typeof useLocalize>) {
  const kind = saved.kind ?? 'local';
  const count = data.files?.[STORE[kind]] ?? null;
  const where = {
    local: () => localize('com_tenant_settings_storage_today_host'),
    s3: () => localize('com_tenant_settings_storage_today_bucket', { name: saved.bucket ?? '' }),
    'azure-blob': () =>
      localize('com_tenant_settings_storage_today_container', { name: saved.container ?? 'files' }),
  }[kind]();
  if (count === null) return where;
  if (count === 0) return `${where} ${localize('com_tenant_settings_storage_none')}`;
  return `${where} ${localize(
    count === 1
      ? 'com_tenant_settings_storage_count_one'
      : 'com_tenant_settings_storage_count_other',
    { count },
  )}`;
}

/** Files already kept somewhere: why the kind and the bucket stay. */
function Held({ saved, data }: { saved: Files; data: StorageAnswer }) {
  const localize = useLocalize();
  const kind = saved.kind ?? 'local';
  const counts = data.files;
  if (counts === null) return null;
  if (kind === 'local') {
    if (counts.local === 0) return null;
    return (
      <Callout tone="error" className="mb-3">
        <p className="font-medium">{localize('com_tenant_settings_storage_held_host_title')}</p>
        <p className="mt-1 text-xs">
          {localize('com_tenant_settings_storage_held_host', { count: counts.local })}
        </p>
      </Callout>
    );
  }
  const count = kind === 's3' ? counts.s3 : counts.azure_blob;
  if (count === 0) return null;
  return (
    <Callout tone="error" className="mb-3">
      <p className="font-medium">{localize('com_tenant_settings_storage_held_title')}</p>
      <p className="mt-1 text-xs">
        {localize(
          kind === 's3'
            ? 'com_tenant_settings_storage_held_bucket'
            : 'com_tenant_settings_storage_held_container',
          { count, name: (kind === 's3' ? saved.bucket : saved.container) ?? 'files' },
        )}
      </p>
    </Callout>
  );
}

function heldElsewhere(saved: Files, data: StorageAnswer): boolean {
  const kind = saved.kind ?? 'local';
  return (data.files?.[STORE[kind]] ?? 0) > 0;
}

function Owner(p: AreaProps & { data: StorageAnswer }) {
  const localize = useLocalize();
  const draft = useDraft(p);
  const { saved } = draft;
  const data = p.data;
  const kind: Kind = draft.value('kind') ?? 'local';
  const locked = heldElsewhere(saved, data);
  const types = draft.value('types') ?? {};
  return (
    <>
      <Block
        title={localize('com_tenant_settings_storage_where_title')}
        help={todayText(saved, data, localize)}
      >
        <Held saved={saved} data={data} />
        <div className={card}>
          <Row
            id="storage-kind"
            label={localize('com_tenant_settings_storage_kind')}
            mark={markOf(localize, locked, draft.dirty('kind'))}
          >
            <Segmented
              label="storage-kind"
              labelledBy="storage-kind"
              disabled={locked}
              value={kind}
              onChange={(next) => draft.setKind(next as Kind)}
              options={[
                { value: 'local', label: localize('com_tenant_settings_storage_kind_local') },
                { value: 's3', label: localize('com_tenant_settings_storage_kind_s3') },
                { value: 'azure-blob', label: localize('com_tenant_settings_storage_kind_azure') },
              ]}
            />
          </Row>
          {kind === 's3' ? (
            <>
              <TextRow
                draft={draft}
                field="bucket"
                label="com_tenant_settings_storage_bucket"
                locked={locked}
              />
              <TextRow
                draft={draft}
                field="region"
                label="com_tenant_settings_storage_region"
                locked={false}
              />
              <TextRow
                draft={draft}
                field="endpoint"
                label="com_tenant_settings_storage_endpoint"
                help="com_tenant_settings_storage_endpoint_help"
                placeholder={localize('com_tenant_settings_storage_endpoint_empty')}
                locked={locked}
              />
              <Auth draft={draft} data={data} kind={kind} />
            </>
          ) : null}
          {kind === 'azure-blob' ? (
            <>
              <TextRow
                draft={draft}
                field="account"
                label="com_tenant_settings_storage_account"
                locked={locked}
              />
              <TextRow
                draft={draft}
                field="container"
                label="com_tenant_settings_storage_container"
                placeholder="files"
                locked={locked}
              />
              <Auth draft={draft} data={data} kind={kind} />
            </>
          ) : null}
        </div>
      </Block>
      {kind !== 'local' ? (
        <>
          <Block
            title={localize('com_tenant_settings_storage_types_title')}
            help={localize('com_tenant_settings_storage_types_help')}
          >
            <div className={card}>
              {TYPES.map((type) => {
                const id = `storage-type-${type}`;
                const chosen = types[type];
                return (
                  <Row
                    key={type}
                    id={id}
                    label={localize(`com_tenant_settings_storage_type_${type}` as TranslationKeys)}
                    mark={localize(
                      draft.dirty('types', type) || chosen !== undefined
                        ? 'com_tenant_settings_storage_edited'
                        : 'com_tenant_settings_storage_default',
                    )}
                  >
                    <Segmented
                      label={id}
                      labelledBy={id}
                      value={chosen === 'local' ? 'local' : 'store'}
                      onChange={(next) =>
                        draft.set(['types', type], next === 'local' ? 'local' : undefined)
                      }
                      options={[
                        {
                          value: 'store',
                          label: localize(
                            kind === 's3'
                              ? 'com_tenant_settings_storage_in_bucket'
                              : 'com_tenant_settings_storage_in_container',
                          ),
                        },
                        {
                          value: 'local',
                          label: localize('com_tenant_settings_storage_on_server'),
                        },
                      ]}
                    />
                  </Row>
                );
              })}
            </div>
          </Block>
          <Test draft={draft} data={data} lang={p.lang} />
        </>
      ) : null}
    </>
  );
}

/** For whoever reads settings and is not the owner: where the files are, and who may change it. */
function ReadOnly({ saved }: { saved: Files }) {
  const localize = useLocalize();
  const where = () => {
    if (saved.kind === 's3') {
      return localize('com_tenant_settings_storage_readonly_bucket', {
        name: saved.bucket ?? '',
        region: saved.region ?? '',
      });
    }
    if (saved.kind === 'azure-blob') {
      return localize('com_tenant_settings_storage_readonly_container', {
        name: saved.container ?? 'files',
      });
    }
    return localize('com_tenant_settings_storage_readonly_host');
  };
  return (
    <div className={cn(card, 'py-3')} data-testid="storage-readonly">
      <p className="text-sm font-medium">{localize('com_tenant_settings_storage_readonly')}</p>
      <p className="text-text-secondary mt-1 text-xs">
        {where()} {localize('com_tenant_settings_storage_readonly_owner')}
      </p>
    </div>
  );
}

export default function Storage(p: AreaProps) {
  const localize = useLocalize();
  const storage = useStorage();
  const body = () => {
    if (storage.isError) {
      return <Callout tone="error">{localize('com_tenant_settings_unavailable')}</Callout>;
    }
    if (!storage.data) return <AreaLoading />;
    if (!storage.data.owner) return <ReadOnly saved={p.state.config.storage?.files ?? {}} />;
    return <Owner {...p} data={storage.data} />;
  };
  return (
    <>
      <AreaIntro
        title={localize('com_tenant_settings_area_storage')}
        text={localize('com_tenant_settings_area_storage_text')}
      />
      {body()}
    </>
  );
}
