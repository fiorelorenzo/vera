/**
 * The card language (docs/develop/decisions.md, "Cards and questions share one declarative language"): the subset of A2UI v1.0 the head draws,
 * pinned to the commit in `vendor/UPSTREAM.json`. Thirteen components of the basic catalog and Vera's own under one Vera catalog id;
 * a name, a property or a version outside these tables makes the whole surface invalid, and the head then draws its text fallback.
 */

export const A2UI_VERSION = '1.0';
export const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
export const VERA_CATALOG_ID = 'vera:catalog/v1';

/** How much one surface may hold. Past any of these it is not drawn. */
export const SURFACE_LIMITS = {
  /** The whole document as JSON, in characters. */
  chars: 65_536,
  messages: 32,
  components: 200,
  /** Nodes of the drawn tree, template items included. */
  nodes: 500,
  depth: 12,
  dataDepth: 12,
  /** Items a template expands to. */
  items: 50,
  tabs: 8,
  options: 50,
  columns: 12,
  rows: 100,
  facts: 50,
  attachments: 20,
  refs: 16,
  /** Characters drawn of any one string; the rest is cut. */
  text: 8_000,
  /** What one surface may draw altogether: components, rows times columns, facts, options, and their characters. */
  drawn: 3_000,
  drawnText: 48_000,
  fallback: 8_000,
  title: 80,
  id: 200,
} as const;

/** The closed list of what pressing something may do. A button never posts free text to the model. */
export const SURFACE_ACTIONS = [
  'answer',
  'open',
  'approve',
  'decline',
  'send_edited',
  'call_tool',
  'dismiss',
] as const;
export type SurfaceActionName = (typeof SURFACE_ACTIONS)[number];

/**
 * What a property holds. `dyn*` is a literal or a `{"@path"}` binding into the data model (A2UI functions are not part of the subset),
 * `value` is any JSON or a binding, `child` and `children` point at components.
 */
export type PropKind =
  | 'dynString'
  | 'dynBool'
  | 'dynStringList'
  | 'value'
  | 'string'
  | 'number'
  | 'boolean'
  | 'child'
  | 'children'
  | 'action'
  | 'tabs'
  | 'options'
  | 'columns'
  | readonly string[];

export interface ComponentSpec {
  props: Readonly<Record<string, PropKind>>;
  required: readonly string[];
}

const weight = { weight: 'number' } as const;

