// The handful of phrases the dispatch/escalation harness posts directly into a LibreChat
// conversation itself, never through the model: the run-started and run-finished lines
// `dispatch.mjs` posts around a worker's life (LOR-334), and the handoff-closed/handoff-
// expired lines `escalation/handoff.mjs` posts around a browser handoff (LOR-248/LOR-249).
// Nothing about `render-prompt.mjs`'s persona rule ("Answer in ${language} unless the person
// you are answering writes another language") reaches these: that rule lives in the prompt
// the model reads, and these lines are never seen by a model at all, so they defaulted to
// English regardless of the tenant reading them (reported 2026-09-22: the first thing the owner
// read about the very run this issue itself asked for was "started on `assistant`,
// branch ...", in English, inside an Italian conversation).
//
// Keyed the same way `render-prompt.mjs`'s own `languageName` reduces a BCP 47 tag (the
// lowercased primary subtag: "it-IT" and "it" both resolve to "it"), so a tenant's `locale`
// field drives both without a second convention. Unlike `languageName`, this table has to
// carry full phrases, not language names, so it only holds the locales an actual tenant uses
// today (`it`) plus `en`, the fallback for anything else: a wrapper phrase this table does not
// carry should read as plain English, never throw and never block the underlying event (a
// run starting or finishing) on a translation that does not exist yet.
//
// `clipReadable` and `clipToBytes` exist because the started/finished lines used to build
// their own clip with a bare `s.slice(0, n) + "..."`: a character-count cut with no regard for
// where a word ends, so a long task description or worker report reads as if it just stopped
// mid-word ("Usa le skill del..."), and the trailing "..." is indistinguishable from the
// author's own ellipsis, so a reader cannot tell "the sentence trails off" from "content is
// missing" (LOR-463: a worker's own final report, and the task description that started the
// same run, both cut this way in one live conversation, read by the owner as a broken/truncated
// message). The counts themselves (120, 1200) were not derived from anything either: the only
// real bounds on a chat line are the ones the transport imposes, so `clipToBytes` takes those
// bounds (see `librechat-say.mjs`) and nothing here picks a length by feel.
const STRINGS = {
  en: {
    started: (id, repo, branch, what) => `Assignment **${id}** started on \`${repo}\`, branch \`${branch}\`: ${what}`,
    // A research assignment has no repo and no branch.
    startedResearch: (id, what) => `Research assignment **${id}** started: ${what}`,
    outcomeFinished: "finished",
    outcomeFailed: (exitCode) => (exitCode === 130 ? "stopped" : `failed (exit ${exitCode})`),
    finished: (id, outcome, elapsed, subject) => `Assignment **${id}** ${outcome}${elapsed ? ` after ${elapsed}` : ""}: ${subject}`,
    // A research run's id names nothing the person knows (its card is in the same thread), and the noun is the research itself. The lead is the heading without its subject, which a push leads with.
    finishedResearchLead: (exitCode, elapsed) => `Research ${exitCode === 0 ? "finished" : exitCode === 130 ? "stopped" : `failed (exit ${exitCode})`}${elapsed ? ` after ${elapsed}` : ""}`,
    finishedResearch: (exitCode, elapsed, subject) => `${STRINGS.en.finishedResearchLead(exitCode, elapsed)}: ${subject}`,
    noReport: "No report was produced. Its trace is in `run_output`.",
    // Said under a report the chat message carries only the start of (`finish-notice.mjs`).
    reportExcerpt: "This is the start of the report: the whole of it, with its sources, is in the agents panel.",
    // LOR-569: the words around a tenant's own name. `legal` are the two page titles
    // (`render-legal.mjs`: "<word> · <persona>"); `pushTitle` is the title of a push whose caller
    // named no sender and whose tenant has no persona name to stand in (`librechat-say.mjs`).
    legal: { privacy: "Privacy", terms: "Terms" },
    pushTitle: "Assistant",
    // LOR-706: the push the budget guard sends once per window and threshold. `window` is the window's own name.
    usageAlert: {
      spend: "Pay-per-use spending",
      window: { "5h": "5-hour window", "7d": "weekly window", "30d": "30-day window", extra: "extra usage", budget: "allowance" },
      title: (persona) => `${persona} · usage limit`,
      body: ({ provider, window, percent, reset, who }) => `${who ? `${who}: ` : ""}${provider} is at ${percent}% of its ${window}${reset ? `, which resets at ${reset}` : ""}. Nothing is stopped.`,
    },
    // LOR-783: what the installation's own check pushes (`cli/lib/self-monitor.mjs`). `reason` is the check's own sentence, as `doctor` words it, and is never reworded.
    health: {
      title: (persona) => `${persona} · installation check`,
      down: (what, reason) => `${what} is not working: ${reason}.`,
      downMany: (count) => `${count} parts of the installation are not working:`,
      up: (what) => `${what} is working again.`,
      upMany: (count) => `${count} parts of the installation are working again:`,
      more: (count) => `and ${count} more`,
    },
    // LOR-617: the push for a new artifact (`escalation/artifacts-watch.mjs`): the sender line is the
    // persona's name plus this, the body is the artifact's title and its project.
    artifact: {
      from: (persona) => `${persona} · new artifact to look at`,
      body: (title, project) => (project ? `${title} (${project})` : title),
    },
    handoffClosed: (profile, resolution, assistantWaits = false) =>
      `Handoff on \`${profile}\` closed: ${resolution ?? "answered"}. ${assistantWaits ? "Write here to pick it up." : "Resuming."}`,
    // `byPerson`: the person's own "take control" in the browser panel (LOR-652). Nothing else asked for
    // that screen, so nothing is blocked, and `profile` is then the name the panel shows for it.
    handoffExpired: (profile, { byPerson = false } = {}) =>
      byPerson
        ? `Control of the ${profile} browser expired with no answer; the screen is closed.`
        : `Handoff on \`${profile}\` expired with no answer; the screen is closed. Whatever asked for it is blocked.`,
    // LOR-522, LOR-672: the line a password request is announced with: the gate's question, so the push's first
    // paragraph. The card the person types into is the head's own (client locales).
    secretAsk: (profile, host, label) =>
      `A password is needed for ${host} (${profile} profile). The assistant calls it "${label}", which is its own word and not checked. Enter it in the app, in the request's card, not in the chat.`,
    // LOR-568: what the escalation service says to the owner (the gate's task, the handoff page)
    // and to the voice (refusals it relays). `owner` is the tenant's `owner.name`
    // or `null`; `who(owner)` names them, never a literal first name, so a client tenant's voice
    // is never pointed at the wrong person.
    escalation: {
      who: (owner) => owner ?? "the owner",
      to: (owner) => owner ?? "the owner",
      handoffQuestion: (profile, reason) => `Take over the screen: I need you in the browser (${profile} profile): ${reason}\n\nOpen the browser panel in the app and take the screen. When you have finished, press "I'm done".`,
      handoffOptions: ["I'm done"],
      humanHasControl: (who, reason) => `This browser is being driven by ${who} through a handoff (${reason}). Do not click, type or navigate while they have it; wait until they say they are done or the handoff ends, then take a fresh snapshot.`,
      snapshotRequired: "A handoff on this browser ended since you last read the page, so what you remember of it is stale. Call take_snapshot, then act on what it shows.",
      challengeReason: (signal, profile) => `a bot challenge (${signal}) is blocking the page in the ${profile} profile; solve it, then reply that you are done`,
      challengeWall: (signal, lead, waiting, who) => `Bot challenge detected on this page (${signal}). ${lead}. I did not touch the challenge and you must not: `
        + `do not click it, retry the navigation, reload, or look for a way around it.`
        + (waiting ? ` Tell ${who} you are waiting, and carry on only once they say they are done.` : ""),
      challengeNoProfile: (who) => `I could not tell which browser profile this is, so no handoff could be raised. Tell ${who} there is a bot challenge and stop; do not try to solve it`,
      challengeAlreadyOpen: "A handoff for this profile is already open on the phone or was closed a moment ago, so no new one was raised",
      challengeNotRaised: (reason, who) => `A handoff could not be raised (${reason}). Tell ${who} there is a bot challenge and stop; do not try to solve it`,
      challengeRaised: (who) => `A handoff was raised and ${who} has been notified on their phone to solve it`,
      auditUnavailable: "the decision log could not be written, and nothing runs that cannot be recorded",
      declined: (who) => `${who} already declined this action, and rewording the call does not make it a different action; no new question was sent. Stop, and explain what you were trying to do`,
      // A gated browser call is asked in the chat (the card's question, answered through the head's
      // tool-approval pause), never on a page of this service. `confirmActions` names the action on
      // the push line (the card's own button labels live in the client's locale files).
      // `chatAsk` is the sentence under the card's question, `chatWillAsk` what the model reads when a call comes back
      // without a yes, `chatPush` the notification line.
      chatAsk: (reason) => `It involves ${reason}, so I am checking with you first.`,
      chatPush: (verb, host) => `Question, tap to answer in the chat: OK to ${verb} on ${host}?`,
      chatWillAsk: (who) => `The chat asks ${who} before this action. Call it again exactly as before: the chat will show ${who} the question and wait for the answer.`,
      chatLabelsStale: (who) => `The guard could not ask ${who} about this action: its picture of the page was out of date. It has been refreshed. Call take_snapshot, then repeat the same action once; the chat will then ask ${who}.`,
      chatNotInChat: (who) => `This action needs a yes from ${who}, and only the chat can ask for it; this run is not in the chat. Do not retry or look for another route: say what you were about to do and stop.`,
      chatMalformed: "the guard could not read the request, so the action did not run",
      chatNoProfile: "this browser profile is not available to this account, so the action did not run. Do not try again or look for another route",
      chatAlreadyAsked: "this same action is already waiting for an answer in the chat, so no second question was sent. Do not call it again: wait for the answer and tell the person what you are waiting for",
      chatAlreadyAnswered: "this action was already answered in the chat and that answer has been used, so no new question was sent. If it still needs doing, say so and call it again as a new action",
      confirmActions: {
        click: { verb: "click" },
        drag: { verb: "drag an item" },
        fill: { verb: "fill in a field" },
        fill_form: { verb: "fill in a form" },
        type_text: { verb: "type some text" },
        press_key: { verb: "press a key" },
        upload_file: { verb: "upload a file" },
        handle_dialog: { verb: "answer a dialog" },
        evaluate_script: { verb: "run a script" },
        navigate_page: { verb: "open a page" },
        fill_secret: { verb: "enter the password" },
      },
      confirmDefault: { verb: "go ahead" },
      confirmReasons: {
        liveMode: "switching a service to live mode",
        payoutOrBank: "payouts or bank details",
        refund: "a refund",
        deletion: "deleting something",
        keyRotation: "keys or credentials",
        sendOnBehalf: "sending something in your name",
        purchase: "a purchase or a payment",
        moneySurfaceAction: "a page about payments, billing or sensitive settings",
        unresolvedElement: "an element on the page that the guard could not read",
        moneyActionPage: "a page where a payment, a deletion or a key change is confirmed",
      },
      confirmReasonDefault: "a sensitive action",
      requiresProfile: "requestHandoff requires a profile (see the browser profiles list; never invent one)",
      requiresReason: "requestHandoff requires a one-line reason: what it is for and what the person is expected to do",
      pageMustBeHttp: "requestHandoff: page must be an http(s) URL",
      unreachable: "escalation service unreachable, failing closed: a handoff with no reply path is a browser left open for nothing",
      alreadyOpen: (profile, requestedBy, deadline, reason) => `a handoff is already open for ${profile} (requested by ${requestedBy}, expires ${deadline}): ${reason}`,
      handoffFailed: (message) => `browser handoff failed (${message})`,
      gateFailed: (message) => `gate creation failed (${message}), handoff revoked rather than left open with no way to close it`,
      noneOpen: "no handoff is open",
      panelRequired: "a handoff is shown in the browser panel, which is off for this installation (features.browserPanel), so nothing was opened",
      // Another person's handoff holds the one slot (several users): nothing of it is told.
      slotBusy: "the browser handoff is in use right now, try again in a few minutes",
      // The two answers a dispatched worker's permission question offers the owner (worker-supervisor).
      workerGateAllow: "Yes, allow",
      workerGateDeny: "No",
      // The two answers to the question a push that would publish changed agent configuration (.mcp.json, .claude/, ...) raises (LOR-731).
      workerConfigPushAnyway: "Push it anyway",
      workerConfigDrop: "Drop those changes",
      // The reason a handoff started from the browser panel's "take control" shows on the phone and on the screen's gate.
      panelHandoffReason: "Taking control of this browser from the browser panel",
      notAssistants: (requestedBy, deadline) => `the open handoff was requested by ${requestedBy}, not by the assistant; it closes when it is answered or at ${deadline}`,
      otherProfile: (profile) => `the open handoff is on another profile (${profile}); this one has none open`,
      notRevoked: (message, deadline) => `the screen could not be closed (${message}); it is still open and expires at ${deadline}`,
    },
    // What a dispatched worker's permission question says to the person (`harness-local/worker-supervisor.mjs`, LOR-744, LOR-1120):
    // the action in plain words, never a tool or a run id. The command itself is shown under the question, as the agent wrote it.
    worker: {
      // omp's own approval question (`harness-local/approval-prompt.mjs`): the action in plain words, why omp asks in the person's settings' terms, and the command or the call as the agent wrote it under it.
      approval: {
        question: (what, why, detail) => `A coding agent asks before it ${what}${why ? ` (${why})` : ""}.\n\n${detail}`,
        what: { execute: "runs a command", edit: "changes a file", delete: "deletes a file", move: "moves a file", read: "reads files", search: "searches files", fetch: "reads the web", other: "uses a tool" },
        why: {
          mode: "your approval settings ask before this kind of action",
          pattern: (rule) => `a command that always asks: ${rule}`,
          restricted: (folder) => `a folder that always asks: ${folder}`,
          critical: "the command looks destructive",
          target: "this file or folder has not been approved yet",
          other: (reason) => reason,
        },
        forSession: "Yes, and do not ask again for this in this assignment",
        forFolder: (folder) => `Yes, for everything in ${folder}`,
        forFile: "Yes, for this file",
      },
      configTitle: "Push a branch that changes agent configuration",
      configQuestion: (files, more) => `A coding agent is about to push a branch that changes agent configuration: ${files}${more > 0 ? ` and ${more} more` : ""}.\n\nEvery coding agent that opens this repository loads these files (MCP servers, hooks, permission rules). Push them as they are, or drop those changes from the branch and push the rest?`,
      // LOR-1117: the agent's plan waiting for approval and its own question, as the push and the run's row say them (the plan and the form themselves are shown in the task panel).
      planQuestion: (title) => `A coding agent has a plan ready${title ? `: ${title}` : ""}. Read it, then approve it or ask for changes.`,
      askQuestion: (text) => `A coding agent asks: ${text}`,
    },
    // LOR-567: what the scheduled-chat notifier (`routine-notify/notify.mjs`) says and who it says
    // it as. `reasons` is keyed by the head's `disabledReason` codes; `failed` and `interrupted`
    // get the run's own error text already clipped, which stays in whatever language the head wrote.
    routine: {
      from: "Schedules",
      unnamed: "unnamed schedule",
      success: (name) => `Scheduled run "${name}" is done.`,
      // The same note with the first line of the answer, which is what the phone shows (LOR-1081).
      successLine: (name, line) => `${name}: ${line}`,
      failed: (name, error) => `Scheduled run "${name}" failed${error ? `: ${error.replace(/[.\s]+$/, "")}` : ""}. I will not repeat this until it works again or is switched off.`,
      approval: (name) => `Scheduled run "${name}" is waiting for your approval. It expires after 24 hours.`,
      interrupted: (name, error) => `Scheduled run "${name}" stopped without a result${error ? `: ${error}` : "."}`,
      disabled: (name, reason) => `Schedule "${name}" is switched off${reason ? ` because ${reason}` : ""}. Switch it back on from the schedules page when it is fixed.`,
      reasons: {
        too_many_failures: "it failed too many times in a row",
        insufficient_balance: "there was not enough balance to run it",
        mcp_reauth_required: "a tool it uses needs you to sign in again",
        mcp_configuration_missing: "a tool it uses is missing its configuration",
        mcp_permission_denied: "an administrator has to allow the tool it uses",
        invalid_schedule: "its schedule is no longer valid",
      },
      // The head's own fixed failure texts for a run (`schedules/engine.ts`, `fire.ts`), by their exact English; any other
      // error is the model provider's or a tool's own words and is shown as it came.
      errors: {
        "MCP preflight unavailable": "a tool it uses could not be reached",
        "Scheduled delivery failed before running": "it could not be started",
        "No next occurrence computable": "its next run time could not be worked out",
        "File resolution failed": "a file it uses could not be found",
      },
    },
    // LOR-567: the alerts `watch-mcp/watch.mjs` owes. `failure` is keyed by `FetchFailure.kind`, a
    // fixed vocabulary: the watched server's own words never reach a sentence.
    watch: {
      from: "Watch",
      changed: (url) => `The page at ${url} changed since the last check.`,
      contains: (url, value) => `The page at ${url} now mentions "${value}".`,
      priceBelow: (price, limit, url) => `A price of ${price} (below ${limit}) appeared at ${url}.`,
      paused: (failures, url, detail) => `Watching stopped after ${failures} failed checks at ${url}: ${detail}. Resume it when the page works again.`,
      retry: (url, detail) => `I could not read ${url}: ${detail}. I will retry, and say so again only if it keeps failing.`,
      failure: {
        blocked: "the address is not one a watch may read",
        timeout: "the page took too long to answer",
        "content-type": "the page is not text, JSON or XML",
        redirects: "the page redirected too many times",
        network: "network error",
        http: (status) => `the page answered HTTP ${status}`,
        unknown: "the check failed",
      },
    },
  },
  it: {
    started: (id, repo, branch, what) => `Incarico **${id}** avviato su \`${repo}\`, branch \`${branch}\`: ${what}`,
    startedResearch: (id, what) => `Incarico di ricerca **${id}** avviato: ${what}`,
    outcomeFinished: "completato",
    outcomeFailed: (exitCode) => (exitCode === 130 ? "fermato" : `fallito (uscita ${exitCode})`),
    finished: (id, outcome, elapsed, subject) => `Incarico **${id}** ${outcome}${elapsed ? ` dopo ${elapsed}` : ""}: ${subject}`,
    finishedResearchLead: (exitCode, elapsed) => `Ricerca ${exitCode === 0 ? "completata" : exitCode === 130 ? "fermata" : `fallita (uscita ${exitCode})`}${elapsed ? ` dopo ${elapsed}` : ""}`,
    finishedResearch: (exitCode, elapsed, subject) => `${STRINGS.it.finishedResearchLead(exitCode, elapsed)}: ${subject}`,
    noReport: "Nessun report prodotto. La traccia è in `run_output`.",
    reportExcerpt: "Questo è l'inizio del report: il testo intero, con le fonti, è nel pannello Agenti.",
    legal: { privacy: "Privacy", terms: "Termini" },
    pushTitle: "Assistente",
    usageAlert: {
      spend: "La spesa a consumo",
      window: { "5h": "finestra di 5 ore", "7d": "finestra settimanale", "30d": "finestra di 30 giorni", extra: "uso extra", budget: "credito" },
      title: (persona) => `${persona} · limite di consumo`,
      body: ({ provider, window, percent, reset, who }) => `${who ? `${who}: ` : ""}${provider} è al ${percent}% della sua ${window}${reset ? `, che si azzera il ${reset}` : ""}. Non si ferma nulla.`,
    },
    health: {
      title: (persona) => `${persona} · controllo dell'installazione`,
      down: (what, reason) => `${what} non funziona: ${reason}.`,
      downMany: (count) => `${count} parti dell'installazione non funzionano:`,
      up: (what) => `${what} funziona di nuovo.`,
      upMany: (count) => `${count} parti dell'installazione funzionano di nuovo:`,
      more: (count) => `e altre ${count}`,
    },
    artifact: {
      from: (persona) => `${persona} · nuovo artefatto da guardare`,
      body: (title, project) => (project ? `${title} (${project})` : title),
    },
    handoffClosed: (profile, resolution, assistantWaits = false) =>
      `Handoff su \`${profile}\` chiuso: ${resolution ?? "risposto"}. ${assistantWaits ? "Scrivimi qui per riprendere." : "Riprendo."}`,
    handoffExpired: (profile, { byPerson = false } = {}) =>
      byPerson
        ? `Il controllo del browser ${profile} è scaduto senza risposta; lo schermo è chiuso.`
        : `Handoff su \`${profile}\` scaduto senza risposta; lo schermo è chiuso. Chi lo aveva richiesto resta bloccato.`,
    secretAsk: (profile, host, label) =>
      `Serve una password per ${host} (profilo ${profile}). L'assistente la chiama "${label}": è una sua parola, non verificata. Scrivila nell'app, nella scheda della richiesta, non in chat.`,
    escalation: {
      who: (owner) => owner ?? "il titolare",
      to: (owner) => owner ?? "al titolare",
      handoffQuestion: (profile, reason) => `Prendi il controllo dello schermo: mi serve il tuo aiuto nel browser (profilo ${profile}): ${reason}\n\nApri il pannello del browser nell'app e prendi lo schermo. Quando hai finito, premi "Ho finito".`,
      handoffOptions: ["Ho finito"],
      humanHasControl: (who, reason) => `Questo browser lo sta guidando ${who} tramite un handoff (${reason}). Non cliccare, non scrivere e non navigare finché lo guida; aspetta che dica di aver finito o che l'handoff termini, poi fai un nuovo snapshot.`,
      snapshotRequired: "Un handoff su questo browser è finito dopo l'ultima volta che hai letto la pagina, quindi quello che ricordi è superato. Chiama take_snapshot, poi agisci su quello che mostra.",
      challengeReason: (signal, profile) => `una sfida anti-bot (${signal}) blocca la pagina nel profilo ${profile}; risolvila, poi rispondi che hai finito`,
      challengeWall: (signal, lead, waiting, who) => `Rilevata una sfida anti-bot su questa pagina (${signal}). ${lead}. Non l'ho toccata e non devi farlo nemmeno tu: `
        + `non cliccarla, non riprovare la navigazione, non ricaricare e non cercare un modo per aggirarla.`
        + (waiting ? ` Avvisa ${who} che stai aspettando e prosegui solo quando ${who} dice di aver finito.` : ""),
      challengeNoProfile: (who) => `Non sono riuscito a capire di quale profilo del browser si tratti, quindi non ho potuto aprire nessun handoff. Avvisa ${who} che c'è una sfida anti-bot e fermati; non provare a risolverla`,
      challengeAlreadyOpen: "Un handoff per questo profilo è già aperto sul telefono o è stato chiuso un attimo fa, quindi non ne ho aperto un altro",
      challengeNotRaised: (reason, who) => `Non è stato possibile aprire un handoff (${reason}). Avvisa ${who} che c'è una sfida anti-bot e fermati; non provare a risolverla`,
      challengeRaised: (who) => `Ho aperto un handoff e ho avvisato ${who} sul telefono perché la risolva`,
      auditUnavailable: "il registro delle decisioni non è scrivibile, e non gira nulla che non si possa registrare",
      declined: (who) => `${who} ha già rifiutato questa azione, e riformulare la chiamata non ne fa un'azione diversa; non è stata inviata nessuna nuova domanda. Fermati e spiega cosa stavi cercando di fare`,
      chatAsk: (reason) => `Riguarda ${reason}, quindi prima lo chiedo a te.`,
      chatPush: (verb, host) => `Domanda, tocca per rispondere in chat: ok per ${verb} su ${host}?`,
      chatWillAsk: (who) => `La chat chiede a ${who} prima di questa azione. Richiamala identica a prima: la chat gli mostrerà la domanda e aspetterà la risposta.`,
      chatLabelsStale: (who) => `La guardia non ha potuto chiedere a ${who} per questa azione: la sua immagine della pagina era vecchia. È stata aggiornata. Chiama take_snapshot, poi ripeti la stessa azione una volta; la chat lo chiederà a ${who}.`,
      chatNotInChat: (who) => `Questa azione richiede un sì di ${who}, e solo la chat può chiederlo; questa esecuzione non è nella chat. Non riprovare e non cercare un'altra strada: di' cosa stavi per fare e fermati.`,
      chatMalformed: "la guardia non ha potuto leggere la richiesta, quindi l'azione non è stata eseguita",
      chatNoProfile: "questo profilo del browser non è disponibile per questo account, quindi l'azione non è stata eseguita. Non riprovare e non cercare un'altra strada",
      chatAlreadyAsked: "questa stessa azione sta già aspettando una risposta in chat, quindi non è stata mandata una seconda domanda. Non richiamarla: aspetta la risposta e di' alla persona cosa stai aspettando",
      chatAlreadyAnswered: "questa azione ha già avuto risposta in chat e quella risposta è stata usata, quindi non è partita una nuova domanda. Se serve ancora, dillo e richiamala come azione nuova",
      confirmActions: {
        click: { verb: "fare clic" },
        drag: { verb: "trascinare un elemento" },
        fill: { verb: "compilare un campo" },
        fill_form: { verb: "compilare un modulo" },
        type_text: { verb: "scrivere del testo" },
        press_key: { verb: "premere un tasto" },
        upload_file: { verb: "caricare un file" },
        handle_dialog: { verb: "rispondere a una finestra di dialogo" },
        evaluate_script: { verb: "eseguire uno script" },
        navigate_page: { verb: "aprire una pagina" },
        fill_secret: { verb: "inserire la password" },
      },
      confirmDefault: { verb: "procedere" },
      confirmReasons: {
        liveMode: "il passaggio di un servizio alla modalità live",
        payoutOrBank: "pagamenti in uscita o coordinate bancarie",
        refund: "un rimborso",
        deletion: "un'eliminazione",
        keyRotation: "chiavi o credenziali",
        sendOnBehalf: "un invio a tuo nome",
        purchase: "un acquisto o un pagamento",
        moneySurfaceAction: "una pagina di pagamenti, fatturazione o impostazioni delicate",
        unresolvedElement: "un elemento della pagina che la guardia non ha saputo leggere",
        moneyActionPage: "una pagina dove si conferma un pagamento, un'eliminazione o un cambio di chiavi",
      },
      confirmReasonDefault: "un'azione delicata",
      requiresProfile: "requestHandoff richiede un profilo (vedi l'elenco dei profili del browser; non inventarne uno)",
      requiresReason: "requestHandoff richiede un motivo in una riga: a cosa serve e cosa ci si aspetta dalla persona",
      pageMustBeHttp: "requestHandoff: page deve essere un URL http(s)",
      unreachable: "il servizio di escalation non risponde, si rifiuta per sicurezza: un handoff senza via di risposta è un browser lasciato aperto per niente",
      alreadyOpen: (profile, requestedBy, deadline, reason) => `c'è già un handoff aperto per ${profile} (richiesto da ${requestedBy}, scade ${deadline}): ${reason}`,
      handoffFailed: (message) => `handoff del browser fallito (${message})`,
      gateFailed: (message) => `creazione del gate fallita (${message}), handoff revocato invece di lasciarlo aperto senza modo di chiuderlo`,
      noneOpen: "nessun handoff è aperto",
      panelRequired: "un handoff si mostra nel pannello del browser, che per questa installazione è spento (features.browserPanel): non ho aperto nulla",
      slotBusy: "l'handoff del browser è in uso in questo momento, riprova tra qualche minuto",
      workerGateAllow: "Sì, consenti",
      workerGateDeny: "No",
      workerConfigPushAnyway: "Pubblica comunque",
      workerConfigDrop: "Togli quelle modifiche",
      panelHandoffReason: "Prendo il controllo di questo browser dal pannello del browser",
      notAssistants: (requestedBy, deadline) => `l'handoff aperto è stato richiesto da ${requestedBy}, non dall'assistente; si chiude quando riceve risposta o alle ${deadline}`,
      otherProfile: (profile) => `l'handoff aperto è su un altro profilo (${profile}); su questo non ce n'è nessuno`,
      notRevoked: (message, deadline) => `non è stato possibile chiudere lo schermo (${message}); è ancora aperto e scade alle ${deadline}`,
    },
    worker: {
      approval: {
        question: (what, why, detail) => `Un agente di codice chiede prima di ${what}${why ? ` (${why})` : ""}.\n\n${detail}`,
        what: { execute: "eseguire un comando", edit: "modificare un file", delete: "cancellare un file", move: "spostare un file", read: "leggere dei file", search: "cercare nei file", fetch: "leggere il web", other: "usare uno strumento" },
        why: {
          mode: "le tue impostazioni di approvazione chiedono prima di questo tipo di azione",
          pattern: (rule) => `un comando che chiede sempre: ${rule}`,
          restricted: (folder) => `una cartella che chiede sempre: ${folder}`,
          critical: "il comando sembra distruttivo",
          target: "questo file o questa cartella non è ancora stato approvato",
          other: (reason) => reason,
        },
        forSession: "Sì, e non chiedere più per questo in questo incarico",
        forFolder: (folder) => `Sì, per tutto ciò che c'è in ${folder}`,
        forFile: "Sì, per questo file",
      },
      configTitle: "Pubblicare un ramo che cambia la configurazione degli agenti",
      configQuestion: (files, more) => `Un agente di codice sta per pubblicare un ramo che cambia la configurazione degli agenti: ${files}${more > 0 ? ` e altri ${more}` : ""}.\n\nOgni agente di codice che apre questo repository carica questi file (server MCP, hook, regole di permesso). Li pubblico così come sono, oppure tolgo quelle modifiche dal ramo e pubblico il resto?`,
      planQuestion: (title) => `Un agente di codice ha pronto un piano${title ? `: ${title}` : ""}. Leggilo, poi approvalo o chiedi modifiche.`,
      askQuestion: (text) => `Un agente di codice chiede: ${text}`,
    },
    routine: {
      from: "Pianificazioni",
      unnamed: "pianificazione senza nome",
      success: (name) => `L'esecuzione pianificata "${name}" è completata.`,
      successLine: (name, line) => `${name}: ${line}`,
      failed: (name, error) => `L'esecuzione pianificata "${name}" è fallita${error ? `: ${error.replace(/[.\s]+$/, "")}` : ""}. Non lo ripeto finché non torna a funzionare o viene disattivata.`,
      approval: (name) => `L'esecuzione pianificata "${name}" aspetta la tua approvazione. Scade dopo 24 ore.`,
      interrupted: (name, error) => `L'esecuzione pianificata "${name}" si è fermata senza risultato${error ? `: ${error}` : "."}`,
      disabled: (name, reason) => `La pianificazione "${name}" è disattivata${reason ? ` perché ${reason}` : ""}. Riattivala dalla pagina delle pianificazioni quando è risolto.`,
      reasons: {
        too_many_failures: "è fallita troppe volte di fila",
        insufficient_balance: "il saldo non bastava per eseguirla",
        mcp_reauth_required: "uno strumento che usa richiede un nuovo accesso",
        mcp_configuration_missing: "a uno strumento che usa manca la configurazione",
        mcp_permission_denied: "un amministratore deve autorizzare lo strumento che usa",
        invalid_schedule: "la sua pianificazione non è più valida",
      },
      errors: {
        "MCP preflight unavailable": "uno strumento che usa non era raggiungibile",
        "Scheduled delivery failed before running": "non è stato possibile avviarla",
        "No next occurrence computable": "non è stato possibile calcolare la prossima esecuzione",
        "File resolution failed": "un file che usa non è stato trovato",
      },
    },
    watch: {
      from: "Monitoraggio",
      changed: (url) => `La pagina ${url} è cambiata dall'ultimo controllo.`,
      contains: (url, value) => `La pagina ${url} ora contiene "${value}".`,
      priceBelow: (price, limit, url) => `Su ${url} è comparso un prezzo di ${price} (sotto ${limit}).`,
      paused: (failures, url, detail) => `Il monitoraggio si è fermato dopo ${failures} controlli falliti su ${url}: ${detail}. Riprendilo quando la pagina funziona di nuovo.`,
      retry: (url, detail) => `Non sono riuscito a leggere ${url}: ${detail}. Riprovo, e te lo dico di nuovo solo se continua a fallire.`,
      failure: {
        blocked: "l'indirizzo non è uno che un monitoraggio può leggere",
        timeout: "la pagina ha impiegato troppo a rispondere",
        "content-type": "la pagina non è testo, JSON o XML",
        redirects: "la pagina ha reindirizzato troppe volte",
        network: "errore di rete",
        http: (status) => `la pagina ha risposto HTTP ${status}`,
        unknown: "il controllo è fallito",
      },
    },
  },
};

