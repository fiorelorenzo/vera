import { widenFileRefSchema, WORKSPACE_PATH_KEY } from '../fileRefs';
import { formatMCPServerTools } from '../tools';
import { validate } from '@cfworker/json-schema';
import type { JsonSchemaType } from '@librechat/agents';
import type { FileRefDeclaration } from '../fileRefs';

const drive: FileRefDeclaration = {
  tool: 'create_drive_file',
  argument: 'base64_content',
  shape: 'base64',
  sha256: 'base64_sha256',
  mimeType: 'content_mime_type',
};

/** create_drive_file as workspace-mcp advertises it: the bytes are a string, the rest optional. */
const inputSchema: {
  type: 'object';
  properties: Record<string, object>;
  required: string[];
} = {
  type: 'object',
  properties: {
    file_name: { type: 'string' },
    base64_content: { type: 'string', description: 'Standard base64-encoded file bytes.' },
    content_mime_type: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
    base64_sha256: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
  },
  required: ['file_name'],
};

interface WidenedArgument {
  anyOf: unknown[];
  description: string;
}

describe('a server that declares fileRefs', () => {
  const catalog = formatMCPServerTools(
    'google',
    [{ name: 'create_drive_file', inputSchema }],
    [drive],
  );
  const schema = catalog['create_drive_file_mcp_google'].function.parameters as JsonSchemaType;

  it('has the argument take a workspace path as well as the string it took, and says so', () => {
    const argument = (schema.properties as unknown as Record<string, WidenedArgument>)
      .base64_content;
    expect(argument.anyOf).toHaveLength(2);
    expect(argument.description).toContain('Standard base64-encoded file bytes.');
    expect(argument.description).toContain(WORKSPACE_PATH_KEY);
    expect(argument.description).toContain('content_mime_type');
    expect(argument.description).toContain('base64_sha256');
  });

  it('lets the tool input check accept a path object and still the plain string, and refuses anything else', () => {
    const ok = (value: unknown) =>
      validate({ file_name: 'a.pdf', base64_content: value }, schema as never).valid;
    expect(ok({ workspace_path: 'invoices/a.pdf' })).toBe(true);
    expect(ok('QUJD')).toBe(true);
    expect(ok({ workspace_path: 7 })).toBe(false);
    expect(ok({ workspace_path: 'a.pdf', other: 1 })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok(5)).toBe(false);
  });

  it('leaves other tools, other arguments and a server that declares none as they were', () => {
    const other = formatMCPServerTools(
      'google',
      [{ name: 'list_drive_items', inputSchema }],
      [drive],
    );
    expect(other['list_drive_items_mcp_google'].function.parameters).toEqual(inputSchema);
    const plain = formatMCPServerTools('google', [{ name: 'create_drive_file', inputSchema }]);
    expect(plain['create_drive_file_mcp_google'].function.parameters).toEqual(inputSchema);
    const properties = schema.properties as Record<string, unknown>;
    expect(properties.file_name).toEqual({ type: 'string' });
  });

  it('does nothing for an argument the tool does not advertise', () => {
    const same = widenFileRefSchema('create_drive_file', inputSchema as unknown as JsonSchemaType, [
      { ...drive, argument: 'not_there' },
    ]);
    expect(same).toBe(inputSchema);
  });
});
