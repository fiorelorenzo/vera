import React from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { fireEvent, render } from '@testing-library/react';
import type { SandpackPreviewRef } from '@codesandbox/sandpack-react/unstyled';
import type { Artifact } from '~/common';
import SandboxArtifactTabs from './SandboxArtifactTabs';

interface PreviewProps {
  files: Record<string, string>;
  fileKey: string;
  currentCode?: string;
}

const mockPreview = jest.fn((_props: PreviewProps) => null);
let mockCurrentCode: string | undefined;
let mockCodeArtifactId: string | undefined;

jest.mock('./ArtifactCodeEditor', () => ({
  ArtifactCodeEditor: () => null,
}));

jest.mock('./ArtifactPreview', () => ({
  ArtifactPreview: (props: PreviewProps) => mockPreview(props),
}));

jest.mock('~/Providers/EditorContext', () => ({
  useArtifactCode: (artifactId: string) =>
    mockCodeArtifactId === artifactId ? mockCurrentCode : undefined,
}));

jest.mock('~/Providers', () => ({
  useShareContext: () => ({ shareId: undefined }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: {} }),
  useGetSharedStartupConfig: () => ({ data: {} }),
}));

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string) => key,
}));

const drawn = () =>
  decodeURIComponent(lastFiles()['index.html'].match(/<img[^>]*src="[^,"]*,([^"]*)"/)?.[1] ?? '');

const previewRef = {
  current: Object.create(null) as SandpackPreviewRef,
} as React.MutableRefObject<SandpackPreviewRef>;

const original =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
const edited =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';

const svgArtifact: Artifact = {
  id: 'svg-artifact-1',
  type: 'image/svg+xml',
  title: 'Chart',
  content: original,
  lastUpdateTime: 1,
};

function renderTabs(artifact: Artifact = svgArtifact) {
  return render(
    <Tabs.Root value="preview">
      <SandboxArtifactTabs artifact={artifact} previewRef={previewRef} />
    </Tabs.Root>,
  );
}

function lastFiles(): Record<string, string> {
  return mockPreview.mock.calls.at(-1)?.[0].files ?? {};
}

describe('SandboxArtifactTabs SVG preview', () => {
  beforeEach(() => {
    mockCurrentCode = undefined;
    mockCodeArtifactId = undefined;
    mockPreview.mockClear();
  });

  /** An SVG preview renders a derived `index.html`, so an edit that only
   * replaced `index.svg` left the preview showing the original drawing. */
  it('rebuilds the preview shell from the edited source', () => {
    const { rerender } = renderTabs();
    expect(drawn()).toBe(original);

    /* Editor text belongs to the preview only once it was typed against the
     * artifact on screen, so it lands on a later render, not on mount. */
    mockCurrentCode = edited;
    mockCodeArtifactId = svgArtifact.id;
    rerender(
      <Tabs.Root value="preview">
        <SandboxArtifactTabs artifact={svgArtifact} previewRef={previewRef} />
      </Tabs.Root>,
    );

    const files = lastFiles();
    expect(files['index.svg']).toBe(edited);
    expect(drawn()).toBe(edited);
  });

  it('keeps the artifact source when the editor is emptied', () => {
    const { rerender } = renderTabs();

    mockCurrentCode = '';
    mockCodeArtifactId = svgArtifact.id;
    rerender(
      <Tabs.Root value="preview">
        <SandboxArtifactTabs artifact={svgArtifact} previewRef={previewRef} />
      </Tabs.Root>,
    );

    expect(drawn()).toBe(original);
  });

  it('runs a model’s page only on a press, and asks again when its content changes', () => {
    const page: Artifact = {
      id: 'html-artifact-1',
      type: 'text/html',
      title: 'Page',
      content: '<p>original</p>',
      index: 0,
      lastUpdateTime: 1,
    };
    const { rerender, getByRole, queryByRole } = renderTabs(page);
    expect(mockPreview).not.toHaveBeenCalled();

    fireEvent.click(getByRole('button', { name: 'com_ui_run_page' }));
    expect(lastFiles()['index.html']).toBe('<p>original</p>');

    mockCurrentCode = '<p>edited</p>';
    mockCodeArtifactId = page.id;
    mockPreview.mockClear();
    rerender(
      <Tabs.Root value="preview">
        <SandboxArtifactTabs artifact={page} previewRef={previewRef} />
      </Tabs.Root>,
    );
    expect(mockPreview).not.toHaveBeenCalled();
    expect(queryByRole('button', { name: 'com_ui_run_page' })).toBeInTheDocument();
  });

  it.each<[string, Partial<Artifact>]>([
    ['a React component', { type: 'application/vnd.react', index: 0 }],
    ['a file a tool wrote', { type: 'text/html' }],
    [
      'a message claiming to be an Office preview',
      { type: 'application/vnd.librechat.docx-preview', index: 0 },
    ],
  ])('holds %s', (_name, held) => {
    renderTabs({ ...svgArtifact, id: _name, content: `<p>${_name}</p>`, ...held });
    expect(mockPreview).not.toHaveBeenCalled();
  });

  it('shows an Office preview the server made from a file at once', () => {
    renderTabs({
      ...svgArtifact,
      type: 'application/vnd.librechat.docx-preview',
      content: '<p>x</p>',
    });
    expect(mockPreview).toHaveBeenCalled();
  });
});
