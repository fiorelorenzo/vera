/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/mail.md.
 *
 * The words of the mails the head sends for accounts, in English and Italian, as plain text and as the same text in simple HTML. The
 * installation's name and mark head each one. No colour is set (a client draws it in its own, light or dark), no picture is fetched from
 * anywhere (the mark travels inside the message), and nothing private is ever in a subject.
 */
const LANGUAGES = ['en', 'it'];
const MARK_CID = 'mark';

const TEXTS = {
  en: {
    invite: {
      subject: 'You are invited to {app}',
      lines: [
        'You have been invited to {app}.',
        'Choose your password to get in. The link works once, until {until}.',
      ],
      action: 'Set your password',
      note: 'If you did not expect this, ignore this mail.',
    },
    invite_company: {
      subject: 'You are invited to {app}',
      lines: ['You have been invited to {app}. Sign in with your company account.'],
      action: 'Get in',
      note: 'If you did not expect this, ignore this mail.',
    },
    invite_join: {
      subject: 'You are invited to {team}',
      lines: [
        'You have been invited to {team}.',
        'You already have an account, and how you sign in stays the same. The link works once, until {until}.',
      ],
      action: 'Join',
      note: 'If you did not expect this, ignore this mail.',
    },
    guest: {
      subject: 'You are invited to {app}',
      lines: [
        'Something on {app} has been shared with you. You can read it until {guestUntil}.',
        'Choose your password to get in. The link works once, until {until}.',
      ],
      action: 'Set your password',
      note: 'If you did not expect this, ignore this mail.',
    },
    reset: {
      subject: 'Set a new password for {app}',
      lines: ['Here is the link to set a new password. It works once, until {until}.'],
      action: 'Set a new password',
      note: 'If you did not ask for it, ignore this mail: your password has not changed.',
    },
    verify: {
      subject: 'Confirm your address for {app}',
      lines: [
        'You now sign in to {app} with this address.',
        'Confirm that mail reaches you here. The link works once, until {until}.',
      ],
      action: 'Confirm this address',
      note: 'If you did not expect this, tell whoever runs {app}.',
    },
    device: {
      subject: 'New sign-in to {app}',
      lines: ['Your account was signed in to from a new device: {device}, {when}.'],
      action: 'Set a new password',
      note: 'If it was you, there is nothing to do. If it was not, set a new password now.',
    },
    device_company: {
      subject: 'New sign-in to {app}',
      lines: ['Your account was signed in to from a new device: {device}, {when}.'],
      note: 'If it was you, there is nothing to do. If it was not, tell whoever runs {app}.',
    },
    ended: {
      subject: 'Your access to {app} has ended',
      lines: ['Your access to {app} has ended. You can no longer sign in.'],
      note: 'If you think this is a mistake, write to whoever runs {app}.',
    },
    erased: {
      subject: 'Your data on {app} has been erased',
      lines: [
        'Your account and your data on {app} have been erased.',
        'What had already left {app}, such as mail you sent or cards filed on a tracker, stays with those services.',
      ],
    },
    team_invite: {
      subject: 'You are invited to a team on {app}',
      lines: [
        '{from} invites you to the team "{team}" on {app}.',
        'The invitation is for this address alone and works until {until}.',
      ],
      action: 'See the invitation',
      note: 'If you did not expect this, ignore this mail.',
    },
    team_owner: {
      subject: 'A team on {app} is yours to run',
      lines: ['The team "{team}" on {app} has lost its owner, so you are its owner now.'],
      action: 'Open {app}',
    },
    test: {
      subject: 'Test from {app}',
      lines: ['Mail from {app} works.'],
    },
    unknownDevice: 'an unknown device',
    on: '{browser} on {system}',
  },
  it: {
    invite: {
      subject: 'Sei invitato su {app}',
      lines: [
        'Sei stato invitato su {app}.',
        'Scegli la tua password per entrare. Il link vale una volta, fino al {until}.',
      ],
      action: 'Scegli la password',
      note: 'Se non te lo aspettavi, ignora questa mail.',
    },
    invite_company: {
      subject: 'Sei invitato su {app}',
      lines: ['Sei stato invitato su {app}. Accedi con il tuo account aziendale.'],
      action: 'Entra',
      note: 'Se non te lo aspettavi, ignora questa mail.',
    },
    invite_join: {
      subject: 'Sei invitato in {team}',
      lines: [
        'Sei stato invitato in {team}.',
        'Hai già un account e il modo in cui accedi resta lo stesso. Il link vale una volta, fino al {until}.',
      ],
      action: 'Entra',
      note: 'Se non te lo aspettavi, ignora questa mail.',
    },
    guest: {
      subject: 'Sei invitato su {app}',
      lines: [
        'Qualcuno ha condiviso qualcosa con te su {app}. Puoi leggerlo fino al {guestUntil}.',
        'Scegli la tua password per entrare. Il link vale una volta, fino al {until}.',
      ],
      action: 'Scegli la password',
      note: 'Se non te lo aspettavi, ignora questa mail.',
    },
    reset: {
      subject: 'Imposta una nuova password per {app}',
      lines: ['Ecco il link per impostare una nuova password. Vale una volta, fino al {until}.'],
      action: 'Imposta la password',
      note: 'Se non l’hai chiesto, ignora questa mail: la tua password non è cambiata.',
    },
    verify: {
      subject: 'Conferma il tuo indirizzo per {app}',
      lines: [
        'Ora accedi a {app} con questo indirizzo.',
        'Conferma che le mail ti arrivano qui. Il link vale una volta, fino al {until}.',
      ],
      action: 'Conferma l’indirizzo',
      note: 'Se non te lo aspettavi, avvisa chi gestisce {app}.',
    },
    device: {
      subject: 'Nuovo accesso a {app}',
      lines: ['Il tuo account è stato usato da un nuovo dispositivo: {device}, {when}.'],
      action: 'Imposta una nuova password',
      note: 'Se sei stato tu, non devi fare nulla. Se no, imposta subito una nuova password.',
    },
    device_company: {
      subject: 'Nuovo accesso a {app}',
      lines: ['Il tuo account è stato usato da un nuovo dispositivo: {device}, {when}.'],
      note: 'Se sei stato tu, non devi fare nulla. Se no, avvisa chi gestisce {app}.',
    },
    ended: {
      subject: 'Il tuo accesso a {app} è terminato',
      lines: ['Il tuo accesso a {app} è terminato. Non puoi più entrare.'],
      note: 'Se pensi che sia un errore, scrivi a chi gestisce {app}.',
    },
    erased: {
      subject: 'I tuoi dati su {app} sono stati cancellati',
      lines: [
        'Il tuo account e i tuoi dati su {app} sono stati cancellati.',
        'Quello che era già uscito da {app}, come mail inviate o schede aperte su un tracker, resta in quei servizi.',
      ],
    },
    team_invite: {
      subject: 'Ti hanno invitato in un team su {app}',
      lines: [
        '{from} ti invita nel team "{team}" su {app}.',
        'L’invito vale solo per questo indirizzo, fino al {until}.',
      ],
      action: 'Guarda l’invito',
      note: 'Se non te lo aspettavi, ignora questa mail.',
    },
    team_owner: {
      subject: 'Un team su {app} ora è affidato a te',
      lines: [
        'Il team "{team}" su {app} non ha più il suo proprietario: ora il proprietario sei tu.',
      ],
      action: 'Apri {app}',
    },
    test: {
      subject: 'Prova da {app}',
      lines: ['La posta di {app} funziona.'],
    },
    unknownDevice: 'un dispositivo sconosciuto',
    on: '{browser} su {system}',
  },
};

