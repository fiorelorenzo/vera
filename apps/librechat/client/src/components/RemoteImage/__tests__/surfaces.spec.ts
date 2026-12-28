/**
 * One component decides what a model's text may make the page request (`../SafeImage`). This reads the sources of the
 * client and its two packages and fails for a new place that draws a picture, markdown or HTML: route it through the
 * component, or list it here with the reason its pictures are not a model's.
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

const ROOT = join(__dirname, '../../../../..');
const SOURCES = ['client/src', 'packages/client/src', 'packages/chat/src'];

/** What makes the browser request a picture or a page. */
const DRAWS =
  /<img\b|<image\s|<video\b|<source\s|<object\s+data|<embed\s|<iframe\b|<link\s|<Sandpack(?:Preview)?\b|new Image\(|createElement(?:NS)?\([^)]*['"](?:img|image|iframe|link)['"]|\.src\s*=(?!=)|\burl\(\s*["']?(?:\$\{|(?:https?:)?\/\/)|\bposter=|\bbackgroundImage\b/g;
/** The drawers below that draw whatever address they are handed: every caller is listed too. */
const CALLS = /<(?:Image|Avatar|DialogImage)(?![.\w])/g;
/** What turns text into markup. */
const RENDERS =
  /<ReactMarkdown\b|<Streamdown\b|dangerouslySetInnerHTML=|\.innerHTML\s*=(?!\s*'')|\bmarked\.(?:parse|use)\(/g;

const ADMIN = "a picture from the installation's settings";
const CATALOG = "an icon, logo or avatar from a server's catalog or a person's own record";
const PACKAGED = 'a file shipped with the client';
const SESSION = 'bytes read from the head with the session, held as an object or data address';
const PERSON_PAGE = 'a published page the person opens by their own press';
const OWN = "the person's or the turn's own stored file, never an address out of text";
const LOCAL = 'measures or exports bytes the page already holds';

/** Every place that draws a picture, with how many times and why it needs no press. */
const DRAWN: Readonly<Record<string, readonly [number, string]>> = {
  'client/src/components/RemoteImage/SafeImage.tsx': [1, 'the component that decides'],
  'client/src/components/Auth/AuthLayout.tsx': [1, ADMIN],
  'client/src/components/Auth/Login.tsx': [1, ADMIN],
  'client/src/components/Auth/SocialLoginRender.tsx': [2, ADMIN],
  'client/src/components/Channels/Link.tsx': [1, PACKAGED],
  'client/src/components/Channels/Links.tsx': [1, PACKAGED],
  'client/src/components/Chat/BrowserPanel/BrowserPanelBody.tsx': [5, SESSION],
  'client/src/components/Chat/BrowserPanel/BrowserStrip.tsx': [1, SESSION],
  'client/src/components/Chat/BrowserPanel/ScreenView.tsx': [1, SESSION],
  'client/src/components/Chat/Input/Composer/Files.tsx': [3, OWN],
  'client/src/components/Chat/Menus/Endpoints/components/EndpointModelItem.tsx': [1, CATALOG],
  'client/src/components/Chat/Menus/Endpoints/utils.ts': [1, CATALOG],
  'client/src/components/Chat/Messages/Content/Image.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/ToolResultCards/BrowserSessionCard.tsx': [
    1,
    SESSION,
  ],
  'client/src/components/Chat/Messages/Send/GroupHeader.tsx': [1, CATALOG],
  'client/src/components/Chat/Surface/SurfaceImage.tsx': [
    1,
    "the head's own path or bytes the head fetched: a remote address is asked from the head, on a press or the person's standing choice",
  ],
  'client/src/components/Endpoints/ConvoIcon.tsx': [3, CATALOG],
  'client/src/components/Endpoints/Icon.tsx': [1, CATALOG],
  'client/src/components/Endpoints/MessageEndpointIcon.tsx': [3, CATALOG],
  'client/src/components/Endpoints/MinimalIcon.tsx': [1, CATALOG],
  'client/src/components/Endpoints/ResolvedProviderIcon.tsx': [1, CATALOG],
  'client/src/components/Endpoints/URLIcon.tsx': [1, CATALOG],
  'client/src/components/Guide/GuideText.tsx': [
    1,
    "a picture of the product's own guide: only its file name is read, and the head's path is put before it",
  ],
  'client/src/components/Logo/Logo.tsx': [1, SESSION],
  'client/src/components/MCP/McpOAuthDialog.tsx': [1, CATALOG],
  'client/src/components/Messages/Content/Mermaid/Mermaid.tsx': [2, LOCAL],
  'client/src/components/Messages/Content/Mermaid/MermaidDialog.tsx': [1, LOCAL],
  'client/src/components/MyAgents/AgentFace.tsx': [1, CATALOG],
  'client/src/components/OAuth/Shell.tsx': [1, PACKAGED],
  'client/src/components/Outside/ConsentScreen.tsx': [1, PACKAGED],
  'client/src/components/PublishedArtifacts/ArtifactThumb.tsx': [1, SESSION],
  'client/src/components/PublishedArtifacts/ArtifactUnavailable.tsx': [1, PACKAGED],
  'client/src/components/Sharing/PrincipalAvatar.tsx': [1, CATALOG],
  'client/src/components/SidePanel/Agents/ChannelDetails.tsx': [1, PACKAGED],
  'client/src/components/SidePanel/Agents/Channels.tsx': [1, PACKAGED],
  'client/src/components/SidePanel/Agents/ChannelsDialog.tsx': [1, PACKAGED],
  'client/src/components/SidePanel/Agents/Images.tsx': [1, OWN],
  'client/src/components/SidePanel/Agents/Tools/ItemDialog/ItemDialogHeader.tsx': [1, CATALOG],
  'client/src/components/SidePanel/Agents/Tools/ToolCard.tsx': [1, CATALOG],
  'client/src/components/SidePanel/Agents/Tools/ToolRow.tsx': [1, CATALOG],
  'client/src/components/SidePanel/Builder/Images.tsx': [1, OWN],
  'client/src/components/Skills/display/SkillFileViewer.tsx': [1, "a skill's own file on the head"],
  'client/src/components/Skills/tree/SkillFilePreview.tsx': [1, "a skill's own file on the head"],
  'client/src/components/TenantSettings/Editors.tsx': [3, LOCAL],
  'client/src/components/TenantSettings/PersonMark.tsx': [1, CATALOG],
  'client/src/components/TenantSettings/VoiceAvatar.tsx': [1, SESSION],
  'client/src/components/TenantSettings/linked/LinkSteps.tsx': [1, SESSION],
  'client/src/components/Tools/ToolItem.tsx': [1, CATALOG],
  'client/src/components/Web/SourceHovercard.tsx': [
    1,
    "a site's icon from one fixed service, for the domain of a search result, never for an address out of the answer's text",
  ],
  'client/src/components/WorkspaceFiles/FilePreview.tsx': [2, SESSION],
  'client/src/components/ui/CustomIcon.tsx': [3, CATALOG],
  'client/src/hooks/Conversations/useUnseenBadge.ts': [2, PACKAGED],
  'client/src/hooks/Endpoint/useEndpoints.ts': [1, CATALOG],
  'client/src/hooks/Files/useFileHandling.ts': [2, LOCAL],
  'client/src/hooks/Input/usePaletteEntries.tsx': [1, CATALOG],
  'client/src/utils/agents.tsx': [1, CATALOG],
  'client/src/utils/diagram/export.ts': [2, LOCAL],
  'client/src/utils/imageResize.ts': [2, LOCAL],
  'client/src/utils/markdown.ts': [
    2,
    "the preview document's own picture, drawn only on a press: it holds a remote one itself",
  ],
  'client/src/utils/richtext.ts': [1, 'writes the clipboard, never the page'],
  'client/src/utils/svg.ts': [2, LOCAL],
  'packages/chat/src/components/composer/Palette.tsx': [1, CATALOG],
  'packages/chat/src/components/composer/files/ImagePreview.tsx': [2, OWN],
  'packages/chat/src/components/parts/DialogImage.tsx': [1, OWN],
  'packages/client/src/components/Avatar.tsx': [1, CATALOG],
  'packages/client/src/components/SegmentedMeter.tsx': [1, 'a gradient of tokens, no address'],
  'client/src/App.jsx': [1, PACKAGED],
  'client/src/components/Artifacts/ArtifactPreview.tsx': [
    1,
    'a page the head writes around the text; a model’s own page waits for a press (`SandboxArtifactTabs`)',
  ],
  'client/src/components/Artifacts/undockedWindow.ts': [1, 'copies the head’s own style sheets'],
  'client/src/components/Chat/Messages/Content/FilePreviewDialog.tsx': [1, SESSION],
  'client/src/components/Chat/Messages/Send/formatted.tsx': [
    1,
    'a frame with no script whose policy requests nothing',
  ],
  'client/src/components/Guest/GuestArtifact.tsx': [1, PERSON_PAGE],
  'client/src/components/MCPUIResource/MCPAppFrame.tsx': [
    1,
    'a connected server’s app view in its sandbox, under the policy it declares',
  ],
  'client/src/components/PublishedArtifacts/ArtifactViewer.tsx': [1, PERSON_PAGE],
  'client/src/components/PublishedArtifacts/inline/artifactView.ts': [
    1,
    'the head’s own faces, for a view the person opens on a press',
  ],
  'client/src/components/SidePanel/Agents/AgentTool.tsx': [1, CATALOG],
  'client/src/components/SidePanel/Builder/AssistantTool.tsx': [1, CATALOG],
  'client/src/hooks/Files/useSharePointPicker.ts': [2, 'the installation’s file picker'],
  'client/src/hooks/MCP/useAppBridge.ts': [1, 'the installation’s sandbox page for app views'],
  'client/src/lib/rum/privacy.ts': [1, 'rewrites text for telemetry, draws nothing'],
  'client/src/utils/artifacts.ts': [1, 'a drawing as a picture of a data address'],
  'packages/client/src/utils/cloudfront.ts': [1, 'retries a stored file the installation serves'],
};

/** Who hands an address to `Image`, `Avatar` or `DialogImage`, which draw what they are given. */
const CALLERS: Readonly<Record<string, readonly [number, string]>> = {
  'client/src/components/Chat/Input/Composer/Files.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/EditFiles.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/Image.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/Part.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/Parts/LogContent.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/Parts/OpenAIImageGen/OpenAIImageGen.tsx': [1, OWN],
  'client/src/components/Chat/Messages/Content/Parts/renderers.tsx': [1, OWN],
  'client/src/components/Conversations/SharedWithMeSection.tsx': [1, CATALOG],
  'client/src/components/Nav/AccountSettings.tsx': [1, CATALOG],
  'client/src/components/Web/Sources.tsx': [1, 'an icon of the same name, not the drawer'],
  'packages/chat/src/components/composer/files/FileRow.tsx': [1, OWN],
};

/** How many pictures each of these draws through the component: fewer means one was drawn another way. */
const SAFE: Readonly<Record<string, number>> = {
  'client/src/components/Chat/Messages/Content/MarkdownComponents.tsx': 1,
  'client/src/components/Chat/Messages/Content/verticals.tsx': 2,
  'client/src/components/Web/Sources.tsx': 3,
};

/** Markdown goes through the component: the file hands `img` to the renderer. */
const THROUGH = 'through';
const SANITIZED_CONFIG =
  "HTML from the installation's or a server's own description, not a model's text";

/** Every place that turns text into markup. */
const RENDERED: Readonly<Record<string, string>> = {
  'client/src/components/Chat/Messages/Content/MarkdownBlocks.tsx':
    'its components come from `getMarkdownComponents`, which holds `img`',
  'client/src/components/Chat/Messages/Content/MarkdownErrorBoundary.tsx': THROUGH,
  'client/src/components/Chat/Messages/Content/MarkdownLite.tsx': THROUGH,
  'client/src/components/Guide/GuideText.tsx':
    "the product's own pages, no raw HTML, and its pictures from the head's own path",
  'client/src/components/Prompts/display/PromptTextCard.tsx': THROUGH,
  'client/src/components/Prompts/editor/PromptEditor.tsx': THROUGH,
  'client/src/components/Prompts/forms/VariableForm.tsx': THROUGH,
  'client/src/components/Skills/display/SkillMarkdownRenderer.tsx': THROUGH,
  'client/src/components/Skills/forms/SkillContentEditor.tsx': THROUGH,
  'client/src/components/Chat/ActionCard/CardNote.tsx': 'allows no `img` element at all',
  'client/src/components/Chat/Footer.tsx': ADMIN,
  'client/src/components/Banners/Banner.tsx': ADMIN,
  'client/src/components/Boot/BootScreen.tsx': "the page's own skeleton",
  'client/src/components/Chat/Input/MCPConfigDialog.tsx': SANITIZED_CONFIG,
  'client/src/components/Chat/Menus/Endpoints/components/SpecDescription.tsx': SANITIZED_CONFIG,
  'client/src/components/MCP/CustomUserVarsSection.tsx': SANITIZED_CONFIG,
  'client/src/components/SidePanel/MCPBuilder/MCPServerDialog/sections/TrustSection.tsx':
    SANITIZED_CONFIG,
  'client/src/components/ui/Description.tsx': 'sanitized to tags that hold no picture',
  'client/src/utils/markdown.ts': 'the preview document, which holds a remote picture itself',
  'client/src/utils/mermaid.ts': 'a diagram preview that no surface mounts for a model',
  'client/src/utils/remoteImage.ts': 'decodes entities inside a textarea, which creates no element',
  'packages/client/src/components/Tooltip.tsx':
    'HTML tooltips, sanitized; no caller passes a text of a model',
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['__tests__', '__mocks__', 'locales'].includes(entry.name) ? [] : files(path);
    }
    return /\.[jt]sx?$/.test(entry.name) && !/\.(spec|test|bench)\./.test(entry.name) ? [path] : [];
  });
}

