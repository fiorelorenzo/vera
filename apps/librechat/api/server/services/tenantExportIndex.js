/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("A person's own export").
 *
 * The page that opens an export: what each part holds, every file, and what is left out and why. Its words are here, in the person's language: a name for
 * each store of `src/erasure/registry.mjs` the export gives (`STORES`), and a reason for each it does not (`WITHHELD`). The registry's test reads both.
 * Plain HTML with nothing to fetch, so it opens from the unpacked folder in any browser.
 */
const TEXTS = {
  en: {
    title: 'Your data in Vera',
    wholeTitle: 'An installation of Vera',
    wholeIntro:
      'Everything this installation holds, as of {date}: each person in a folder of their own under people/, what is the team’s under team/. Text is Markdown, JSON and CSV: nothing here needs Vera to be read.',
    wholeOthers:
      'It holds what every person wrote and remembered, private chats included: keep it as such. team/to-type-again.md lists what has to be typed again.',
    intro:
      'Everything Vera holds that is yours, as of {date}. Text is Markdown, JSON and CSV, and your files are as they were: nothing here needs Vera to be read.',
    never:
      'Never included: passwords, tokens, keys, cookies and what a password vault holds. An account or a connector is named, its secret is not.',
    others:
      'What belongs to other people is not here: of a chat project or page you share with others, only what is yours.',
    partsTitle: 'What is in it',
    nothing: 'nothing of yours',
    off: 'switched off here, so not included',
    filesTitle: 'Every file',
    bigTitle: 'Left out: over the export’s limit of size or of files',
    more: 'and {number} more',
    tools: 'What tools answered is in your chats as it was shown there.',
    leftTitle: 'Left out, and why',
    TEAM: {
      team: 'Teams, groups, agents and chat projects',
      configuration: 'Settings and their history',
      'team-skills': 'The team’s skills',
      'group-memory': 'The shared memory',
      'team-projects': 'Project pages',
    },
    STORES: {
      account:
        'Your account, settings, devices you signed in from, names of your keys, apps you let in',
      chats:
        'Chats (Markdown and JSON), attached files and pictures, shared links, tags, presets, memory notes, scheduled chats',
      creations: 'Agents, prompts, skills, connectors and actions you made in the chat',
      'shared-projects': 'Your chat projects',
      grants: 'Your groups, role grants and the guests you invited',
      usage: 'What you spent and your balance',
      machines: 'Your paired machines and the calls made on them',
      channels: 'Chat channels linked to you',
      memory: 'What Vera remembers about you',
      'shared-memory': 'What you added to the shared memory',
      files: 'Your files in the workspace, and what is in its trash',
      'sandbox-logs': 'The addresses your code runs reached',
      artifacts: 'Artifacts you published',
      pages: 'Saved drafts and documents',
      projects: 'Project pages with their history',
      skills: 'Your skills, rules and machine notes',
      watches: 'Addresses you watch',
      plans: 'Plans you started',
      questions: 'Questions waiting for you',
      'delegated-work': 'Cards you handed to Vera Code',
      browsers: 'Names of your browser profiles',
      'linked-accounts': 'Accounts you linked',
      connectors: 'Your own connectors and agents',
      roster: 'Your roles and grants',
    },
    WITHHELD: {
      devices: 'The push addresses of your devices: they are keys that reach them.',
      'sealing-keys': 'The key your own secrets are sealed with: a key, not anything you wrote.',
      'head-audit': 'The audit record of changes to access: it names other people.',
      'data-export': 'This export itself: it is removed when it expires.',
      'code-reports':
        'Research on code, held in memory for minutes: its answers are in your chats.',
      'research-allowance': 'The count of the research you did in the last hour.',
      'config-history': 'Earlier versions of the configuration: they hold everybody’s entries.',
      records: 'The audit record of the installation: it names other people.',
      'scheduled-notices': 'Which notifications were already sent.',
      'usage-alerts': 'Which usage alerts were already sent.',
      'sign-ins-in-flight': 'Unfinished sign-ins, kept without any name.',
      'repository-copies': 'Copies of linked repositories: they are the repositories’ own content.',
      backups: 'Backups: one encrypted file of everybody’s data.',
      logs: 'Service logs: they name other people and are not sorted by person.',
      outside:
        'What outside services received, such as messages sent or cards on a tracker: ask them for it.',
      'their-machines': 'Copies on machines you paired: they are already yours.',
      plumbing: 'The configuration and working files of the installation.',
    },
  },
  it: {
    title: 'I tuoi dati in Vera',
    wholeTitle: 'Un’installazione di Vera',
    wholeIntro:
      'Tutto quello che questa installazione conserva, al {date}: ogni persona in una cartella sotto people/, quello che è della squadra sotto team/. I testi sono in Markdown, JSON e CSV: per leggerli Vera non serve.',
    wholeOthers:
      'Contiene quello che ogni persona ha scritto e fatto ricordare, chat private comprese: conservala come tale. team/to-type-again.md elenca cosa va digitato di nuovo.',
    intro:
      'Tutto quello di tuo che Vera conserva, al {date}. I testi sono in Markdown, JSON e CSV e i tuoi file sono com’erano: per leggerli Vera non serve.',
    never:
      'Non ci sono mai: password, token, chiavi, cookie e le voci di un gestore di password. Un account o un connettore è nominato, il suo segreto no.',
    others:
      'Quello che è di altre persone non c’è: di un progetto o di una pagina che condividi con altri, solo la tua parte.',
    partsTitle: 'Cosa c’è dentro',
    nothing: 'niente di tuo',
    off: 'spento qui, quindi non incluso',
    filesTitle: 'Tutti i file',
    bigTitle: 'Lasciato fuori: oltre il limite di dimensione o di file dell’esportazione',
    more: 'e altri {number}',
    tools: 'Le risposte degli strumenti sono nelle tue chat così come le hai viste.',
    leftTitle: 'Lasciato fuori, e perché',
    TEAM: {
      team: 'Squadre, gruppi, agenti e progetti',
      configuration: 'Impostazioni e loro cronologia',
      'team-skills': 'Le skill della squadra',
      'group-memory': 'La memoria condivisa',
      'team-projects': 'Pagine dei progetti',
    },
    STORES: {
      account:
        'Il tuo account, le impostazioni, i dispositivi con cui sei entrato, i nomi delle tue chiavi, le app che hai lasciato entrare',
      chats:
        'Chat (Markdown e JSON), file allegati e immagini, link condivisi, etichette, preimpostazioni, note di memoria, chat programmate',
      creations: 'Agenti, prompt, skill, connettori e azioni che hai creato nella chat',
      'shared-projects': 'I tuoi progetti di chat',
      grants: 'I tuoi gruppi, i permessi e gli ospiti che hai invitato',
      usage: 'Quanto hai speso e il tuo saldo',
      machines: 'Le tue macchine abbinate e le chiamate fatte su di esse',
      channels: 'I canali di chat collegati a te',
      memory: 'Quello che Vera ricorda di te',
      'shared-memory': 'Quello che hai aggiunto alla memoria condivisa',
      files: 'I tuoi file nell’area di lavoro e quelli nel suo cestino',
      'sandbox-logs': 'Gli indirizzi raggiunti dalle esecuzioni del tuo codice',
      artifacts: 'Gli artefatti che hai pubblicato',
      pages: 'Bozze e documenti salvati',
      projects: 'Le pagine dei progetti con la loro cronologia',
      skills: 'Le tue skill, regole e note delle macchine',
      watches: 'Gli indirizzi che tieni d’occhio',
      plans: 'I piani che hai avviato',
      questions: 'Le domande in attesa di una tua risposta',
      'delegated-work': 'Le card che hai affidato a Vera Code',
      browsers: 'I nomi dei tuoi profili del browser',
      'linked-accounts': 'Gli account che hai collegato',
      connectors: 'I tuoi connettori e i tuoi agenti',
      roster: 'I tuoi ruoli e permessi',
    },
    WITHHELD: {
      devices: 'Gli indirizzi push dei tuoi dispositivi: sono chiavi per raggiungerli.',
      'sealing-keys':
        'La chiave con cui sono sigillati i tuoi segreti: è una chiave, non qualcosa che hai scritto.',
      'head-audit': 'Il registro delle modifiche agli accessi: nomina altre persone.',
      'data-export': 'Questa stessa esportazione: viene rimossa quando scade.',
      'code-reports':
        'Le ricerche sul codice, tenute in memoria per pochi minuti: le risposte sono nelle tue chat.',
      'research-allowance': 'Il conteggio delle ricerche fatte nell’ultima ora.',
      'config-history': 'Le versioni precedenti della configurazione: contengono le voci di tutti.',
      records: 'Il registro delle operazioni dell’installazione: nomina altre persone.',
      'scheduled-notices': 'Quali notifiche sono già state inviate.',
      'usage-alerts': 'Quali avvisi sui consumi sono già stati inviati.',
      'sign-ins-in-flight': 'Accessi non conclusi, conservati senza alcun nome.',
      'repository-copies': 'Le copie dei repository collegati: sono il contenuto dei repository.',
      backups: 'I backup: un unico file cifrato con i dati di tutti.',
      logs: 'I log dei servizi: nominano altre persone e non sono divisi per persona.',
      outside:
        'Quello che hanno ricevuto i servizi esterni, come messaggi inviati o card su un tracker: chiedilo a loro.',
      'their-machines': 'Le copie sulle macchine che hai abbinato: sono già tue.',
      plumbing: 'La configurazione e i file di lavoro dell’installazione.',
    },
  },
};

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (text) => String(text).replace(/[&<>"]/g, (char) => ENTITIES[char]);
const href = (name) => name.split('/').map(encodeURIComponent).join('/');

/**
 * @param {{
 *   language?: string, date: Date, parts: Array<{ id: string, state: 'done' | 'nothing' | 'off' }>, withheld: string[],
 *   files: Array<{ name: string }>, skipped: Array<{ name: string }>, unnamed?: number,
 * }} export_
 * @returns {string}
 */
function indexPage({
  language,
  date,
  parts,
  withheld,
  files,
  skipped,
  unnamed = 0,
  whole = false,
}) {
  const lang = TEXTS[language] ? language : 'en';
  const words = TEXTS[lang];
  const list = (items) => `<ul>\n${items.join('\n')}\n</ul>`;
  const section = (title, items) =>
    items.length > 0 ? `<h2>${escape(title)}</h2>\n${list(items)}` : '';
  const said = parts.map(({ id, state }) => {
    const note = state === 'done' ? '' : ` <span>(${escape(words[state])})</span>`;
    return `<li>${escape(words.STORES[id] ?? words.TEAM[id] ?? id)}${note}</li>`;
  });
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(whole ? words.wholeTitle : words.title)}</title>
<style>
:root { color-scheme: light dark; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; overflow-wrap: anywhere; }
span { opacity: 0.7; }
</style>
</head>
<body>
<h1>${escape(whole ? words.wholeTitle : words.title)}</h1>
<p>${escape((whole ? words.wholeIntro : words.intro).replace('{date}', date.toISOString().slice(0, 10)))}</p>
<p>${escape(words.never)}</p>
<p>${escape(whole ? words.wholeOthers : words.others)}</p>
<p>${escape(words.tools)}</p>
${section(words.partsTitle, said)}
${section(
  words.filesTitle,
  files.map(({ name }) => `<li><a href="${href(name)}">${escape(name)}</a></li>`),
)}
${section(words.bigTitle, [
  ...skipped.map(({ name }) => `<li>${escape(name)}</li>`),
  ...(unnamed > 0 ? [`<li>${escape(words.more.replace('{number}', String(unnamed)))}</li>`] : []),
])}
${section(
  words.leftTitle,
  withheld.filter((id) => words.WITHHELD[id]).map((id) => `<li>${escape(words.WITHHELD[id])}</li>`),
)}
</body>
</html>
`;
}

module.exports = { TEXTS, indexPage };