const languageOf = (value) => (LANGUAGES.includes(value) ? value : 'en');

const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );

/** A day and time as the person reads it, in `timeZone` when it is one the runtime knows, else in UTC; the zone is named. */
function formatWhen(date, language, timeZone) {
  const options = {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  };
  const locale = language === 'it' ? 'it-IT' : 'en-GB';
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: timeZone || 'UTC' }).format(
      date,
    );
  } catch {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(date);
  }
}

/** What a device is called, from what the browser said of itself. */
function describeDevice(language, { browser, system } = {}) {
  const words = TEXTS[languageOf(language)];
  if (browser && system) {
    return fill(words.on, { browser, system });
  }
  return browser || system || words.unknownDevice;
}

/**
 * @param {string} kind a key of `TEXTS`
 * @param {string} language `en` or `it`
 * @param {{ app: string, link?: string, mark?: boolean, until?: string, guestUntil?: string, when?: string, device?: string }} values
 * @returns {{ subject: string, text: string, html: string }}
 */
function composeMail(kind, language, values) {
  const lang = languageOf(language);
  const words = TEXTS[lang][kind];
  const lines = words.lines.map((line) => fill(line, values));
  const note = words.note ? fill(words.note, values) : '';
  const action = values.link && words.action ? fill(words.action, values) : '';
  const subject = fill(words.subject, values);

  const text = [values.app, ...lines, ...(action ? [`${action}: ${values.link}`] : []), note]
    .filter(Boolean)
    .join('\n\n');

  const image = values.mark
    ? `<img src="cid:${MARK_CID}" width="32" height="32" alt="" style="vertical-align:middle;margin-right:8px">`
    : '';
  const html = [
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    /* A client in dark draws its own dark page and ink: nothing here sets a colour. */
    '<meta name="color-scheme" content="light dark">',
    `<title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin:0;font-family:sans-serif;font-size:16px;line-height:1.5">',
    '<div style="max-width:480px;margin:0 auto;padding:24px 16px">',
    `<p>${image}<strong style="vertical-align:middle">${escapeHtml(values.app)}</strong></p>`,
    ...lines.map((line) => `<p>${escapeHtml(line)}</p>`),
    ...(action
      ? [
          `<p><a href="${escapeHtml(values.link)}" style="font-weight:bold">${escapeHtml(action)}</a></p>`,
          `<p style="font-size:13px;word-break:break-all">${escapeHtml(values.link)}</p>`,
        ]
      : []),
    ...(note ? [`<p style="font-size:13px">${escapeHtml(note)}</p>`] : []),
    '</div></body></html>',
  ].join('');

  return { subject, text, html };
}

module.exports = { LANGUAGES, MARK_CID, composeMail, describeDevice, formatWhen, languageOf };