const sources = SOURCES.flatMap((source) => files(join(ROOT, source))).map((path) => ({
  path: relative(ROOT, path),
  code: readFileSync(path, 'utf8').replace(/^[ \t]*(?:\{?\/\*[\s\S]*?\*\/\}?|\/\/.*$)/gm, ''),
}));

const counted = (pattern: RegExp) =>
  Object.fromEntries(
    sources
      .map(({ path, code }) => [path, code.match(pattern)?.length ?? 0] as const)
      .filter(([, count]) => count > 0),
  );

describe('surfaces that draw what somebody wrote', () => {
  it('draws a picture only through SafeImage, or for a listed reason', () => {
    const listed = Object.fromEntries(
      Object.entries(DRAWN).map(([path, [count]]) => [path, count]),
    );
    expect(counted(DRAWS)).toEqual(listed);
  });

  it('renders markdown and HTML only where listed', () => {
    expect(Object.keys(counted(RENDERS)).sort()).toEqual(Object.keys(RENDERED).sort());
  });

  it('lists every caller of a drawer that takes any address', () => {
    const listed = Object.fromEntries(
      Object.entries(CALLERS).map(([path, [count]]) => [path, count]),
    );
    expect(counted(CALLS)).toEqual(listed);
  });

  it('keeps each picture that goes through the component on it', () => {
    expect(counted(/<SafeImage\b/g)).toEqual(SAFE);
  });

  it('gives every markdown renderer the component for its pictures', () => {
    for (const { path, code } of sources.filter(({ path }) => RENDERED[path] === THROUGH)) {
      expect({ path, imports: importsImg(code) }).toEqual({ path, imports: true });
      const renderers = code.split('<ReactMarkdown').slice(1);
      for (const renderer of renderers) {
        expect({ path, carries: carriesImg(componentsOf(renderer), code) }).toEqual({
          path,
          carries: true,
        });
      }
    }
    const config = sources.find(({ path }) => path.endsWith('Content/markdownConfig.ts'))!.code;
    expect(importsImg(config)).toBe(true);
    const built = config.slice(config.indexOf('getMarkdownComponents'));
    expect(carriesImg(built, config)).toBe(true);
  });
});

