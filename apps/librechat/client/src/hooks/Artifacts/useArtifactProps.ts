import { useContext, useMemo } from 'react';
import { ThemeContext } from '@librechat/client';
import { removeNullishValues } from 'librechat-data-provider';
import type { Artifact } from '~/common';
import {
  getKey,
  getProps,
  getTemplate,
  getArtifactFilename,
  normalizeArtifactType,
  getSvgFiles,
  isSvgArtifactType,
  languageForFilename,
  wrapAsFencedCodeBlock,
  TOOL_ARTIFACT_TYPES,
} from '~/utils/artifacts';
import { withOfficeContrast } from '~/utils/officePreview';
import { getMarkdownFiles } from '~/utils/markdown';
import { getMermaidFiles } from '~/utils/mermaid';
import useLocalize from '~/hooks/useLocalize';

export default function useArtifactProps({ artifact }: { artifact: Artifact }) {
  const { resolvedMode, highContrast } = useContext(ThemeContext);
  const isDarkMode = resolvedMode === 'dark';
  const localize = useLocalize();
  const zoomOutLabel = localize('com_ui_zoom_out');
  const zoomInLabel = localize('com_ui_zoom_in');
  const resetViewLabel = localize('com_ui_reset_view');
  const copyCodeLabel = localize('com_ui_copy_code');
  const pictureLabel = localize('com_ui_remote_image', { 0: '{0}' });
  const loadLabel = localize('com_ui_remote_image_load');

  const [fileKey, files] = useMemo(() => {
    const type = normalizeArtifactType(artifact.type ?? '');
    const held = { picture: pictureLabel, load: loadLabel };
    const key = getKey(type, artifact.language);

    if (key.includes('mermaid')) {
      return [
        'diagram.mmd',
        getMermaidFiles(artifact.content ?? '', isDarkMode, highContrast, {
          zoomOut: zoomOutLabel,
          zoomIn: zoomInLabel,
          resetView: resetViewLabel,
          copyCode: copyCodeLabel,
        }),
      ];
    }

    /* CODE bucket: source files render through the same static-markdown
     * pipeline as .md artifacts, but the raw source is wrapped in a
     * fenced code block first so `marked` outputs
     * `<pre><code class="language-<lang>">…</code></pre>` instead of
     * paragraph text. The language hint is computed once at artifact
     * construction (`fileToArtifact` writes it to `artifact.language`)
     * so the MIME fallback fires for extensionless-filename + useful-
     * MIME inputs. Title-derived fallback covers older callers that
     * didn't set `language`. */
    if (type === TOOL_ARTIFACT_TYPES.CODE) {
      const lang = artifact.language ?? languageForFilename(artifact.title);
      const wrapped = wrapAsFencedCodeBlock(artifact.content ?? '', lang);
      return ['content.md', getMarkdownFiles(wrapped, isDarkMode, highContrast, held)];
    }

    if (type === TOOL_ARTIFACT_TYPES.MARKDOWN || type === TOOL_ARTIFACT_TYPES.PLAIN_TEXT) {
      return [
        'content.md',
        getMarkdownFiles(artifact.content ?? '', isDarkMode, highContrast, held),
      ];
    }

    /* Office preview buckets (DOCX/SPREADSHEET/PRESENTATION): the backend
     * already produced a complete sanitized HTML document via
     * `bufferToOfficeHtml` and shipped it as `attachment.text`. Hand it
     * to the Sandpack `static` template's `index.html` slot directly —
     * no wrapping, no transformation, no client-side parsing libs. The
     * contrast override is injected client-side because the document is
     * generated server-side with no knowledge of the viewer's appearance
     * mode. The empty-text gate in `detectArtifactTypeFromFile` guarantees we
     * never reach this branch with an empty content payload. */
    if (
      type === TOOL_ARTIFACT_TYPES.DOCX ||
      type === TOOL_ARTIFACT_TYPES.SPREADSHEET ||
      type === TOOL_ARTIFACT_TYPES.PRESENTATION
    ) {
      const content = artifact.content ?? '';
      return [
        'index.html',
        { 'index.html': highContrast ? withOfficeContrast(content, isDarkMode) : content },
      ];
    }

    if (isSvgArtifactType(type)) {
      return [getArtifactFilename(type), getSvgFiles(artifact.content ?? '')];
    }

    const fileKey = getArtifactFilename(type, artifact.language);
    const files = removeNullishValues({
      [fileKey]: artifact.content,
    });
    return [fileKey, files];
  }, [
    artifact.type,
    artifact.content,
    artifact.language,
    artifact.title,
    isDarkMode,
    highContrast,
    zoomOutLabel,
    zoomInLabel,
    resetViewLabel,
    copyCodeLabel,
    pictureLabel,
    loadLabel,
  ]);

  const template = useMemo(
    () => getTemplate(artifact.type ?? '', artifact.language),
    [artifact.type, artifact.language],
  );

  const sharedProps = useMemo(() => getProps(artifact.type ?? ''), [artifact.type]);

  /* SVG previews render a *derived* `index.html`, not the edited file itself,
   * so swapping `fileKey` alone would leave the preview on the original
   * source while the code tab shows the new one. Consumers that hold editor
   * text rebuild the whole set through this instead. */
  const deriveFiles = useMemo(
    () => (isSvgArtifactType(artifact.type ?? '') ? getSvgFiles : undefined),
    [artifact.type],
  );

  return {
    files,
    fileKey,
    template,
    sharedProps,
    deriveFiles,
  };
}
