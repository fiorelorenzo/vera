/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The Agents page: at the left the agents the person may start a chat with (Vera first, then the others by name), at the right
 * the chosen one. Vera's sheet is the person's own version of her; every other agent shows what it is and starts a chat. On a
 * phone the list is a page and each agent another.
 */
import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import PageShell, { usePagePhone } from '~/components/PageShell/PageShell';
import { useGetStartupConfig, useVeraQuery } from '~/data-provider';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import AgentFace from './AgentFace';
import VeraSheet from './VeraSheet';
import { cn } from '~/utils';

export default function AgentsView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const phone = usePagePhone();
  const { voiceId } = useParams();
  const { data: startupConfig } = useGetStartupConfig();
  const vera = useVeraQuery(true);

  const specs = startupConfig?.modelSpecs?.list ?? [];
  /* With the picker off a new chat starts on one agent only: the others could not be started. */
  const usable =
    startupConfig?.voicePicker === false ? specs.filter((spec) => spec.default === true) : specs;
  const root = vera.data
    ? usable.find((spec) => spec.preset?.agent_id === vera.data.agentId)
    : undefined;
  const others = usable
    .filter((spec) => spec !== root)
    .sort((a, b) => a.label.localeCompare(b.label));
  const agents = root ? [root, ...others] : others;
  const chosen = agents.find((spec) => spec.name === voiceId) ?? (phone ? undefined : agents[0]);
  const veraName = localize('com_vera_name');

  /* No `ul`: the head's stylesheet paints a link inside a list item blue and underlines it. */
  const list = (
    <nav aria-label={localize('com_vera_list_label')} className="flex flex-col gap-0.5">
      {agents.map((spec) => (
        <Link
          key={spec.name}
          to={`/agents/${encodeURIComponent(spec.name)}`}
          aria-current={spec === chosen ? 'page' : undefined}
          className={cn(
            'text-text-primary flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 text-sm font-medium',
            'focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2',
            spec === chosen ? 'bg-surface-tertiary' : 'hover:bg-surface-hover',
          )}
        >
          <AgentFace spec={spec} className="size-8" />
          <span className="min-w-0 truncate">{spec === root ? veraName : spec.label}</span>
        </Link>
      ))}
    </nav>
  );

  let sheet: ReactNode = null;
  if (chosen && chosen === root && vera.data) {
    sheet = <VeraSheet spec={chosen} data={vera.data} />;
  } else if (chosen) {
    sheet = (
      <div className="flex flex-col items-start gap-4" data-testid="agent-sheet">
        <AgentFace spec={chosen} className="size-20" />
        <h2 className="text-xl font-semibold tracking-tight max-md:sr-only">{chosen.label}</h2>
        {chosen.description ? (
          <p className="text-text-secondary text-sm">{chosen.description}</p>
        ) : null}
        <Button
          type="button"
          className="min-h-11"
          onClick={() => navigate(`/c/new?spec=${encodeURIComponent(chosen.name)}`)}
        >
          {localize('com_agents_start_chat')}
        </Button>
      </div>
    );
  }

  const onPhoneSheet = phone && chosen != null;
  let title = localize('com_ui_agents');
  if (onPhoneSheet) {
    title = chosen === root ? veraName : chosen.label;
  }
  let body: ReactNode;
  if (vera.isLoading) {
    body = <Loading label={localize('com_ui_loading')} />;
  } else if (phone) {
    body = <div className="min-h-0 flex-1 overflow-y-auto p-4">{sheet ?? list}</div>;
  } else {
    body = (
      <div className="flex min-h-0 flex-1">
        <div className="border-border-medium w-64 shrink-0 overflow-y-auto border-r p-3">
          {list}
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto">
          <div className="max-w-[45rem] px-6 py-6">{sheet}</div>
        </div>
      </div>
    );
  }

  return (
    <PageShell
      title={title}
      leading={
        onPhoneSheet ? (
          <Button
            type="button"
            variant="subtle"
            size="icon"
            className="size-11 shrink-0"
            aria-label={localize('com_ui_back')}
            onClick={() => navigate('/agents')}
          >
            <ArrowLeft aria-hidden="true" className="size-5" />
          </Button>
        ) : undefined
      }
      bleed
      fullWidth
    >
      {body}
    </PageShell>
  );
}
