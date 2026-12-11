import type { ChangeRequest } from '../types';
import { mountOps, tidyTitle, titleProblem } from './ops';
import type { Mounting } from './ops';
import type { CatalogEntry } from './wizard/api';

/**
 * The PostgreSQL connector's pure logic (LOR-834): what the form holds, what is wrong with it before it leaves the page, the one credential
 * it becomes, the one server and the one change the wizard sends. No React, so every rule here is unit tested; the service (and the launcher
 * that reads the connection in the head's image) still judge each one.
 */

export type DatabaseAuth = Extract<CatalogEntry['auth'], { kind: 'database' }>;

export type PostgresForm = {
  /** What tells this database from another: "Staging", "Production". It becomes the connector's title. */
  name: string;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  sslmode: string;
  /** Only look: `execute_sql` runs unasked and the server refuses anything but a read. Off, every statement asks first. */
  readOnly: boolean;
  /** Reach the database through an SSH jump host. */
  tunnel: boolean;
  sshHost: string;
  sshPort: string;
  sshUser: string;
  sshKey: string;
};

export type FormField = keyof PostgresForm;
export type FieldProblem =
  | 'empty'
  | 'name_chars'
  | 'name_short'
  | 'host'
  | 'port'
  | 'text'
  | 'variable'
  | 'key';

/** The form as it opens: the catalog's defaults, read only on, nothing typed. */
export const emptyForm = (auth: DatabaseAuth): PostgresForm => ({
  name: '',
  host: '',
  port: String(auth.defaults.port),
  database: '',
  user: '',
  password: '',
  sslmode: auth.defaults.sslmode,
  readOnly: auth.defaults.readOnly,
  tunnel: false,
  sshHost: '',
  sshPort: String(auth.defaults.sshPort),
  sshUser: '',
  sshKey: '',
});