export const SURFACE_CATALOG: Readonly<Record<string, ComponentSpec>> = {
  Text: {
    props: { text: 'dynString', variant: ['caption', 'body'], ...weight },
    required: ['text'],
  },
  Image: {
    props: {
      url: 'dynString',
      description: 'dynString',
      fit: ['contain', 'cover', 'fill', 'none', 'scaleDown'],
      variant: ['icon', 'avatar', 'smallFeature', 'mediumFeature', 'largeFeature', 'header'],
      ...weight,
    },
    required: ['url'],
  },
  Row: {
    props: {
      children: 'children',
      justify: ['center', 'end', 'spaceAround', 'spaceBetween', 'spaceEvenly', 'start', 'stretch'],
      align: ['start', 'center', 'end', 'stretch'],
      ...weight,
    },
    required: ['children'],
  },
  Column: {
    props: {
      children: 'children',
      justify: ['start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly', 'stretch'],
      align: ['center', 'end', 'start', 'stretch'],
      ...weight,
    },
    required: ['children'],
  },
  List: {
    props: {
      children: 'children',
      direction: ['vertical', 'horizontal'],
      align: ['start', 'center', 'end', 'stretch'],
      ...weight,
    },
    required: ['children'],
  },
  Card: { props: { child: 'child', ...weight }, required: ['child'] },
  Tabs: { props: { tabs: 'tabs', ...weight }, required: ['tabs'] },
  Divider: { props: { axis: ['horizontal', 'vertical'], ...weight }, required: [] },
  Button: {
    props: {
      child: 'child',
      action: 'action',
      variant: ['default', 'primary', 'borderless'],
      ...weight,
    },
    required: ['child', 'action'],
  },
  CheckBox: {
    props: { label: 'dynString', value: 'dynBool', ...weight },
    required: ['label', 'value'],
  },
  TextField: {
    props: {
      label: 'dynString',
      value: 'dynString',
      placeholder: 'dynString',
      /** `obscured` is left out: a password goes through `request_secret`, never through a surface. */
      variant: ['longText', 'number', 'shortText'],
      ...weight,
    },
    required: ['label', 'value'],
  },
  ChoicePicker: {
    props: {
      label: 'dynString',
      options: 'options',
      value: 'dynStringList',
      variant: ['multipleSelection', 'mutuallyExclusive'],
      displayStyle: ['checkbox', 'chips'],
      filterable: 'boolean',
      ...weight,
    },
    required: ['options', 'value'],
  },
  DateTimeInput: {
    props: {
      value: 'dynString',
      enableDate: 'boolean',
      enableTime: 'boolean',
      min: 'dynString',
      max: 'dynString',
      label: 'dynString',
      ...weight,
    },
    required: ['value'],
  },
  'vera.ObjectPreview': {
    props: {
      title: 'dynString',
      subtitle: 'dynString',
      image: 'dynString',
      imageDescription: 'dynString',
      facts: 'value',
      /** The choice this preview stands for inside a `vera.Gallery` that has a `value`. */
      value: 'dynString',
      action: 'action',
      variant: ['row', 'large'],
      ...weight,
    },
    required: ['title'],
  },
  'vera.Gallery': {
    props: {
      children: 'children',
      value: 'dynStringList',
      label: 'dynString',
      variant: ['multipleSelection', 'mutuallyExclusive'],
      ...weight,
    },
    required: ['children'],
  },
  'vera.MessageDraft': {
    props: {
      channel: 'dynString',
      from: 'dynString',
      to: 'dynString',
      subject: 'dynString',
      body: 'dynString',
      attachments: 'dynStringList',
      editable: 'boolean',
      ...weight,
    },
    required: ['channel', 'to', 'body'],
  },
  'vera.Table': {
    props: { columns: 'columns', rows: 'value', ...weight },
    required: ['columns', 'rows'],
  },
  'vera.Facts': { props: { facts: 'value', ...weight }, required: ['facts'] },
  /** The cards the head already draws, embedded: each reads the tool result it is given with the parser that card always had. */
  'vera.LinearIssues': { props: { result: 'value', ...weight }, required: ['result'] },
  'vera.CalendarAgenda': { props: { result: 'value', ...weight }, required: ['result'] },
  'vera.StripeList': { props: { result: 'value', ...weight }, required: ['result'] },
  'vera.BrowserSession': { props: { profile: 'dynString', ...weight }, required: ['profile'] },
  /** A delegated card's run, drawn by the head from Vera Code's service for the person looking: the surface names the card and nothing of it. */
  'vera.CodeRun': { props: { card: 'dynString', ...weight }, required: ['card'] },
};

/** All that may sit under a Button or a hidden component: nothing a person can focus or press. */
export const SURFACE_INERT: Readonly<Record<string, true>> = {
  Text: true,
  Image: true,
  Row: true,
  Column: true,
  Divider: true,
};

/** The components that draw a tool's result. Only a reference to the call gives it to them: a surface cannot write one. */
export const SURFACE_RESULTS: Readonly<Record<string, true>> = {
  'vera.LinearIssues': true,
  'vera.CalendarAgenda': true,
  'vera.StripeList': true,
};

/** The components a person fills in; their values travel with an answer. */
export const SURFACE_INPUTS: Readonly<Record<string, true>> = {
  CheckBox: true,
  TextField: true,
  ChoicePicker: true,
  DateTimeInput: true,
  'vera.Gallery': true,
  'vera.MessageDraft': true,
};