/**
 * Resolves the announcement phrasebook for a tenant's `locale` (any BCP 47 tag; only the
 * lowercased primary subtag is read, `en` for anything this table does not carry, including a
 * missing locale). Never throws: a tenant whose language this table has not learned yet still
 * gets an announcement, just an English one, exactly the behavior every caller had before this
 * table existed.
 */
export function chatStrings(locale) {
  const tag = String(locale ?? "en").toLowerCase().split("-")[0];
  return STRINGS[tag] ?? STRINGS.en;
}

/**
 * The escalation phrasebook plus the name the tenant's owner goes by in it (LOR-568): `who` is
 * `owner` when the tenant has one and the phrasebook's own "the owner" otherwise, so a text never
 * carries a first name the tenant did not give.
 */
export function escalationText(locale, owner = null) {
  const s = chatStrings(locale).escalation;
  return { s, who: s.who(owner ?? null), to: s.to(owner ?? null) };
}

/**
 * Clips `s` to at most `n` characters, cutting at the last whitespace at or before the limit
 * rather than mid-word, so a clip never reads as if the text just stopped ("Usa le skill
 * del..."). Returns the text unchanged, trimmed, when it fits. Used only for a short one-line
 * LABEL (an announcement's subject), where a title-style cut is the convention, never for
 * content a reader is meant to read in full. Falls back to a hard character cut only when no
 * whitespace exists before the limit (a single long token with nowhere safe to break).
 */