const HOST = /^[A-Za-z0-9._:-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const KEY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/;
const MAX_TEXT = 255;
const MAX_KEY = 12 * 1024;

const portOf = (text: string): number | null =>
  /^[0-9]{1,5}$/.test(text.trim()) ? Number(text.trim()) : null;
const portProblem = (text: string): FieldProblem | null => {
  const port = portOf(text);
  return port !== null && port >= 1 && port <= 65535 ? null : 'port';
};

/** One line of text a field may hold: not empty, not long, no line break, and not the text `${`, which the database server would read as a variable of its own. */
function lineProblem(value: string): FieldProblem | null {
  if (value.trim() === '') return 'empty';
  if (value.length > MAX_TEXT || CONTROL.test(value)) return 'text';
  if (value.includes('${')) return 'variable';
  return null;
}

/**
 * What is wrong with each field, by field; a field that is fine is absent. `empty` is not worth a message while the person has not typed
 * yet. The ssh fields are judged only when the tunnel is on. The values themselves are never part of a problem.
 */
export function formProblems(form: PostgresForm): Partial<Record<FormField, FieldProblem>> {
  const found: Partial<Record<FormField, FieldProblem>> = {};
  const name = titleProblem(form.name);
  if (name === 'empty') found.name = 'empty';
  else if (name === 'chars') found.name = 'name_chars';
  else if (name === 'short') found.name = 'name_short';
  const host = lineProblem(form.host);
  if (host) found.host = host;
  else if (!HOST.test(form.host.trim())) found.host = 'host';
  const port = portProblem(form.port);
  if (port) found.port = port;
  for (const field of ['database', 'user', 'password'] as const) {
    const problem = lineProblem(form[field]);
    if (problem) found[field] = problem;
  }
  if (form.tunnel) {
    const sshHost = lineProblem(form.sshHost);
    if (sshHost) found.sshHost = sshHost;
    else if (!HOST.test(form.sshHost.trim())) found.sshHost = 'host';
    const sshPort = portProblem(form.sshPort);
    if (sshPort) found.sshPort = sshPort;
    const sshUser = lineProblem(form.sshUser);
    if (sshUser) found.sshUser = sshUser;
    if (form.sshKey.trim() === '') found.sshKey = 'empty';
    else if (
      form.sshKey.length > MAX_KEY ||
      KEY_CONTROL.test(form.sshKey) ||
      !PEM.test(form.sshKey)
    )
      found.sshKey = 'key';
  }
  return found;
}

/** Whether the form can be sent: every field that counts is filled in and fine. */
export const formReady = (form: PostgresForm): boolean =>
  Object.keys(formProblems(form)).length === 0;

/** The connection the form describes, as the launcher of the head's image reads it (`deploy/overlay/mcp/postgres-connection.mjs`). */
export function connectionOf(form: PostgresForm): Record<string, unknown> {
  return {
    host: form.host.trim(),
    port: Number(form.port.trim()),
    database: form.database.trim(),
    user: form.user.trim(),
    password: form.password,
    sslmode: form.sslmode,
    ...(form.tunnel
      ? {
          ssh: {
            host: form.sshHost.trim(),
            port: Number(form.sshPort.trim()),
            user: form.sshUser.trim(),
            key: form.sshKey.replace(/\r\n/g, '\n').trim() + '\n',
          },
        }
      : {}),
  };
}

/** The value of the connection's credential: the connection as JSON, in base64 (a password with a `$` or a quote, or a key's line breaks, survive the environment file only that way). */
export function encodeConnection(form: PostgresForm): string {
  const bytes = new TextEncoder().encode(JSON.stringify(connectionOf(form)));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The server entry the wizard adds: the entry's own launcher on the one credential `ref`, nobody signing in, and the tools that read as
 * the catalog says (`search_objects`, and `execute_sql` only when the connector is read only). The same shape the service recognises as the catalog's.
 */
export function newPostgresServer(
  entry: Pick<CatalogEntry, 'name' | 'readTools'> & { auth: DatabaseAuth },
  input: { name: string; label: string; ref: string; readOnly: boolean },
): Record<string, unknown> {
  const { launch } = entry.auth;
  const label = tidyTitle(input.label);
  return {
    name: input.name,
    title: label === '' ? entry.name : `${entry.name} ${label}`,
    transport: {
      kind: 'stdio',
      command: launch.command,
      args: [launch.script, ...(input.readOnly ? [launch.readOnlyFlag] : [])],
      env: { [launch.env]: input.ref },
    },
    auth: { kind: 'none' },
    chatMenu: false,
    timeout: 60000,
    identity: input.name,
    approval: { ask: [], deny: [] },
    writeTools: [],
    gateUnclassified: true,
    readTools: [...entry.readTools, ...(input.readOnly ? entry.auth.readOnlyTools : [])],
  };
}

/**
 * The one change that adds a PostgreSQL connector: its credential's entry, the server, the server on every chosen voice, and the connection's
 * value beside them. A connector no voice mounts is refused by the service, so a voice is always named; a person's own database
 * (`personal: true`) names none and carries no voice operation, the service mounts it.
 */
export function buildPostgresRequest(
  input: {
    entry: Pick<CatalogEntry, 'name' | 'readTools'> & { auth: DatabaseAuth };
    form: PostgresForm;
    name: string;
    ref: string;
    revision: string;
  } & Mounting,
): ChangeRequest {
  const { ref, name } = input;
  const mount = mountOps(input, name);
  return {
    ops: [
      { op: 'set', path: ['credentials', ref], value: `${ref.toLowerCase()}.secret` },
      {
        op: 'append',
        path: ['servers'],
        value: newPostgresServer(input.entry, {
          name,
          label: input.form.name,
          ref,
          readOnly: input.form.readOnly,
        }),
      },
      ...mount,
    ],
    credentials: [{ ref, action: 'set', value: encodeConnection(input.form) }],
    expectedRevision: input.revision,
  };
}
