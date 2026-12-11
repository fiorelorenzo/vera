import type { TeamSkillLimits } from '../useTeamSkills';

/** Pure helpers of the Skills area: names, counters against the service's limits, who made a change, what a refusal says. */

export const NAME_MAX = 48;
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}$/;
const NAME_CHARS = /^[a-z][a-z0-9-]*$/;

export type NameProblem = 'length' | 'words' | 'format';

/** Null while the name is fine or still empty (nothing is flagged before the person has typed). The service stays the judge. */
export function nameProblem(name: string): NameProblem | null {
  if (name === '') {
    return null;
  }
  if (name.length > NAME_MAX) {
    return 'length';
  }
  if (NAME.test(name)) {
    return null;
  }
  // Right characters but too many hyphen-joined words: a clearer sentence than "wrong format".
  if (NAME_CHARS.test(name) && !name.includes('--') && !name.endsWith('-')) {
    return 'words';
  }
  return 'format';
}

export const isValidName = (name: string) => name !== '' && nameProblem(name) === null;

/** How many lines a body has: an empty text has none, a trailing newline does not open another. */
export function lineCount(text: string): number {
  if (text === '') {
    return 0;
  }
  const lines = text.split('\n').length;
  return text.endsWith('\n') ? lines - 1 : lines;
}

export type Counter = { used: number; max: number; over: boolean };

export const counter = (used: number, max: number): Counter => ({ used, max, over: used > max });

/** The body's two counters against the limits the service answered with. */
export function bodyCounters(
  body: string,
  limits: TeamSkillLimits,
): { chars: Counter; lines: Counter } {
  return {
    chars: counter(body.length, limits.bodyChars),
    lines: counter(lineCount(body), limits.bodyLines),
  };
}

export type DescriptionState = 'empty' | 'short' | 'ok' | 'long';

export function descriptionState(description: string, limits: TeamSkillLimits): DescriptionState {
  const length = description.trim().length;
  if (length === 0) {
    return 'empty';
  }
  if (length < limits.descriptionMin) {
    return 'short';
  }
  return length > limits.descriptionMax ? 'long' : 'ok';
}

/** Whether the dialog may send: the cheap checks the person can fix at once. The `Use when` rule and the lint stay the service's. */
export function canSave(
  draft: { name: string; description: string; body: string },
  limits: TeamSkillLimits,
): boolean {
  const { chars, lines } = bodyCounters(draft.body, limits);
  return (
    isValidName(draft.name) &&
    descriptionState(draft.description, limits) === 'ok' &&
    draft.body.trim() !== '' &&
    !chars.over &&
    !lines.over
  );
}

/** A history entry's actor as the person reads it: the label without its `team:` prefix, null when the service did not say. */
export function actorLabel(actor: string | null | undefined): string | null {
  if (!actor) {
    return null;
  }
  const label = actor.startsWith('team:') ? actor.slice('team:'.length) : actor;
  return label.trim() === '' ? null : label;
}

export type Refusal = { message: string; problems: string[] };

/** What the service said when it refused a save: its sentence and the lint's problems, each as the service wrote it. */
export function refusal(error: unknown): Refusal {
  const data = (
    error as {
      response?: { data?: { message?: string; problems?: Array<{ message?: string }> } };
    } | null
  )?.response?.data;
  return {
    message: data?.message ?? '',
    problems: (data?.problems ?? []).map((p) => p.message ?? '').filter(Boolean),
  };
}
