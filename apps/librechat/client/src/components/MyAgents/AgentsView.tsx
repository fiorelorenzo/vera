/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * The Agents page: at the left the agents the person may start a chat with (the first one, Vera, first, then their own where
 * they make them, then the others by name), at the right the chosen one. The first one's sheet is the person's own version of
 * her; an agent of their own is its sheet, changed there; every other agent shows what it is; each starts a chat. A new one
 * starts at Vera's question (`/agents/new`), and its sheet is at `?sheet`. On a phone the list is a page and each agent
 * another, and focus follows: to the agent's heading on the way in, back to its row on the way out.
 */
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '@librechat/client';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import type { OwnAgent } from '~/data-provider';
import { useGetStartupConfig, useOwnAgentsQuery, useVeraQuery } from '~/data-provider';
import { CopyAgentPane, EditAgentPane, NewAgentPane } from './OwnAgentPanes';
import NewAgentStart from './NewAgentStart';
import OldAgents from './OldAgents';
import PageShell, { usePagePhone } from '~/components/PageShell/PageShell';
import { isOwnVoice, ownAgentId, ownVoiceId, recordIdOfVoice } from '~/utils/ownAgents';
import { keepSheet, keptSheet, sheetKey } from './sheetStorage';
import { useAuthContext, useLocalize } from '~/hooks';
import { EMPTY_FIELDS } from './AgentSheet';
import TeamsNearby from '~/components/Teams/TeamsNearby';
import { Loading } from '~/components/Loading';
import StartChatButton from './StartChatButton';
import AgentFace from './AgentFace';
import VeraSheet from './VeraSheet';
import { cn } from '~/utils';

/** The path's word for a new sheet, where the person makes agents. */
const NEW = 'new';

type Entry = { spec: TModelSpec; own?: OwnAgent };