const importsImg = (code: string): boolean =>
  /import\s*\{[^}]*\bimg\b[^}]*\}\s*from\s*'[^']*MarkdownComponents'/.test(code);

/** The expression given to `components=`, or nothing. */
function componentsOf(renderer: string): string {
  const at = renderer.indexOf('components={');
  if (at < 0) {
    return '';
  }
  let depth = 0;
  for (let i = at + 'components='.length; i < renderer.length; i++) {
    depth += Number(renderer[i] === '{') - Number(renderer[i] === '}');
    if (depth === 0) {
      return renderer.slice(at + 'components={'.length, i);
    }
  }
  return '';
}

/** Whether the `img` entry is the imported component itself: named or spread from a list that does, never replaced. */
function carriesImg(expression: string, code: string, seen = new Set<string>()): boolean {
  if (/\bimg\s*:(?!\s*img\b)/.test(expression)) {
    return false;
  }
  if (/[{,]\s*img\s*(?=[,}])/.test(expression)) {
    return true;
  }
  const spread = [...expression.matchAll(/\.\.\.([A-Za-z_]\w*)/g)].map((match) => match[1]);
  const named = /^\s*([A-Za-z_]\w*)/.exec(expression)?.[1];
  return [...spread, ...(named == null ? [] : [named])].some((name) => {
    if (seen.has(name)) {
      return false;
    }
    seen.add(name);
    const defined = new RegExp(`const ${name}\\b[^=]*=([\\s\\S]*?);\\n`).exec(code)?.[1];
    return defined != null && carriesImg(defined, code, seen);
  });
}
