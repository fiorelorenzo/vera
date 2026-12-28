/**
 * TENANT-ONLY. A project just made opens on one question in place of its empty pages: the answer starts a chat of the project,
 * where the voice writes the first brief (docs/develop/servers/projects.md, "The first brief"). Under it, what can be added
 * today, and only what this person has.
 */
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ResourceType } from 'librechat-data-provider';
import { useGetResourcePermissionsQuery } from 'librechat-data-provider/react-query';
import { ArrowUp, FolderGit2, Link2, MessageSquare, Plus, Upload } from 'lucide-react';
import TextareaAutosize from 'react-textarea-autosize';
import { Button, Spinner } from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import {
  useActiveJobs,
  useArmFirstBrief,
  useGetStartupConfig,
  useProjectWorkQuery,
  useProjectPagesQuery,
  useVeraQuery,
} from '~/data-provider';
import { readFirstBrief, sendFirstBrief } from './firstSteps';
import useVeraFace from '~/components/MyAgents/useVeraFace';
import LinkWorkDialog from './Pages/LinkWorkDialog';
import ProjectChatPicker from './ProjectChatPicker';
import ProjectResources from './ProjectResources';
import useAskInProject from '~/hooks/useAskInProject';
import { usePagePhone } from '~/components/PageShell';
import { Face } from '~/components/Face';
import { useLocalize } from '~/hooks';

const addClass = 'min-h-9 max-md:min-h-11';

