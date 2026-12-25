/**
 * TENANT-ONLY. A row of what waits, opened on a phone: a sheet from the bottom with who and when, the whole of it, its answers as
 * full-width buttons at the thumb, and where it stands among the others. It closes by its cross, the scrim, Escape, the back button
 * and a swipe down, and stays above the phone's keyboard.
 */
import { useEffect, useRef } from 'react';
import type { TouchEvent } from 'react';
import { X } from 'lucide-react';
import { Button, OGDialog, OGDialogClose, OGDialogContent, OGDialogTitle } from '@librechat/client';
import type { InitiativeRow } from './types';
import { useLocalize } from '~/hooks';
import Row from './Row';

/** How far a finger pulls the sheet down before it closes. */
export const SWIPE_CLOSE_PX = 80;

export interface RowSheetProps {
  row: InitiativeRow;
  /** Its place among the rows the sheet goes through, from 0, and how many they are. */
  position: number;
  total: number;
  onNext: () => void;
  onClose: () => void;
  /** It said what became of it: the list takes the next one. */
  onSettled: () => void;
  onAnswered: (said: string) => void;
  /** The keyboard goes back to the list. */
  onReturnFocus: () => void;
  /** The row took the sheet by itself. */
  arrived: boolean;
  /** A press went somewhere else. */
  onLeave: () => void;
}

export default function RowSheet({
  row,
  position,
  total,
  onNext,
  onClose,
  onSettled,
  onAnswered,
  onReturnFocus,
  arrived,
  onLeave,
}: RowSheetProps) {
  const localize = useLocalize();
  const sheet = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  /** Where a pull that may close the sheet started. */
  const pull = useRef<number | null>(null);

  /* The button that moved it went with the row before: the new title takes the focus, and is read. */
  useEffect(() => {
    title.current?.focus();
  }, [row.id]);

  const onTouchStart = (event: TouchEvent) => {
    const target = event.target as HTMLElement;
    const scrolled = sheet.current?.querySelector('[data-sheet-scroll]')?.scrollTop ?? 0;
    pull.current =
      scrolled > 0 || target.closest('input, textarea') != null ? null : event.touches[0].clientY;
  };
  const pulled = (y: number) => (pull.current == null ? 0 : Math.max(0, y - pull.current));
  const onTouchMove = (event: TouchEvent) => {
    sheet.current?.style.setProperty('--sheet-pull', `${pulled(event.touches[0].clientY)}px`);
  };
  const onTouchEnd = (event: TouchEvent) => {
    const far = pulled(event.changedTouches[0].clientY) > SWIPE_CLOSE_PX;
    pull.current = null;
    sheet.current?.style.removeProperty('--sheet-pull');
    if (far) {
      onClose();
    }
  };

  return (
    <OGDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <OGDialogContent
        ref={sheet}
        bare
        showCloseButton={false}
        aria-describedby={undefined}
        data-testid="row-sheet"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        /* The title takes the focus, not a button: nothing is one press away by accident. */
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          title.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onReturnFocus();
        }}
        className="inset-x-0 bottom-[calc(100%-var(--app-top,0px)-var(--app-height,100%))] mx-auto flex max-h-[calc(var(--app-height,100dvh)*0.92)] w-full max-w-2xl translate-y-(--sheet-pull,0px) flex-col"
      >
        {/* The surface is the sheet's own: the dialog gives the scrim, the focus and the ways out. */}
        <div className="border-border-light bg-surface-dialog animate-in slide-in-from-bottom flex min-h-0 flex-col rounded-t-2xl border-t text-left duration-200 motion-reduce:animate-none">
          <div className="flex shrink-0 items-center gap-2 ps-4 pe-2 pt-2">
            <p className="text-text-secondary min-w-0 flex-1 truncate text-xs">
              {[row.voice, row.note].filter(Boolean).join(' · ')}
            </p>
            <OGDialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={localize('com_ui_close')}
              >
                <X aria-hidden="true" className="size-5" />
              </Button>
            </OGDialogClose>
          </div>
          <Row
            key={row.id}
            row={row}
            layout="sheet"
            open
            onOpenChange={() => {}}
            onSettled={onSettled}
            onAnswered={onAnswered}
            arrived={arrived}
            onLeave={onLeave}
            heading={
              <OGDialogTitle ref={title} tabIndex={-1} className="mb-2">
                <span className="block leading-7 [overflow-wrap:anywhere]">{row.title}</span>
              </OGDialogTitle>
            }
            footer={
              total > 1 && (
                <div className="mt-1 flex items-center justify-between gap-2">
                  <span className="text-text-secondary text-sm">
                    {localize('com_ui_row_position', { 0: position + 1, 1: total })}
                  </span>
                  <Button type="button" variant="ghost" className="min-h-11" onClick={onNext}>
                    {localize('com_ui_row_next')}
                  </Button>
                </div>
              )
            }
          />
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
