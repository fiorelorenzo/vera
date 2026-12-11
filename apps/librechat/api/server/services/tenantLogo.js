/**
 * TENANT-ONLY. Never goes upstream.
 *
 * A logo (LOR-785) on its way from a host service (the Settings service's connector and site logos, the live browser service's site
 * logos) to the person's page: bytes, never JSON, so the page shows them through an `<img>`. What the host service sends is not trusted to
 * be a picture: only the six types a logo can be, at most 128 KB, and always with the headers that keep it inert wherever it is opened (a
 * type nobody can sniff into another, a policy that loads and runs nothing, an inline file name). Everything else is the app's 404, so the
 * page draws the letter mark and never a broken image. Served from the head's own origin, behind the session's own auth: the page asks the
 * head, never the site.
 */
const LOGO_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/x-icon',
  'image/svg+xml',
]);
const MAX_LOGO_BYTES = 128 * 1024;

/**
 * @param {Response} upstream the host service's answer (a `fetch` Response)
 * @param {import('express').Response} res
 * @returns {Promise<import('express').Response>}
 */
async function sendLogo(upstream, res) {
  const type = (upstream.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!upstream.ok || !LOGO_TYPES.has(type)) {
    await upstream.body?.cancel();
    return res.status(404).json({ error: 'no logo' });
  }
  const bytes = Buffer.from(await upstream.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES) {
    return res.status(404).json({ error: 'no logo' });
  }
  res.setHeader('Content-Type', type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  res.setHeader('Content-Disposition', 'inline; filename="logo"');
  // Private to this person's browser and short: a logo that changes (a new key, a site's new icon) is not stuck for a day.
  res.setHeader('Cache-Control', 'private, max-age=300');
  return res.send(bytes);
}

module.exports = { sendLogo, LOGO_TYPES, MAX_LOGO_BYTES };
