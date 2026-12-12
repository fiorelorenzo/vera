import { useRef, useState } from 'react';
import { Button, Textarea } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { stageFile, stageImage } from './ops';
import type { Staged } from './ops';
import { useSettingsFile } from './useTenantSettings';

type Update = (updater: (staged: Staged) => Staged) => void;

/** A markdown file of the tenant (a voice's prompt, a legal page) as a text area over the file itself. */
export function TextFileEditor({
  file,
  title,
  staged,
  canWrite,
  onFile,
}: {
  file: string;
  title: string;
  staged: Staged;
  canWrite: boolean;
  onFile: Update;
}) {
  const localize = useLocalize();
  const { data, isLoading } = useSettingsFile(file);
  if (isLoading || !data) {
    return <p className="text-text-secondary text-sm">{localize('com_tenant_settings_loading')}</p>;
  }
  const text = staged.files[file] ?? data.content;
  return (
    <div className="flex flex-col gap-1.5 py-3">
      <label htmlFor={`file-${file}`} className="text-sm font-medium">
        {title}
      </label>
      <Textarea
        id={`file-${file}`}
        rows={12}
        className="border-border-medium bg-surface-secondary rounded-lg border font-mono text-sm"
        value={text}
        disabled={!canWrite}
        onChange={(e) => onFile((s) => stageFile(s, data.content, file, e.target.value))}
      />
      <span className="text-text-secondary text-xs">
        {localize('com_tenant_settings_chars', { count: text.length })}
      </span>
    </div>
  );
}

/**
 * What a picture for a voice or the brand may be. SVG is accepted: a client's logo usually comes as one, it stays sharp at every size,
 * and it is only ever shown through an `<img>` (which cannot run a script) and drawn by the avatar pipeline, never put into the page.
 * The service checks every rule again, by the file's own bytes.
 */
export const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};
export const MAX_IMAGE_BYTES = 1024 * 1024;
/** Pixels on the shortest and the longest side of a PNG, JPEG or WebP (`src/services/settings/image-size.mjs`). */
export const MIN_IMAGE_SIDE = 64;
export const MAX_IMAGE_SIDE = 4096;

export type ImageProblem =
  | 'type'
  | 'size'
  | 'small'
  | 'large'
  | 'unreadable'
  | 'viewbox'
  | 'unsafe';

/** Why an image is refused before it is sent, from its type and size alone, or `null`. */
export function imageProblem(file: { type: string; size: number }): 'type' | 'size' | null {
  if (!IMAGE_TYPES[file.type]) return 'type';
  return file.size > MAX_IMAGE_BYTES ? 'size' : null;
}

/** Why a PNG, JPEG or WebP of this size is refused, or `null`. */
export function dimensionProblem(width: number, height: number): 'small' | 'large' | null {
  if (width < MIN_IMAGE_SIDE || height < MIN_IMAGE_SIDE) return 'small';
  return width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE ? 'large' : null;
}

// The service's own rules for an SVG (`src/services/settings/changes.mjs`): a drawing, with its size, and nothing that runs or reaches out.
const SVG_UNSAFE =
  /<script|<foreignObject|javascript:|\son[a-z]+\s*=|(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|data:)|<!ENTITY|<iframe/i;
const SVG_VIEWBOX = /viewBox\s*=\s*["']\s*[-\d.]+[ ,]+[-\d.]+[ ,]+([-\d.]+)[ ,]+([-\d.]+)\s*["']/;

/** Why an SVG's text is refused, or `null`. */
export function svgProblem(text: string): 'unreadable' | 'unsafe' | 'viewbox' | null {
  if (!/<svg[\s>]/i.test(text)) return 'unreadable';
  if (SVG_UNSAFE.test(text)) return 'unsafe';
  const box = SVG_VIEWBOX.exec(text);
  return box && Number(box[1]) > 0 && Number(box[2]) > 0 ? null : 'viewbox';
}

const PROBLEM_TEXT: Record<ImageProblem, TranslationKeys> = {
  type: 'com_tenant_settings_image_type',
  size: 'com_tenant_settings_image_size',
  small: 'com_tenant_settings_image_small',
  large: 'com_tenant_settings_image_large',
  unreadable: 'com_tenant_settings_image_unreadable',
  viewbox: 'com_tenant_settings_image_viewbox',
  unsafe: 'com_tenant_settings_image_unsafe',
};

const readAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const sizeOf = (dataUrl: string) =>
  new Promise<{ width: number; height: number } | null>((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });

/** What is wrong with the picture itself, once read: its pixels (PNG, JPEG, WebP) or its text (SVG), or `null`. */
async function inspect(type: string, dataUrl: string): Promise<ImageProblem | null> {
  if (type === 'image/svg+xml') {
    try {
      const bytes = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), (c) =>
        c.charCodeAt(0),
      );
      return svgProblem(new TextDecoder().decode(bytes));
    } catch {
      return 'unreadable';
    }
  }
  const size = await sizeOf(dataUrl);
  return size === null ? 'unreadable' : dimensionProblem(size.width, size.height);
}

/**
 * Choose a picture for a voice (or the brand mark): its type, size in bytes and in pixels, and, for an SVG, its text are checked
 * here, in words, and it is kept as base64 until the person saves. The picture is not sent before that.
 */
export function ImagePicker({
  folder,
  name,
  disabled,
  label,
  onPicked,
}: {
  folder: string;
  name: string;
  disabled?: boolean;
  /** The button's words; "Choose an image" when none. */
  label?: string;
  onPicked: (path: string, image: { base64: string; dataUrl: string }) => void;
}) {
  const localize = useLocalize();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<ImageProblem | null>(null);

  const choose = async (file: File | undefined) => {
    if (!file) return;
    const refused = imageProblem(file);
    setProblem(refused);
    if (refused) return;
    const dataUrl = await readAsDataUrl(file).catch(() => null);
    const found = dataUrl === null ? 'unreadable' : await inspect(file.type, dataUrl);
    setProblem(found);
    if (found || dataUrl === null) return;
    onPicked(`${folder}/${name}.${IMAGE_TYPES[file.type]}`, {
      base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
      dataUrl,
    });
  };

  return (
    <div className="flex flex-col gap-1.5">
      <input
        ref={input}
        type="file"
        accept={Object.keys(IMAGE_TYPES).join(',')}
        className="sr-only"
        tabIndex={-1}
        aria-label={label ?? localize('com_tenant_settings_image_choose')}
        disabled={disabled}
        onChange={(e) => {
          void choose(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <Button
        variant="outline"
        className="min-h-11 w-fit"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        {label ?? localize('com_tenant_settings_image_choose')}
      </Button>
      {problem ? (
        <p role="alert" className="text-status-error text-sm">
          {localize(PROBLEM_TEXT[problem])}
        </p>
      ) : null}
    </div>
  );
}

export { stageImage };
