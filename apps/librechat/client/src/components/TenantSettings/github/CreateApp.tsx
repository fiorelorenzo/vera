import { useEffect, useId, useRef, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CONTROL, Callout, FormRow, SAVE } from '../ui';
import { problemText } from '../useTenantSettings';
import { useStartApp } from '../useGithub';
import type { AppForm } from '../useGithub';
import { httpsUrl } from './links';

/**
 * Creating the installation's GitHub app. GitHub's manifest flow wants the manifest POSTed to its own page as a form field, so that is what
 * this does once the head has made it: a real form, submitted by the page, not a fetch. The organisation is optional and only a name; the
 * service refuses one it does not like, in words. The single-use binding is in a cookie the head set, never in this page.
 */
export function CreateApp({ host }: { host: string }) {
  const localize = useLocalize();
  const id = useId();
  const start = useStartApp();
  const [org, setOrg] = useState('');
  const [form, setForm] = useState<AppForm | null>(null);
  const [unusable, setUnusable] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  // The form is in the page by the time this runs: submitting it leaves for GitHub.
  useEffect(() => {
    if (form) formRef.current?.submit();
  }, [form]);

  const busy = start.isLoading || form !== null;
  const submit = () => {
    if (busy) return;
    setUnusable(false);
    const typed = org.trim();
    start.mutate(typed === '' ? {} : { org: typed }, {
      onSuccess: (answer) => {
        if (httpsUrl(answer.action)) setForm(answer);
        else setUnusable(true);
      },
    });
  };

  return (
    <div className="mt-3 flex flex-col gap-3 sm:max-w-md" data-testid="create-app">
      <FormRow
        label={localize('com_tenant_github_org_label')}
        htmlFor={id}
        help={localize('com_tenant_github_org_help', { host })}
      >
        <Input
          id={id}
          className={CONTROL}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={org}
          aria-describedby={`${id}-help`}
          onChange={(e) => setOrg(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
        />
      </FormRow>
      {start.error ? (
        <Callout tone="error" icon>
          {problemText(start.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
      {unusable ? (
        <Callout tone="error" icon>
          {localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
      <div>
        <Button type="button" className={SAVE} loading={busy} onClick={submit}>
          {localize(busy ? 'com_tenant_github_going' : 'com_tenant_github_create')}
        </Button>
      </div>
      {form ? (
        <form
          ref={formRef}
          method="post"
          action={form.action}
          className="hidden"
          data-testid="manifest-form"
        >
          <input type="hidden" name="manifest" value={JSON.stringify(form.manifest)} />
        </form>
      ) : null}
    </div>
  );
}