export default function AgentsView() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { user } = useAuthContext();
  const phone = usePagePhone();
  const location = useLocation();
  const [search] = useSearchParams();
  const { voiceId } = useParams();
  const { data: startupConfig } = useGetStartupConfig();
  const vera = useVeraQuery(true);
  const making = startupConfig?.ownAgents === true;
  const mine = useOwnAgentsQuery(making);

  const specs = startupConfig?.modelSpecs?.list ?? [];
  /* Where the person makes agents, their rows come from their records; the config's specs of them only lend a face. */
  const installation = making ? specs.filter((spec) => !isOwnVoice(spec.name)) : specs;
  /* With the picker off a new chat starts on one agent, or on one of the person's own: the others could not be started. */
  const usable =
    startupConfig?.voicePicker === false
      ? installation.filter((spec) => spec.default === true || isOwnVoice(spec.name))
      : installation;
  const root = vera.data
    ? usable.find((spec) => spec.preset?.agent_id === vera.data.agentId)
    : undefined;
  const others: Entry[] = usable
    .filter((spec) => spec !== root)
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((spec) => ({ spec }));
  const records = making ? (mine.data?.agents ?? []) : [];
  const old = (making && mine.data?.old) || [];
  const own: Entry[] = records.map((record) => {
    const name = ownVoiceId(record.id);
    const listed = specs.find((spec) => spec.name === name);
    return {
      own: record,
      spec: {
        ...listed,
        name,
        label: record.name,
        preset: {
          ...listed?.preset,
          endpoint: EModelEndpoint.agents,
          agent_id: ownAgentId(record.id),
        },
      },
    };
  });
  const first: Entry[] = root ? [{ spec: root }] : [];
  const agents = [...first, ...own, ...others];
  const adding = making && voiceId === NEW;
  const chosen = adding
    ? undefined
    : (agents.find(({ spec }) => spec.name === voiceId) ?? (phone ? undefined : agents[0]));

  const page = useRef<HTMLDivElement>(null);
  const shown = useRef(voiceId);
  const ready = !vera.isLoading && !(making && mine.isLoading);
  useEffect(() => {
    const before = shown.current;
    if (!ready || before === voiceId) {
      return;
    }
    shown.current = voiceId;
    if (!phone) {
      return;
    }
    const target = voiceId
      ? page.current?.querySelector<HTMLElement>('[data-sheet-heading]')
      : Array.from(page.current?.querySelectorAll<HTMLElement>('[data-agent]') ?? []).find(
          (row) => row.dataset.agent === before,
        );
    target?.focus();
  }, [voiceId, ready, phone]);

  /* An agent deleted elsewhere while words for it were typed in this tab: they go to a new sheet, to be saved as one. */
  const vanished =
    making &&
    mine.isSuccess &&
    !mine.isFetching &&
    voiceId != null &&
    isOwnVoice(voiceId) &&
    records.every((record) => ownVoiceId(record.id) !== voiceId)
      ? recordIdOfVoice(voiceId)
      : undefined;
  useEffect(() => {
    if (vanished == null) {
      return;
    }
    const key = sheetKey(user?.id, vanished);
    const kept = keptSheet(key);
    if (!kept) {
      return;
    }
    const taken = keptSheet(sheetKey(user?.id, NEW)) != null;
    keepSheet(sheetKey(user?.id, taken ? `from:${vanished}` : NEW), {
      version: '',
      base: EMPTY_FIELDS,
      values: kept.values,
      gone: true,
    });
    sessionStorage.removeItem(key);
    navigate(`/agents/${NEW}?${taken ? `from=${vanished}` : 'sheet=1'}`, { replace: true });
  }, [vanished, user?.id, navigate]);

  const from = search.get('from');
  const asking = adding && from == null && !search.has('sheet');
  /* Words for a new sheet already in this tab open it, at its own address: there is nothing left to ask. */
  const held = asking && keptSheet(sheetKey(user?.id, NEW)) != null;
  useEffect(() => {
    if (held) {
      navigate(`/agents/${NEW}?sheet=1`, { replace: true });
    }
  }, [held, navigate]);
  const starting = asking && !held;

  /* After a delete, or from Vera's question to the sheet, what was pressed is gone: the focus goes to what is shown. */
  const state = location.state as { deleted?: boolean; opened?: boolean } | null;
  const moved = state?.deleted === true || state?.opened === true;
  useEffect(() => {
    if (!moved || !ready) {
      return;
    }
    /* After the dialog has given up on returning the focus to that button. */
    const timer = window.setTimeout(() => {
      const shownNow =
        page.current?.querySelector<HTMLElement>('[data-sheet-heading]') ??
        page.current?.querySelector<HTMLElement>('[data-agent]');
      shownNow?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [moved, ready]);

  const row = ({ spec, own: record }: Entry) => {
    const current = spec === chosen?.spec;
    const expired = record?.lost?.filter(({ signIn }) => signIn) ?? [];
    const removed = record?.lost?.filter(({ signIn }) => !signIn) ?? [];
    const lines = (
      [
        ['com_own_agents_reconnect_row', expired],
        ['com_own_agents_lost_row', removed],
      ] as const
    ).filter(([, of]) => of.length > 0);
    return (
      <Link
        key={spec.name}
        data-agent={spec.name}
        to={`/agents/${encodeURIComponent(spec.name)}`}
        aria-current={current ? 'page' : undefined}
        className={cn(
          'text-text-primary flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 text-sm font-medium',
          'focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2',
          current ? 'bg-surface-tertiary' : 'hover:bg-surface-hover',
        )}
      >
        <AgentFace spec={spec} className="size-8" />
        <span className="min-w-0">
          <span className="block truncate">{spec.label}</span>
          {lines.map(([line, of]) => (
            <span key={line} className="text-status-warning block truncate text-xs font-normal">
              {localize(line, { services: of.map(({ label }) => label).join(', ') })}
            </span>
          ))}
        </span>
      </Link>
    );
  };
  const groupName = (text: string) => (
    <p className="text-text-secondary flex min-h-8 items-center px-2 text-xs font-semibold">
      {text}
    </p>
  );

  /* No `ul`: the head's stylesheet paints a link inside a list item blue and underlines it. */
  const list = (
    <nav aria-label={localize('com_vera_list_label')} className="flex flex-col gap-0.5">
      {making ? (
        <>
          {groupName(localize('com_own_agents_mine'))}
          {[...first, ...own].map(row)}
          {mine.isError ? (
            <p role="alert" className="text-text-secondary px-2 py-1 text-xs">
              {localize('com_own_agents_list_failed')}
            </p>
          ) : null}
          <Link
            data-agent={NEW}
            to={`/agents/${NEW}`}
            /* Pressed from a new sheet it takes its place: Back leaves the new agent, and does not open the sheet again. */
            replace={adding}
            aria-current={adding ? 'page' : undefined}
            className={cn(
              'text-text-primary flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 text-sm font-medium',
              'focus-visible:outline-text-primary focus-visible:outline focus-visible:outline-2',
              adding ? 'bg-surface-tertiary' : 'hover:bg-surface-hover',
            )}
          >
            <span className="border-border-medium flex size-8 shrink-0 items-center justify-center rounded-full border">
              <Plus aria-hidden="true" className="size-4" />
            </span>
            {localize('com_own_agents_new')}
          </Link>
          {others.length > 0 ? groupName(localize('com_own_agents_others')) : null}
          {others.map(row)}
          {old.length > 0 ? groupName(localize('com_own_agents_old_title')) : null}
          <OldAgents agents={old} />
        </>
      ) : (
        agents.map(row)
      )}
    </nav>
  );

  const teams = <TeamsNearby className="border-border-light mt-3 border-t pt-3" />;

  let sheet: ReactNode = null;
  /* A sheet of one's own fills the column, its trial beside it, and scrolls on its own: its header meets the top. */
  const editing = (adding && !starting) || chosen?.own != null;
  if (starting) {
    /* After a reload the person's id arrives a moment late: the words kept under it are read then. */
    sheet = <NewAgentStart key={user?.id} agents={records} vera={vera.data} />;
  } else if (adding) {
    sheet = from ? <CopyAgentPane key={from} from={from} agents={records} /> : <NewAgentPane />;
  } else if (chosen?.own) {
    const saved = (
      location.state as { saved?: { id: string; dropped: string[]; from?: string } } | null
    )?.saved;
    sheet = (
      <EditAgentPane
        key={chosen.own.id}
        agent={chosen.own}
        justSaved={saved?.id === chosen.own.id ? saved : undefined}
        madeFrom={
          saved?.id === chosen.own.id ? old.find((agent) => agent.id === saved.from) : undefined
        }
      />
    );
  } else if (chosen && chosen.spec === root && vera.data) {
    sheet = <VeraSheet spec={chosen.spec} data={vera.data} />;
  } else if (chosen) {
    sheet = (
      <div className="flex flex-col items-start gap-4" data-testid="agent-sheet">
        <AgentFace spec={chosen.spec} className="size-20" />
        <h2
          data-sheet-heading=""
          tabIndex={-1}
          className="text-xl font-semibold tracking-tight max-md:sr-only"
        >
          {chosen.spec.label}
        </h2>
        {chosen.spec.description ? (
          <p className="text-text-secondary text-sm">{chosen.spec.description}</p>
        ) : null}
        <StartChatButton spec={chosen.spec} />
      </div>
    );
  }

  const onPhoneSheet = phone && (adding || chosen != null);
  let body: ReactNode;
  if (!ready) {
    body = <Loading label={localize('com_ui_loading')} />;
  } else if (phone && editing) {
    body = <div className="flex min-h-0 flex-1">{sheet}</div>;
  } else if (phone) {
    body = sheet ? (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">{sheet}</div>
    ) : (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="p-4">
          {list}
          {teams}
        </div>
      </div>
    );
  } else {
    body = (
      <div className="flex min-h-0 flex-1">
        <div className="border-border-medium w-64 shrink-0 overflow-y-auto border-r p-3">
          {list}
          {teams}
        </div>
        {editing ? (
          <div className="flex min-w-0 flex-1">{sheet}</div>
        ) : (
          <div className="min-w-0 flex-1 overflow-y-auto">
            <div className="max-w-[45rem] px-6 py-6">{sheet}</div>
          </div>
        )}
      </div>
    );
  }

  const phoneTitle = chosen?.spec.label ?? localize('com_own_agents_new');

  return (
    <PageShell
      title={onPhoneSheet ? phoneTitle : localize('com_ui_agents')}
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
      <div ref={page} className="flex min-h-0 flex-1 flex-col">
        {body}
      </div>
    </PageShell>
  );
}
