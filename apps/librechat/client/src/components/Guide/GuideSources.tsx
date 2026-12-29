import { memo } from 'react';
import { useSetAtom } from 'jotai';
import { useSetRecoilState } from 'recoil';
import { BookOpen, ChevronRight } from 'lucide-react';
import type { TMessageContentParts } from 'librechat-data-provider';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import { useShareContext } from '~/Providers/ShareContext';
import { guidePanelPageAtom, guidePanelPressAtom, useOpenGuide } from './state';
import { guidePagesRead } from './sources';
import { useLocalize } from '~/hooks';
import { useGuide } from './api';
import store from '~/store';

function Rows({ ids }: { ids: string[] }) {
  const localize = useLocalize();
  const panel = useOptionalRightPanel();
  const setPanel = useSetRecoilState(store.rightPanel);
  const setPanelPage = useSetAtom(guidePanelPageAtom);
  const countPress = useSetAtom(guidePanelPressAtom);
  const openSheet = useOpenGuide();
  const pages = useGuide().data?.pages ?? [];
  /* A page this person cannot read is not offered. */
  const found = ids.flatMap((id) => pages.filter((page) => page.id === id));
  if (found.length === 0) {
    return null;
  }

  /* Beside the chat where a panel can stand there; over the whole screen on a phone. */
  const open = (id: string, opener: HTMLElement) => {
    if (panel?.mode === 'column') {
      setPanelPage(id);
      countPress((count) => count + 1);
      setPanel('guide');
      return;
    }
    openSheet(id, opener, { full: true });
  };

  return (
    <ul className="my-2 flex max-w-md flex-col gap-2">
      {found.map((page) => (
        <li key={page.id}>
          <button
            type="button"
            data-testid="guide-source"
            onClick={(event) => open(page.id, event.currentTarget)}
            className="border-border-medium bg-presentation hover:bg-surface-hover focus-visible:ring-text-primary flex min-h-13 w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-start focus-visible:ring-2 focus-visible:outline-none"
          >
            <BookOpen aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="text-text-secondary block text-xs">
                {localize('com_guide_source')}
              </span>
              <span className="text-text-primary block text-sm font-medium">{page.title}</span>
            </span>
            <ChevronRight
              aria-hidden="true"
              className="text-text-tertiary size-4 shrink-0 rtl:-scale-x-100"
            />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** TENANT-ONLY. Under an answer that read the guide, the page it read as a row to press. */
function GuideSources({
  content,
  writing,
}: {
  content: Array<TMessageContentParts | undefined> | undefined;
  /** The answer is still being written: the rows wait, so that nothing moves under the text. */
  writing: boolean;
}) {
  /* A shared copy has no place to open a page: no row there. */
  const { isSharedConvo } = useShareContext();
  const ids = writing || isSharedConvo === true ? [] : guidePagesRead(content);
  /* The guide is read only for an answer that used it. */
  return ids.length > 0 ? <Rows ids={ids} /> : null;
}

export default memo(GuideSources);
