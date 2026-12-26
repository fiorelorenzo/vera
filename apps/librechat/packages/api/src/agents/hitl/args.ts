/**
 * TENANT-ONLY. What the head reads of a paused call's arguments before anything shows or re-reads them: the object, and which
 * values are secrets and are masked.
 */
import { isObject, Constants } from 'librechat-data-provider';

export const MASK = '••••••';
const DEPTH_MAX = 4;

const SECRET_KEY =
  /(^|[_\-.])(pass(word|wd|phrase)?|secret|token|api[_-]?key|apikey|authorization|auth|cookie|credential|bearer|otp|pin|cvv|cvc|private[_-]?key|session)s?($|[_\-.])/i;

/** Credential shapes: a key or a token written out. */
const CREDENTIAL = [
  /\b(sk|pk|rk|xox[abprs]|ghp|gho|ghs|github_pat)[-_][A-Za-z0-9_-]{16,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Long runs that are secrets when shown, and also the ids of files and records: masked where a person reads, kept where ids are compared. */
const LONG_RUN = [/\b[A-Fa-f0-9]{32,}\b/, /\b[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9])/];

export const isSecretKey = (key: string): boolean => SECRET_KEY.test(key);

/** A run of 13 to 19 digits, spaces and dashes that passes the Luhn check: a card number is what leaves when it is sent. */
function looksLikeCardNumber(value: string): boolean {
  for (const match of value.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) {
    const digits = match[0].replace(/\D/g, '');
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48;
      if (double) {
        n *= 2;
        if (n > 9) {
          n -= 9;
        }
      }
      sum += n;
      double = !double;
    }
    if (sum % 10 === 0) {
      return true;
    }
  }
  return false;
}

/** A key, a token written out or a card number: a secret whatever holds it. */
export const isCredential = (value: string): boolean =>
  CREDENTIAL.some((pattern) => pattern.test(value)) || looksLikeCardNumber(value);

/** Whether a string value is itself a secret, whatever its key. */
export function isSecretValue(value: string): boolean {
  return isCredential(value) || LONG_RUN.some((pattern) => pattern.test(value));
}

/** The arguments as an object: the interrupt carries them parsed or as a JSON string. */
export function argumentsObject(args: unknown): Record<string, unknown> {
  if (isObject(args)) {
    return args;
  }
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args);
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * What a second reader of a payment or a deletion may see of the arguments (`secondRead.ts`): secrets masked by key and by shape,
 * ids and amounts kept, since comparing them is its whole job.
 */
export function redactForReader(args: unknown): unknown {
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') {
      return CREDENTIAL.some((pattern) => pattern.test(value)) || looksLikeCardNumber(value)
        ? MASK
        : value.slice(0, 2000);
    }
    if (depth >= DEPTH_MAX) {
      return '…';
    }
    if (Array.isArray(value)) {
      return value.slice(0, 50).map((item) => walk(item, depth + 1));
    }
    if (isObject(value)) {
      return Object.fromEntries(
        Object.entries(value)
          .slice(0, 40)
          .map(([key, item]) => [key, SECRET_KEY.test(key) ? MASK : walk(item, depth + 1)]),
      );
    }
    return value;
  };
  return walk(args, 0);
}

/** The server id of `<tool>_mcp_<server>`, or undefined for any other tool. */
export function serverOfTool(toolName: string): string | undefined {
  const at = toolName.indexOf(Constants.mcp_delimiter);
  return at > 0 ? toolName.slice(at + Constants.mcp_delimiter.length) : undefined;
}
