/**
 * TENANT-ONLY. What a preview of a Google Drive file shows beside its name (LOR-1585): its thumbnail; a type icon and what it is,
 * whose, when it last changed and its size; a sheet's first rows, a document's outline; and the way into Google. The head read all
 * of it as the signed-in person (`surfaces/drive.ts`), which also keeps only Google's own addresses.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { File, FileSpreadsheet, FileText, Folder, Image, Presentation } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { SurfaceRef } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { formatDay, formatSize } from '~/utils/format';
import { Thumbnail } from './SurfaceImage';
import { cn } from '~/utils';
import { Table } from './vera';

interface Drive {
  /** The head will serve a picture of the file when Google has one. */
  thumbnail?: boolean;
  mimeType?: string;
  owner?: string;
  modified?: string;
  size?: number;
  url?: string;
  table?: { tab: string; rows: string[][] };
  outline?: Array<{ level: number; text: string }>;
}

const INDENT: Record<number, string> = { 2: 'ps-3', 3: 'ps-6' };

const KINDS: Array<[RegExp, LucideIcon, TranslationKeys, TranslationKeys]> = [
  [/\.spreadsheet$/, FileSpreadsheet, 'com_ui_drive_sheet', 'com_ui_drive_open_sheets'],
  [/\.document$/, FileText, 'com_ui_drive_doc', 'com_ui_drive_open_docs'],
  [/\.presentation$/, Presentation, 'com_ui_drive_slides', 'com_ui_drive_open'],
  [/\.folder$/, Folder, 'com_ui_drive_folder', 'com_ui_drive_open'],
  [/^image\//, Image, 'com_ui_drive_image', 'com_ui_drive_open'],
  [/pdf$/, FileText, 'com_ui_drive_pdf', 'com_ui_drive_open'],
];

/** The thumbnail Google keeps of the file, read by the head; nothing when the head offered none or the read finds none. */
export function DriveThumbnail({
  file,
  reference,
  alt,
  className,
}: {
  file: unknown;
  reference: SurfaceRef;
  alt: string;
  className?: string;
}): ReactNode {
  const localize = useLocalize();
  const drive = (file ?? {}) as Drive;
  if (drive.thumbnail !== true) {
    return null;
  }
  const query = new URLSearchParams({ account: reference.account ?? '', file: reference.id });
  return (
    <Thumbnail
      url={`/api/surfaces/drive/thumbnail?${query.toString()}`}
      alt={alt || localize('com_ui_surface_picture')}
      /** A page reads from its top, where its title is; a picture from its middle. */
      className={cn(!drive.mimeType?.startsWith('image/') && 'object-top', className)}
    />
  );
}

export default function DriveDetails({ file }: { file: unknown }): ReactNode {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const drive = (file ?? {}) as Drive;
  const [, Icon, kind, open] = KINDS.find(([type]) => type.test(drive.mimeType ?? '')) ?? [
    /./,
    File,
    'com_ui_drive_file' as TranslationKeys,
    'com_ui_drive_open' as TranslationKeys,
  ];
  const facts = [
    localize(kind),
    drive.owner,
    formatDay(drive.modified, i18n.language),
    drive.size != null ? formatSize(drive.size, i18n.language) : undefined,
  ].filter(Boolean);
  const [header, ...rows] = drive.table?.rows ?? [];
  /** A title alone in the first row is not the width of the sheet. */
  const width = Math.max(0, ...(drive.table?.rows ?? []).map((row) => row.length));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="text-text-secondary flex items-center gap-2 text-xs [overflow-wrap:anywhere]">
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        {facts.join(' · ')}
      </p>
      {header != null && (
        <>
          <p className="text-text-secondary text-xs">{drive.table?.tab}</p>
          <Table
            scope=""
            component={{
              id: '_drive',
              component: 'vera.Table',
              columns: Array.from({ length: width }, (_, at) => ({
                key: String(at),
                label: header[at] ?? '',
              })),
              rows: rows.map((row) => Object.fromEntries(row.map((cell, at) => [at, cell]))),
            }}
          />
        </>
      )}
      {drive.outline != null && (
        <ul className="text-text-primary text-xs">
          {drive.outline.map((heading, at) => (
            <li key={at} className={INDENT[heading.level]}>
              {heading.text}
            </li>
          ))}
        </ul>
      )}
      {drive.url != null && (
        <a
          href={drive.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-text-primary focus-visible:ring-ring-primary self-start rounded-sm text-xs underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
        >
          {localize(open)}
        </a>
      )}
    </div>
  );
}
