import { loadProjectTools, setProjectPagesProvider } from './pages';

describe('the project tools in a project chat', () => {
  const tools = [
    'read_project_page_mcp_projects',
    'write_project_page_mcp_projects',
    'list_issues_mcp_linear',
  ];
  const options = {
    read_project_page_mcp_projects: { defer_loading: true },
    list_issues_mcp_linear: { defer_loading: true },
  };

  afterEach(() => setProjectPagesProvider(undefined));

  it('loads the ones the agent holds, and leaves every other tool as it was', () => {
    setProjectPagesProvider(async () => '');
    expect(loadProjectTools(tools, options)).toEqual({
      read_project_page_mcp_projects: { defer_loading: false },
      write_project_page_mcp_projects: { defer_loading: false },
      list_issues_mcp_linear: { defer_loading: true },
    });
    expect(options.read_project_page_mcp_projects.defer_loading).toBe(true);
  });

  it('changes nothing where the installation keeps no pages', () => {
    expect(loadProjectTools(tools, options)).toBe(options);
  });
});
