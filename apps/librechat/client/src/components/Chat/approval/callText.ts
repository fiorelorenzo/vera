/**
 * TENANT-ONLY. A call as the tool receives it, its name and its arguments, whole: the last thing in a question's details, so
 * that nothing that will run is impossible to read. Invisible and direction-turning marks are written out.
 */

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
  return text.replace(
    /[\p{Cf}\p{Co}\p{Cs}]/gu,
    (mark) => `\\u${(mark.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );
}