export default function ProjectFirstQuestion({
  project,
  onLinkCode,
  onInstructions,
  onAside,
}: {
  project: Pick<TChatProject, '_id' | 'fileCount'>;
  /** Opens the repository dialog; absent where this person cannot link one. */
  onLinkCode?: () => void;
  /** The instructions' dialog, whose entry in the pages' tree this question stands over. */
  onInstructions: () => void;
  onAside: () => void;
}) {
  const projectId = project._id;
  const localize = useLocalize();
  const phone = usePagePhone();
  const queryClient = useQueryClient();
  const ask = useAskInProject();
  const vera = useVeraQuery(true);
  const { faceStyle, look } = useVeraFace(vera.data);
  const { data: startupConfig } = useGetStartupConfig();
  const [sent] = useState(() => readFirstBrief(projectId));
  const [text, setText] = useState(sent?.text ?? '');
  const [showFiles, setShowFiles] = useState((project.fileCount ?? 0) > 0);
  const [pickingChat, setPickingChat] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const firstExtra = useRef<HTMLButtonElement>(null);
  const [trackerServer, setTrackerServer] = useState<string | null>(null);
  const work = useProjectWorkQuery(projectId);
  const pages = useProjectPagesQuery(projectId);
  const { data: grants } = useGetResourcePermissionsQuery(ResourceType.PROJECT, projectId, {
    retry: false,
  });

  /* Where the turn the words started stands. */
  const chatId = sent?.conversationId;
  const jobs = useActiveJobs(chatId != null);
  const waiting = chatId != null && (jobs.data?.waitingJobIds?.includes(chatId) ?? false);
  const running =
    chatId != null && (jobs.data == null || jobs.data.activeJobIds.includes(chatId) || waiting);
  /* Once it is over the pages are read again, and only then is it said that nothing was written. */
  const over = chatId != null && !running;
  const [checked, setChecked] = useState(false);
  const checking = useRef(false);
  useEffect(() => {
    if (!over || checking.current) {
      return;
    }
    checking.current = true;
    void pages.refetch().then(() => setChecked(true));
  }, [over, pages]);
  useEffect(() => {
    if (chatId != null) {
      void queryClient.invalidateQueries(['tenantProjectPages', projectId]);
    }
  }, [chatId, projectId, queryClient]);

  const writing = chatId != null && (running || !checked);

  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const arm = useArmFirstBrief(projectId);
  const submit = async () => {
    const words = text.trim();
    if (!words || arm.isLoading) {
      return;
    }
    /* Armed before the chat starts. Unarmed, the voice proposes the brief instead: the words are sent either way. */
    await arm
      .mutateAsync(words)
      .catch((error) => console.error('Error arming the first brief:', error));
    /* Whoever left the question meanwhile is not taken to a chat. */
    if (!here.current) {
      return;
    }
    sendFirstBrief(projectId, words, (grants?.principals.length ?? 0) > 0);
    ask(projectId, words);
  };

  const face = look ? (
    <Face still look={look} faceStyle={faceStyle} className="size-12 shrink-0" />
  ) : null;

  if (writing) {
    return (
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-3 py-4" role="status">
        <div className="flex items-center gap-3">
          {face}
          <h2 className="text-text-primary flex items-center gap-2 text-lg font-semibold">
            <Spinner className="size-4" />
            {localize('com_ui_project_first_writing')}
          </h2>
        </div>
        {waiting ? (
          <p className="text-text-primary text-sm">{localize('com_ui_project_first_waiting')}</p>
        ) : null}
        <Link
          className="text-text-primary inline-flex min-h-11 items-center text-sm underline"
          to={`/c/${chatId}`}
        >
          {localize('com_ui_project_first_open_chat')}
        </Link>
      </div>
    );
  }

  const connectors = work.data?.connectors ?? [];
  const extra = [
    ...connectors.map((connector) => ({
      key: connector.server,
      label: connector.title,
      icon: Link2,
      onClick: () => setTrackerServer(connector.server),
    })),
    ...(onLinkCode
      ? [
          {
            key: 'code',
            label: localize('com_ui_project_first_repository'),
            icon: FolderGit2,
            onClick: onLinkCode,
          },
        ]
      : []),
  ];
  /* The pressed button goes: the focus goes on to the first of what it showed. */
  const showRest = () => {
    flushSync(() => setShowMore(true));
    firstExtra.current?.focus();
  };
  /* A phone shows the two everyone has, and the rest one press away. */
  const folded = phone && !showMore && extra.length > 1;

  return (
    <section
      aria-labelledby="project-first-heading"
      className="mx-auto flex w-full max-w-2xl flex-col gap-5 py-4"
    >
      <div className="flex items-start gap-3">
        {face}
        <div className="min-w-0">
          <h2 id="project-first-heading" className="text-text-primary text-lg font-semibold">
            {localize('com_ui_project_first_title')}
          </h2>
          <p className="text-text-secondary text-sm">{localize('com_ui_project_first_hint')}</p>
        </div>
      </div>
      {chatId != null ? (
        <p role="alert" className="text-text-primary text-sm">
          {localize('com_ui_project_first_failed')}{' '}
          <Link className="underline" to={`/c/${chatId}`}>
            {localize('com_ui_project_first_open_chat')}
          </Link>
        </p>
      ) : null}
      <form
        className="border-border-medium bg-surface-primary focus-within:ring-ring-primary flex items-end gap-2 rounded-2xl border p-2 focus-within:ring-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextareaAutosize
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          aria-label={localize('com_ui_project_first_title')}
          placeholder={localize('com_ui_project_first_placeholder')}
          minRows={2}
          maxRows={8}
          className="text-text-primary min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-base outline-none"
        />
        <Button
          type="submit"
          size="icon"
          className="size-9 shrink-0 max-md:size-11"
          disabled={!text.trim() || arm.isLoading}
          aria-label={localize('com_nav_send_message')}
        >
          <ArrowUp className="size-4" aria-hidden="true" />
        </Button>
      </form>
      <div className="flex flex-col gap-2">
        <h3 className="text-text-primary text-sm font-medium">
          {localize('com_ui_project_first_add')}
        </h3>
        <div className="flex flex-wrap gap-2">
          {startupConfig?.ragEnabled === true ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={addClass}
              aria-expanded={showFiles}
              onClick={() => setShowFiles((shown) => !shown)}
            >
              <Upload className="size-4" aria-hidden="true" />
              {localize('com_ui_project_first_file')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={addClass}
            onClick={() => setPickingChat(true)}
          >
            <MessageSquare className="size-4" aria-hidden="true" />
            {localize('com_ui_project_first_chat')}
          </Button>
          {folded ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={addClass}
              onClick={showRest}
            >
              <Plus className="size-4" aria-hidden="true" />
              {localize('com_ui_project_first_more')}
            </Button>
          ) : (
            extra.map(({ key, label, icon: Icon, onClick }, index) => (
              <Button
                key={key}
                ref={index === 0 ? firstExtra : undefined}
                type="button"
                variant="outline"
                size="sm"
                className={addClass}
                onClick={onClick}
              >
                <Icon className="size-4" aria-hidden="true" />
                {label}
              </Button>
            ))
          )}
        </div>
      </div>
      {showFiles ? (
        <div className="h-72 shrink-0">
          <ProjectResources project={project} />
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="ghost" size="sm" className={addClass} onClick={onAside}>
          {localize('com_ui_project_first_aside')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={addClass}
          onClick={onInstructions}
        >
          {localize('com_ui_project_instructions')}
        </Button>
      </div>
      {pickingChat ? (
        <ProjectChatPicker projectId={projectId} onClose={() => setPickingChat(false)} />
      ) : null}
      {trackerServer != null ? (
        <LinkWorkDialog
          projectId={projectId}
          connectors={connectors}
          initialServer={trackerServer}
          open
          onOpenChange={(open) => !open && setTrackerServer(null)}
        />
      ) : null}
    </section>
  );
}
