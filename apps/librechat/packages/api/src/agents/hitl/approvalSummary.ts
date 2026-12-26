import type { ApprovalSummary } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import { argumentsObject } from './card';

/**
 * The summary the approval ledger keeps for a decision (docs/develop/head/approval-ledger.md). Drawn by code from the same facts the card's
 * band shows, by argument name, and only the closed fields of `ApprovalSummary`: how many recipients and their domains, an amount, a
 * page's host, a file's name and size. A field that is not one of those (a message body, a subject, document text) is never read, so it
 * cannot reach the ledger however the model words it.
 */

const RECIPIENT_KEY = /^(to|cc|bcc|recipients?|email|emails|attendees|invitees|destinatar\w*)$/i;
const AMOUNT_KEY = /(^|[_-])(amount|total|price|importo|sum|cost|fee)$/i;
const PAGE_KEY = /^(url|uri|href|link|page|site|domain|origin)$/i;
const FILE_KEY = /^(files?|paths?|file_?names?|attachments?)$/i;
const MAX_DOMAINS = 3;
const MAX_ITEMS = 200;
const MAX_FILE_NAME = 100;
const MAX_AMOUNT = 24;
const ADDRESS = /([^\s<>,;"']+)@([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,})/g;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const AMOUNT = /^[€$£]?\s?-?\d[\d.,' ]*\s?(?:[A-Za-z]{3}|[€$£])?$/;

/** The scalars of an argument: a string, a number, or the strings (or `email`/`address` fields) of a list. */
function scalars(value: unknown): string[] {
  const items = Array.isArray(value) ? value.slice(0, MAX_ITEMS) : [value];
  const out: string[] = [];
  for (const item of items) {
    const scalar =
      typeof item === 'object' && item !== null && !Array.isArray(item)
        ? ((item as Record<string, unknown>).email ?? (item as Record<string, unknown>).address)
        : item;
    if (typeof scalar === 'string') {
      out.push(scalar);
    } else if (typeof scalar === 'number') {
      out.push(String(scalar));
    }
  }
  return out;
}

function recipientsOf(args: Record<string, unknown>): ApprovalSummary['recipients'] {
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const [name, value] of Object.entries(args)) {
    if (!RECIPIENT_KEY.test(name)) {
      continue;
    }
    for (const text of scalars(value)) {
      const matches = [...text.matchAll(ADDRESS)];
      if (matches.length === 0) {
        const bare = text.trim();
        if (bare !== '' && bare.length <= 40 && !seen.has(bare)) {
          seen.add(bare);
        }
        continue;
      }
      for (const [, local, domain] of matches) {
        const key = `${local}@${domain}`.toLowerCase();
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        const host = domain.toLowerCase();
        if (!domains.includes(host)) {
          domains.push(host);
        }
      }
    }
  }
  return seen.size === 0 ? undefined : { count: seen.size, domains: domains.slice(0, MAX_DOMAINS) };
}

function amountOf(args: Record<string, unknown>): string | undefined {
  for (const [name, value] of Object.entries(args)) {
    if (!AMOUNT_KEY.test(name) || (typeof value !== 'string' && typeof value !== 'number')) {
      continue;
    }
    const text = String(value).trim();
    if (text.length <= MAX_AMOUNT && AMOUNT.test(text)) {
      const currency = args.currency;
      return typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency) && /\d$/.test(text)
        ? `${text} ${currency.toUpperCase()}`
        : text;
    }
  }
  return undefined;
}

function hostOf(args: Record<string, unknown>): string | undefined {
  for (const [name, value] of Object.entries(args)) {
    if (!PAGE_KEY.test(name) || typeof value !== 'string') {
      continue;
    }
    const text = value.trim();
    try {
      const host = new URL(text).hostname.toLowerCase();
      if (host !== '') {
        return host;
      }
    } catch {
      if (HOSTNAME.test(text.toLowerCase()) && text.includes('.') && text.length <= 253) {
        return text.toLowerCase();
      }
    }
  }
  return undefined;
}

/** A file's own name: the head's verified `files` first (name and size), else a file-named argument that is a single path. */
function fileOf(
  args: Record<string, unknown>,
  files: Agents.ToolApprovalFile[] | undefined,
): ApprovalSummary['file'] {
  const verified = files?.find((file) => typeof file.name === 'string' && file.name !== '');
  if (verified?.name != null) {
    return {
      name: verified.name.slice(0, MAX_FILE_NAME),
      ...(typeof verified.sizeBytes === 'number' && { sizeBytes: verified.sizeBytes }),
    };
  }
  for (const [name, value] of Object.entries(args)) {
    if (!FILE_KEY.test(name)) {
      continue;
    }
    const [text] = scalars(value);
    if (text == null || text.length > 260 || /[\r\n\t]/.test(text)) {
      continue;
    }
    const base = text.split(/[\\/]/).pop()?.trim() ?? '';
    if (base !== '' && base.length <= MAX_FILE_NAME && /\.[A-Za-z0-9]{1,8}$/.test(base)) {
      return { name: base };
    }
  }
  return undefined;
}

/** The summary of one paused call, or undefined when its arguments carry none of the facts. */
export function buildApprovalSummary(request: {
  arguments?: unknown;
  files?: Agents.ToolApprovalFile[];
}): ApprovalSummary | undefined {
  const args = argumentsObject(request.arguments);
  const recipients = recipientsOf(args);
  const amount = amountOf(args);
  const host = hostOf(args);
  const file = fileOf(args, request.files);
  const summary: ApprovalSummary = {
    ...(recipients && { recipients }),
    ...(amount && { amount }),
    ...(host && { host }),
    ...(file && { file }),
  };
  return Object.keys(summary).length === 0 ? undefined : summary;
}
