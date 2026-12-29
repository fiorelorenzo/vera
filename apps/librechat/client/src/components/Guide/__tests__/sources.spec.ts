import { guidePagesRead } from '../sources';

const read = (path: string, output = 'File: a.md\n\n1\t# Page', name = 'read_file') =>
  ({ type: 'tool_call', tool_call: { name, args: JSON.stringify({ path }), output } }) as never;

describe('the pages of the guide an answer read', () => {
  it('names each page once, by the reader whose skill holds it', () => {
    expect(
      guidePagesRead([
        read('skills/how-vera-works/references/it-memory.md'),
        read('skills/how-vera-works/references/en-memory.md'),
        read('skills/administering-vera/references/it-people-and-roles.md'),
      ]),
    ).toEqual(['use/memory', 'administer/people-and-roles']);
  });

  it('counts only a guide page that came back', () => {
    expect(
      guidePagesRead([
        read('skills/how-vera-works/SKILL.md'),
        read('skills/other-skill/references/en-memory.md'),
        read('skills/how-vera-works/references/en-memory.md', 'Error: not found'),
        read('skills/how-vera-works/references/en-memory.md', ''),
        read(
          'skills/how-vera-works/references/en-memory.md',
          "STOP. The user doesn't want to proceed.",
        ),
        read('skills/how-vera-works/references/en-memory.md', 'File: x', 'bash_tool'),
        { type: 'text', text: 'from the guide page "Memory"' } as never,
        undefined,
      ]),
    ).toEqual([]);
  });
});
