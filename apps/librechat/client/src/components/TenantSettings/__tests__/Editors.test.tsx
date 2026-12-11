import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ToolsEditor } from '../ToolsEditor';
import { PaletteEditor } from '../PaletteEditor';
import { ChangeSummary } from '../ChangeSummary';
import { dimensionProblem, imageProblem, svgProblem } from '../Editors';
import { EMPTY_STAGED, stage, stageFile } from '../ops';

// Logos have their own tests (`components/Logo`): here no logo is fetched, so each mark is its letter.
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const catalog = {
  servers: {
    crm: [
      { name: 'list', key: 'list_mcp_crm', cost: 200 },
      { name: 'delete', key: 'delete_mcp_crm', cost: 900 },
    ],
  },
  own: { tool_search: 100, subagent: 50 },
};
const config = {
  voices: [
    { id: 'chat', servers: ['crm'], deny: {}, keep: {}, eager: ['list_mcp_crm'], ceiling: 1000 },
  ],
  brand: {
    palette: {
      teal: {
        fg: '#000000',
        bg: '#ffffff',
        ring: '#888888',
        dark: { fg: '#ffffff', bg: '#000000', ring: '#888888' },
      },
    },
  },
};

describe('ToolsEditor', () => {
  const servers = [{ name: 'crm', title: 'Sales CRM' }];
  const setup = (onChange = jest.fn(), canWrite = true, cfg: typeof config = config) => {
    render(
      <ToolsEditor
        index={0}
        config={cfg}
        staged={EMPTY_STAGED}
        catalog={catalog}
        servers={servers}
        lang="en"
        canWrite={canWrite}
        onChange={onChange}
      />,
    );
    return onChange;
  };

  it("shows the up-front budget against the voice's ceiling, which it never lets be edited", () => {
    setup();
    expect(screen.getByTestId('budget').textContent).toMatch(/300 of 1,000/);
    expect(screen.getByRole('meter').getAttribute('aria-valuemax')).toBe('1000');
    expect(screen.queryByLabelText(/ceiling/i)).toBeNull();
  });

  it('refuses to switch a tool up front when it would cross the ceiling', () => {
    setup();
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    // list: available, up front; delete: available, up front (disabled: 300 + 900 > 1000)
    expect(boxes[3].disabled).toBe(true);
    expect(boxes[1].disabled).toBe(false);
  });

  it('denying a tool writes the deny list and takes the tool off the up-front list', () => {
    const onChange = setup();
    fireEvent.click((screen.getAllByRole('checkbox') as HTMLInputElement[])[0]);
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'deny'], { crm: ['list'] });
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'eager'], []);
  });

  it('is read only without settings.write', () => {
    setup(jest.fn(), false);
    for (const box of screen.getAllByRole('checkbox') as HTMLInputElement[])
      expect(box.disabled).toBe(true);
    for (const radio of screen.getAllByRole('radio') as HTMLInputElement[])
      expect(radio.disabled).toBe(true);
  });

  it('names a service by its title, never its machine name, and folds those with no actions into one line', () => {
    const wide = {
      ...config,
      voices: [{ ...config.voices[0], servers: ['crm', 'wiki-notes', 'dbhub'] }],
    };
    setup(jest.fn(), true, wide);
    expect(screen.getByText('Sales CRM')).toBeTruthy();
    expect(screen.queryByText('crm')).toBeNull();
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.getByText('No actions are listed yet for: Wiki Notes, Dbhub.')).toBeTruthy();
    expect(screen.queryByText(/No actions are listed for this service/)).toBeNull();
  });

  it('names actions in words, and the way a service is used as two plain choices that switch the lists', () => {
    const onChange = setup();
    expect(screen.getByText('Delete')).toBeTruthy();
    const only = screen.getByLabelText('Only the ticked ones') as HTMLInputElement;
    const all = screen.getByLabelText('All except the unticked ones') as HTMLInputElement;
    expect(all.checked).toBe(true);
    expect(only.checked).toBe(false);
    fireEvent.click(only);
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'keep'], { crm: ['list', 'delete'] });
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'deny'], {});
  });
});

