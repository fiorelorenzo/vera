/**
 * TENANT-ONLY. Never goes upstream: see docs/head/mail.md ("The sender's domain").
 *
 * The DNS records a sender's domain needs so mail is not taken for a forgery, and whether they are there, asked when the person asks.
 * SPF and DMARC are read by their well known names; a DKIM key sits under a selector only the mail service knows, so it is checked when
 * the selector is given. Nothing here judges whether SPF covers the sending server: that takes the server's addresses.
 */
const { Resolver } = require('node:dns').promises;

const DOMAIN = /^(?=.{1,253}$)([a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,63}$/i;
const SELECTOR = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const MISSING = new Set(['ENOTFOUND', 'ENODATA']);

/** The TXT records at `name`, each joined from its chunks; an empty list for a name with none. */
async function txt(resolver, name) {
  try {
    return (await resolver.resolveTxt(name)).map((chunks) => chunks.join(''));
  } catch (error) {
    if (MISSING.has(error.code)) {
      return [];
    }
    throw error;
  }
}

async function checkOne(resolver, names, matches, judge) {
  try {
    for (const name of names) {
      const found = (await txt(resolver, name)).filter(matches);
      if (found.length > 0) {
        return { state: found.length > 1 ? 'several' : judge(found[0]), found: found[0] };
      }
    }
    return { state: 'missing' };
  } catch {
    return { state: 'unknown' };
  }
}

/** A DMARC policy is inherited from the parents of a domain that has none of its own. */
function dmarcNames(domain) {
  const labels = domain.split('.');
  return labels
    .slice(0, Math.max(1, labels.length - 1))
    .map((_, i) => `_dmarc.${labels.slice(i).join('.')}`);
}

/**
 * @param {{ from: string, dkimSelector?: string }} mail
 * @param {{ resolver?: { resolveTxt: (name: string) => Promise<string[][]> } }} [deps]
 * @returns {Promise<{ domain: string, records: Array<{ id: 'spf' | 'dkim' | 'dmarc', name: string, value: string | null,
 *   state: 'ok' | 'missing' | 'several' | 'weak' | 'unknown' | 'no_selector', found?: string }> } | null>} null for an address with no domain
 */
async function checkDns({ from, dkimSelector }, { resolver } = {}) {
  const domain = String(from ?? '')
    .split('@')[1]
    ?.toLowerCase();
  if (!domain || !DOMAIN.test(domain)) {
    return null;
  }
  const dns = resolver ?? new Resolver({ timeout: 4000, tries: 2 });
  const selector = SELECTOR.test(dkimSelector ?? '') ? dkimSelector : '';

  const [spf, dkim, dmarc] = await Promise.all([
    checkOne(
      dns,
      [domain],
      (record) => /^v=spf1(\s|$)/i.test(record),
      (record) => (/(^|\s)\+?all(\s|$)/i.test(record) ? 'weak' : 'ok'),
    ),
    selector
      ? checkOne(
          dns,
          [`${selector}._domainkey.${domain}`],
          (record) => /(^|;)\s*p=/i.test(record),
          /* An empty `p=` is a key taken back. */
          (record) => (/(^|;)\s*p=\s*[A-Za-z0-9+/]/i.test(record) ? 'ok' : 'missing'),
        )
      : { state: 'no_selector' },
    checkOne(
      dns,
      dmarcNames(domain),
      (record) => /^v=DMARC1\s*;/i.test(record),
      () => 'ok',
    ),
  ]);

  return {
    domain,
    records: [
      { id: 'spf', name: domain, value: 'v=spf1 include:<mail service> ~all', ...spf },
      {
        id: 'dkim',
        name: `${selector || '<selector>'}._domainkey.${domain}`,
        value: null,
        ...dkim,
      },
      {
        id: 'dmarc',
        name: `_dmarc.${domain}`,
        value: `v=DMARC1; p=none; rua=mailto:${from}`,
        ...dmarc,
      },
    ],
  };
}

module.exports = { checkDns };
