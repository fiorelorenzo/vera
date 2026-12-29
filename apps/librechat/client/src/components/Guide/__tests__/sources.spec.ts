import { guidePagesRead } from '../sources';

const read = (path: string, output = 'File: a.md\n\n1 | # Page', name = 'read_file') =>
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
        read('skills/how-vera-works/references/en-memory.md', 'File: x\n\n1 | # Page', 'bash_tool'),
        { type: 'text', text: 'from the guide page "Memory"' } as never,
        undefined,
      ]),
    ).toEqual([]);
  });

  it('keeps a page read in part or cut short, since the answer did come from it', () => {
    expect(
      guidePagesRead([
        read(
          'skills/how-vera-works/references/en-memory.md',
          'File: a.md\n\n3 | text\n\n[more content is available; call read_file again with path "a.md" and start_line 4]',
        ),
        read(
          'how-vera-works/references/en-files.md',
          'File: a.md (99 bytes)\n\n  1 | # Files\n\n[truncated at 9 bytes; more content is available]',
        ),
      ]),
    ).toEqual(['use/memory', 'use/files']);
  });

  it('draws nothing for a range past the end, which returns no line', () => {
    expect(
      guidePagesRead([read('skills/how-vera-works/references/en-memory.md', 'File: a.md\n\n')]),
    ).toEqual([]);
  });

  it("does not take another skill's folder for the guide's", () => {
    expect(
      guidePagesRead([read('skills/other-skill/how-vera-works/references/en-memory.md')]),
    ).toEqual([]);
  });
});