describe('PaletteEditor', () => {
  it('shows the contrast of each pair live and flags one under 4.5:1', () => {
    const onChange = jest.fn();
    const { rerender } = render(
      <PaletteEditor config={config} staged={EMPTY_STAGED} canWrite onChange={onChange} />,
    );
    const ratios = screen.getAllByTestId('contrast').map((n) => n.textContent);
    expect(ratios[0]).toMatch(/^21\.00:1 readable/);
    const staged = stage(EMPTY_STAGED, config, ['brand', 'palette', 'teal', 'bg'], '#444444');
    rerender(<PaletteEditor config={config} staged={staged} canWrite onChange={onChange} />);
    expect(screen.getAllByTestId('contrast')[0].textContent).toMatch(/too faint/);
    fireEvent.change(
      screen.getByLabelText('teal light fg', { selector: 'input[type=text], input:not([type])' }),
      { target: { value: '#111111' } },
    );
    expect(onChange).toHaveBeenCalledWith(['brand', 'palette', 'teal', 'fg'], '#111111');
  });
});

describe('ChangeSummary', () => {
  it('shows each setting before and after, and a text file as the lines that changed', () => {
    let staged = stage(EMPTY_STAGED, config, ['voices', 0, 'ceiling'], 2000);
    staged = stageFile(
      staged,
      'one\ntwo\nthree\nfour\nfive',
      'prompts/chat.md',
      'one\ntwo\nTHREE\nfour\nfive',
    );
    render(<ChangeSummary staged={staged} config={config} lang="en" />);
    const text = screen.getByTestId('change-summary').textContent ?? '';
    expect(text).toContain('ceiling');
    expect(text).toMatch(/- 1000/);
    expect(text).toMatch(/\+ 2000/);
    expect(text).toMatch(/- three/);
    expect(text).toMatch(/\+ THREE/);
    expect(text).not.toMatch(/five/);
  });
});

describe('image rules', () => {
  it('accepts png, jpeg, webp and svg up to 1 MB and says why it refuses the rest', () => {
    expect(imageProblem({ type: 'image/png', size: 10 })).toBeNull();
    expect(imageProblem({ type: 'image/svg+xml', size: 1024 * 1024 })).toBeNull();
    expect(imageProblem({ type: 'image/gif', size: 10 })).toBe('type');
    expect(imageProblem({ type: 'application/pdf', size: 10 })).toBe('type');
    expect(imageProblem({ type: 'image/png', size: 1024 * 1024 + 1 })).toBe('size');
  });
});

describe("image rules, in pixels and in the SVG's own text", () => {
  it('accepts from 64 to 4096 pixels on each side and says too small or too large otherwise', () => {
    expect(dimensionProblem(64, 64)).toBeNull();
    expect(dimensionProblem(4096, 4096)).toBeNull();
    expect(dimensionProblem(512, 300)).toBeNull();
    expect(dimensionProblem(63, 500)).toBe('small');
    expect(dimensionProblem(500, 32)).toBe('small');
    expect(dimensionProblem(4097, 100)).toBe('large');
    expect(dimensionProblem(100, 9000)).toBe('large');
  });

  it('accepts an SVG that is a drawing with a size, and refuses one without a size, with a script or an outside link', () => {
    const svg = (inner: string, attrs = 'viewBox="0 0 24 24"') =>
      `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`;
    expect(svgProblem(svg('<circle r="4"/>'))).toBeNull();
    expect(svgProblem(svg('<circle r="4"/>', "viewBox='0,0,10,10'"))).toBeNull();
    expect(svgProblem(svg('<circle r="4"/>', ''))).toBe('viewbox');
    expect(svgProblem(svg('<circle r="4"/>', 'viewBox="0 0 0 0"'))).toBe('viewbox');
    expect(svgProblem(svg('<script>alert(1)</script>'))).toBe('unsafe');
    expect(svgProblem(svg('<circle onclick="x()" r="4"/>'))).toBe('unsafe');
    expect(svgProblem(svg('<image href="https://example.com/x.png"/>'))).toBe('unsafe');
    expect(svgProblem('<html>not a drawing</html>')).toBe('unreadable');
  });
});
