/** TENANT-ONLY. A call as the tool receives it, its name and its arguments, bounded: the last thing in a question's details. */

const CALL_MAX = 4000;

export function callText(name: string, args: unknown): string {
  let value = args;
  if (typeof args === 'string') {
    try {
      value = JSON.parse(args);
    } catch {
      value = args;
    }
  }
  const text = `${name}\n${typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)}`;
  return text.length > CALL_MAX ? `${text.slice(0, CALL_MAX)}…` : text;
}