export function clipReadable(s, n) {
  const text = String(s ?? "").trim();
  return text.length <= n ? text : wordSafeCut(text, n);
}

/**
 * `s` on one line, cut at a word to at most `n` characters with a closing ellipsis when it did not fit, so a cut is never read as the author's own ending ("... di"): the
 * subject of a notice whose point is what follows it, where `clipReadable`'s bare cut would leave a question that stops mid-sentence.
 */
export function excerpt(s, n) {
  const text = String(s ?? "").replace(/\s+/g, " ").trim();
  return text.length <= n ? text : `${wordSafeCut(text, n - 1)}…`;
}

/** First `n` characters of `text` (which is longer than `n`), backed off to the last whitespace
 * unless the cut already lands on a word end. No whitespace to back off to means one long
 * token, so it is cut hard. A trailing high surrogate is dropped so a pair is never split. */
function wordSafeCut(text, n) {
  let cut = text.slice(0, n);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  if (/\s/.test(text[cut.length])) return cut.trimEnd();
  const boundary = cut.search(/\s\S*$/);
  return (boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd();
}

/** Bytes `s` occupies inside a JSON string literal (quotes excluded), the form it takes in
 * a request body: newlines, quotes and backslashes cost two bytes each, control characters
 * six, so the raw length understates what a body-size limit actually counts. */
const jsonBytes = (s) => Buffer.byteLength(JSON.stringify(s)) - 2;

/**
 * Fits `s` under a byte budget, the one clip that reflects a real limit of the channel the
 * text is bound for (a request body size, a push payload) instead of a chosen length. The
 * budget counts `s` as it will travel: JSON-encoded, in UTF-8 bytes. Text that fits is
 * returned trimmed and untouched. Otherwise it is cut at the last whitespace that leaves room
 * for ` ${marker}`, which is then appended so the reader can tell "content was removed" from
 * the author's own trailing ellipsis. Never splits a surrogate pair.
 */
export function clipToBytes(s, maxBytes, marker = "") {
  const text = String(s ?? "").trim();
  if (jsonBytes(text) <= maxBytes) return text;
  const tail = marker ? ` ${marker}` : "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(text.slice(0, mid)) + jsonBytes(tail) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return `${wordSafeCut(text, lo)}${tail}`;
}

/**
 * A notification or a toast is plain text: an OS notification, a browser toast and a lock
 * screen never render markdown, so `**bold**`, `` `code` ``, `[link](url)` and `- item` reached
 * the owner as literal punctuation (reported 2026-09-30, on both push notifications and the
 * toast for a finished dispatch run). This is the one place the chat message's markdown is
 * reduced to what a reader would have seen rendered, and the result is what the inbox route
 * hands to the toast and what `librechat-say.mjs` puts in the push payload, so the client
 * and the service worker never carry a second implementation.
 *
 * Lines stay separate (`\n`), blank lines and rules go, list items become `• item`, table
 * rows become `a · b`, link text keeps its words and drops the address. Code (inline or
 * fenced) is set aside first so its content is never read as markup. Clipped at a word
 * boundary to `n` characters with an ellipsis, since a preview is by nature an excerpt.
 */
export function plainPreview(markdown, n = 220) {
  const held = [];
  const hold = (s) => `\u0000${held.push(s) - 1}\u0000`;
  let t = String(markdown ?? "").replace(/\r\n?/g, "\n");
  t = t.replace(/^(?:```|~~~)[^\n]*\n([\s\S]*?)(?:\n(?:```|~~~)[ \t]*(?=\n|$)|$)/gm, (_, code) => hold(code.trim()));
  t = t.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, __, code) => hold(code.trim()));
  t = t.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, (_, c) => hold(c));
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  t = t.replace(/\[([^\]]+)\]\((?:[^()\s]|\([^)]*\))+(?:\s+"[^"]*")?\)/g, "$1");
  t = t.replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1");
  t = t.replace(/<\/?[a-zA-Z][^>\n]*>/g, "");
  t = t.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
    .replace(/(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])/g, "$1")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, "$1")
    .replace(/(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/g, "$1");
  const lines = t.split("\n").map((raw) => {
    let line = raw.trim();
    if (/^([-*_])(?:\s*\1){2,}$/.test(line)) return "";
    if (/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(line)) return "";
    if (/^\|.*\|$/.test(line)) return line.slice(1, -1).split("|").map((c) => c.trim()).filter(Boolean).join(" · ");
    line = line.replace(/^#{1,6}\s+/, "").replace(/^>\s?/, "");
    line = line.replace(/^[-*+]\s+/, "• ");
    return line;
  }).filter(Boolean);
  const plain = lines.join("\n").replace(/[ \t]{2,}/g, " ").replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]);
  const text = plain.trim();
  if (text.length <= n) return text;
  return `${clipReadable(text, n - 1)}…`;
}
