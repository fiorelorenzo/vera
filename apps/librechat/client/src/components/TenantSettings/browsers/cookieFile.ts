/** Pure helpers of the Browsers area: names and the cookie file's cheap checks done before it leaves the page. */

export const MAX_COOKIE_FILE_BYTES = 2 * 1024 * 1024;
const SLUG = /^[a-z][a-z0-9-]{1,31}$/;
const TYPED = /^[\p{L}\p{N} -]+$/u;

/** A friendly name ("Work Google") as the profile name the service accepts ("work-google"). */
export function slugify(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
}

export type NameProblem = 'chars' | 'start' | 'length';

/** Null while the name is fine or still empty (nothing is flagged before the person has typed). */
export function nameProblem(input: string): NameProblem | null {
  const text = input.trim();
  if (!text) {
    return null;
  }
  if (!TYPED.test(text)) {
    return 'chars';
  }
  const slug = slugify(text);
  if (!/^[a-z]/.test(slug)) {
    return 'start';
  }
  return SLUG.test(slug) ? null : 'length';
}

export const isValidName = (input: string) => input.trim() !== '' && nameProblem(input) === null;

export const tooLarge = (bytes: number) => bytes > MAX_COOKIE_FILE_BYTES;

/** What the file looks like, from its name and first visible character; the service does the real parsing. */
export function sniffFormat(fileName: string, text: string): 'json' | 'txt' | 'unknown' {
  const first = text.trimStart().charAt(0);
  if (first === '[' || first === '{') {
    return 'json';
  }
  if (/\.json$/i.test(fileName)) {
    return 'json';
  }
  return /\.txt$/i.test(fileName) || first === '#' ? 'txt' : 'unknown';
}

/** The service's error code (`taken`, `profile_busy`, ...), when it sent one. */
export const errorCode = (error: unknown): string | undefined =>
  (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
