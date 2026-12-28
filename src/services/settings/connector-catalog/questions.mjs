// The sentences a yes is asked with, as data (docs/develop/write-approval-gate.md, "The sentence a call is asked with"). One place:
// a connector that joins the catalog writes its own entries here, and nothing else words a question. Rendered into
// `endpoints.agents.toolApproval.questions`; the head fills them from the paused call (`packages/api/src/agents/hitl/question.ts`).
// Pure data: no I/O.
//
// An entry applies to a call when its `tool` (names as the head mounts them, `*` allowed) and `server` (a glob on the server's name,
// any when absent) match, every `when` expression matches, and every slot of `ask`, `yes` and `done` can be filled. The first one
// that applies is used, so the specific entries come first. A sentence of `line` with a slot that cannot be filled is left out.
//
// A slot is `{source}` or `{source:filter}`, `{a|b}` the first that has a value. A source is an argument (a dotted path) or one of
// `server`, `toolTitle`, `subject` (the name, title or label the arguments carry), `class`, `host`, `label`, `context`, `amount` (what
// the browser guard read on the page), `request.method`, `request.action`, `request.resource`, `request.segment`, `request.id` (a call
// of a site's REST API). Filters: `base` and `folder` of a path, `host` of an address, `list`, `count`, `money:<currency argument>`
// (minor units), `word` (a value the `words` table says), `name` (the name the chat already read for an id; a value that reads as a
// name stays), `human` (only a value that reads as a name), `short` (only a short one), `time` (a date and time).
// A `when` value is a case-insensitive expression on the raw value, so `^$` is "absent".

const question = (match, it, en) => ({
  ...match,
  it: { ask: it[0], line: it[1], yes: it[2], done: it[3] },
  en: { ask: en[0], line: en[1], yes: en[2], done: en[3] },
});

const workspace = { server: "workspace*", tool: ["delete", "workspace_delete"] };
const google = (tool, when) => ({ tool: [tool], ...(when ? { when } : {}) });
const browser = (when, tool = ["*"]) => ({ server: "browser*", tool, when });
const wix = (when) => ({ tool: ["CallWixSiteAPI", "ExecuteWixAPI", "ManageWixSite"], when });
const stripe = (when) => ({ tool: ["stripe_api_write"], when });
const sql = (when) => ({ tool: ["execute_sql"], when });

const DELETES = "\\b(delete|drop|truncate)\\b";

const FILES = [
  question(workspace,
    ["Sposto \"{path:base}\" nel cestino?", ["Da {path:folder}.", "Si può ripristinare dal cestino."], "Sposta nel cestino", "\"{path:base}\" spostato nel cestino"],
    ["Move \"{path:base}\" to the trash?", ["From {path:folder}.", "You can restore it from the trash."], "Move to trash", "Moved \"{path:base}\" to the trash"]),
  question({ server: "workspace*", tool: ["run", "workspace_run"] },
    ["Eseguo un programma sui tuoi file?", ["Può leggere e cambiare quello che c'è nella tua cartella.", "Il programma è nei Dettagli."], "Esegui", "Programma eseguito"],
    ["Run a program on your files?", ["It can read and change what is in your folder.", "The program is under Details."], "Run", "Ran the program"]),
  question({ tool: ["execute_code", "bash_tool", "run_tools_with_code", "run_tools_with_bash"] },
    ["Eseguo un programma nel tuo ambiente isolato?", ["Il programma è nei Dettagli."], "Esegui", "Programma eseguito"],
    ["Run a program in your sandbox?", ["The program is under Details."], "Run", "Ran the program"]),
  question({ tool: ["create_file"] },
    ["Creo il file \"{path:base}\"?", ["In {path:folder}.", "Un file con lo stesso nome viene sostituito."], "Crea il file", "Creato il file \"{path:base}\""],
    ["Create the file \"{path:base}\"?", ["In {path:folder}.", "A file with the same name is replaced."], "Create file", "Created \"{path:base}\""]),
  question({ tool: ["edit_file"] },
    ["Cambio il file \"{path:base}\"?", ["In {path:folder}.", "La modifica è nei Dettagli."], "Cambia il file", "Cambiato \"{path:base}\""],
    ["Change the file \"{path:base}\"?", ["In {path:folder}.", "The change is under Details."], "Change file", "Changed \"{path:base}\""]),
];

const PRODUCT = [
  question({ tool: ["close_artifact"] },
    ["Cancello per sempre la pagina \"{slug:name}\"?", ["Spariscono anche le risposte date. Non si può annullare."], "Cancella la pagina", "Cancellata la pagina \"{slug:name}\""],
    ["Delete the page \"{slug:name}\" for good?", ["Its answers go with it. This cannot be undone."], "Delete page", "Deleted the page \"{slug:name}\""]),
  question({ tool: ["page_delete"] },
    ["Cancello per sempre la pagina \"{id:name}\"?", ["Con tutta la sua storia. Non si può annullare."], "Cancella la pagina", "Cancellata la pagina \"{id:name}\""],
    ["Delete the page \"{id:name}\" for good?", ["With all its history. This cannot be undone."], "Delete page", "Deleted the page \"{id:name}\""]),
  question({ tool: ["page_delete"] },
    ["Cancello per sempre una pagina?", ["Con tutta la sua storia. Non si può annullare."], "Cancella la pagina", "Pagina cancellata"],
    ["Delete a page for good?", ["With all its history. This cannot be undone."], "Delete page", "Deleted a page"]),
  question({ server: "watch*", tool: ["delete", "watch_delete"] },
    ["Smetto di controllare \"{id:name}\"?", ["Il controllo viene cancellato per sempre."], "Smetti di controllare", "Controllo \"{id:name}\" cancellato"],
    ["Stop watching \"{id:name}\"?", ["The watch is deleted for good."], "Stop watching", "Stopped watching \"{id:name}\""]),
  question({ server: "watch*", tool: ["delete", "watch_delete"] },
    ["Cancello per sempre un controllo?", ["Non ti avviserà più."], "Cancella", "Controllo cancellato"],
    ["Delete a watch for good?", ["It will not alert you again."], "Delete", "Deleted a watch"]),
  question({ tool: ["manage_voice_skill"], when: { action: "^revert$" } },
    ["Riporto indietro un cambio alla skill \"{commit:skill}\"?", ["Torna com'era prima di quel cambio.", "Si può rifare."], "Riporta indietro", "Annullato un cambio a \"{commit:skill}\""],
    ["Undo a change to the skill \"{commit:skill}\"?", ["It goes back to how it was before it.", "It can be done again."], "Undo change", "Undid a change to \"{commit:skill}\""]),
  question({ tool: ["manage_voice_skill"], when: { action: "^revert$" } },
    ["Riporto indietro un cambio alle tue skill?", ["Tornano com'erano prima di quel cambio.", "Si può rifare."], "Riporta indietro", "Cambio alle skill annullato"],
    ["Undo a change to your skills?", ["They go back to how they were before it.", "It can be done again."], "Undo change", "Undid a change to your skills"]),
  question({ tool: ["manage_voice_skill"], when: { agents: "^true$" } },
    ["Do la skill \"{name}\" anche ai tuoi agenti di codice?", ["Agenti: {voices:list}.", "Si può cambiare quando vuoi."], "Cambia chi la riceve", "Cambiato chi riceve \"{name}\""],
    ["Give the skill \"{name}\" to your coding agents too?", ["Agents: {voices:list}.", "You can change it any time."], "Change who gets it", "Changed who gets \"{name}\""]),
  question({ tool: ["manage_voice_skill"] },
    ["Cambio chi riceve la skill \"{name}\"?", ["Agenti: {voices:list}.", "Si può cambiare quando vuoi."], "Cambia chi la riceve", "Cambiato chi riceve \"{name}\""],
    ["Change who gets the skill \"{name}\"?", ["Agents: {voices:list}.", "You can change it any time."], "Change who gets it", "Changed who gets \"{name}\""]),
  question({ tool: ["delete_skill"] },
    ["Cancello la skill \"{name}\"?", ["Si può recuperare dalla cronologia."], "Cancella la skill", "Cancellata la skill \"{name}\""],
    ["Delete the skill \"{name}\"?", ["It can be recovered from its history."], "Delete skill", "Deleted the skill \"{name}\""]),
  question({ tool: ["write_skill", "edit_skill"] },
    ["Salvo la skill \"{name}\"?", ["Gli assistenti la seguiranno. Si può annullare dalla cronologia."], "Salva la skill", "Salvata la skill \"{name}\""],
    ["Save the skill \"{name}\"?", ["Your assistants will follow it. It can be undone from its history."], "Save skill", "Saved the skill \"{name}\""]),
  question({ tool: ["propose_rule_change"] },
    ["Propongo di cambiare una tua regola?", ["Resta una proposta finché non l'approvi."], "Proponi", "Proposta inviata"],
    ["Propose a change to one of your rules?", ["It stays a proposal until you approve it."], "Propose", "Sent the proposal"]),
];

const DRIVE_FILE = "{file_id:name}";

const GOOGLE = [
  question(google("create_drive_file", { mime_type: "sheet|csv|excel" }),
    ["Creo il foglio \"{file_name}\" nel tuo Drive?", ["Un foglio può contenere formule che mandano dati fuori.", "Si può cestinare."], "Crea il foglio", "Creato il foglio \"{file_name}\""],
    ["Create the sheet \"{file_name}\" in your Drive?", ["A sheet can hold formulas that send data out.", "You can trash it."], "Create sheet", "Created the sheet \"{file_name}\""]),
  question(google("create_drive_file"),
    ["Creo il file \"{file_name}\" nel tuo Drive?", ["Copiato da {fileUrl:host}.", "Nella cartella \"{folder_id:name}\".", "Si può cestinare."], "Crea il file", "Creato il file \"{file_name}\""],
    ["Create the file \"{file_name}\" in your Drive?", ["Copied from {fileUrl:host}.", "In the folder \"{folder_id:name}\".", "You can trash it."], "Create file", "Created \"{file_name}\""]),
  question(google("update_drive_file", { trashed: "^true$" }),
    [`Sposto \"${DRIVE_FILE}\" nel cestino di Drive?`, ["Si può ripristinare per 30 giorni."], "Sposta nel cestino", `\"${DRIVE_FILE}\" spostato nel cestino`],
    [`Move \"${DRIVE_FILE}\" to the Drive trash?`, ["It can be restored for 30 days."], "Move to trash", `Moved \"${DRIVE_FILE}\" to the trash`]),
  question(google("update_drive_file", { trashed: "^true$" }),
    ["Sposto un file di Drive nel cestino?", ["Si può ripristinare per 30 giorni."], "Sposta nel cestino", "File spostato nel cestino"],
    ["Move a Drive file to the trash?", ["It can be restored for 30 days."], "Move to trash", "Moved a file to the trash"]),
  question(google("update_drive_file", { add_parents: "." }),
    [`Sposto \"${DRIVE_FILE}\" in un'altra cartella?`, ["Lo vedrà chi vede quella cartella."], "Sposta il file", `\"${DRIVE_FILE}\" spostato`],
    [`Move \"${DRIVE_FILE}\" to another folder?`, ["Whoever sees that folder will see it."], "Move file", `Moved \"${DRIVE_FILE}\"`]),
  question(google("update_drive_file", { name: "." }),
    [`Rinomino \"${DRIVE_FILE}\" in \"{name}\"?`, ["Si può rinominare di nuovo."], "Rinomina", `Rinominato in \"{name}\"`],
    [`Rename \"${DRIVE_FILE}\" to \"{name}\"?`, ["It can be renamed again."], "Rename", "Renamed to \"{name}\""]),
  question(google("update_drive_file"),
    [`Cambio il file \"${DRIVE_FILE}\" di Drive?`, ["La cronologia di Drive tiene la versione di prima."], "Cambia il file", `Cambiato \"${DRIVE_FILE}\"`],
    [`Change the Drive file \"${DRIVE_FILE}\"?`, ["Drive's history keeps the version before."], "Change file", `Changed \"${DRIVE_FILE}\"`]),
  question(google("update_drive_file"),
    ["Cambio un file del tuo Drive?", ["Il cambio è nei Dettagli."], "Cambia il file", "File cambiato"],
    ["Change a file of your Drive?", ["The change is under Details."], "Change file", "Changed a file"]),
  question(google("manage_drive_access", { action: "revoke|remove|delete" }),
    [`Tolgo un accesso a \"${DRIVE_FILE}\"?`, ["Chi lo aveva non lo vedrà più."], "Togli l'accesso", `Tolto un accesso a \"${DRIVE_FILE}\"`],
    [`Remove someone's access to \"${DRIVE_FILE}\"?`, ["They will no longer see it."], "Remove access", `Removed an access to \"${DRIVE_FILE}\"`]),
  question(google("manage_drive_access", { action: "transfer" }),
    [`Cedo la proprietà di \"${DRIVE_FILE}\" a {new_owner_email}?`, ["Il file diventa suo."], "Cedi la proprietà", `Ceduto \"${DRIVE_FILE}\"`],
    [`Hand ownership of \"${DRIVE_FILE}\" to {new_owner_email}?`, ["The file becomes theirs."], "Hand over", `Handed over \"${DRIVE_FILE}\"`]),
  question(google("manage_drive_access", { share_type: "^anyone$" }),
    [`Apro \"${DRIVE_FILE}\" a chiunque abbia il link?`, ["Accesso {role:word}.", "Si può richiudere."], "Apri il link", `\"${DRIVE_FILE}\" aperto con il link`],
    [`Open \"${DRIVE_FILE}\" to anyone with the link?`, ["Access {role:word}.", "It can be closed again."], "Open the link", `Opened \"${DRIVE_FILE}\" by link`]),
  question(google("manage_drive_access"),
    [`Condivido \"${DRIVE_FILE}\" con {share_with|recipients:list}?`, ["Accesso {role:word}.", "Si può togliere dopo."], "Condividi", `Condiviso \"${DRIVE_FILE}\"`],
    [`Share \"${DRIVE_FILE}\" with {share_with|recipients:list}?`, ["Access {role:word}.", "You can remove it later."], "Share", `Shared \"${DRIVE_FILE}\"`]),
  question(google("manage_drive_access"),
    ["Cambio chi può aprire un file del tuo Drive?", ["Chi e come è nei Dettagli."], "Cambia gli accessi", "Accessi cambiati"],
    ["Change who can open a file of your Drive?", ["Who and how is under Details."], "Change access", "Changed the access"]),
  question(google("set_drive_file_permissions"),
    [`Cambio chi può aprire \"${DRIVE_FILE}\"?`, ["Con il link: {link_sharing:word}."], "Cambia gli accessi", `Cambiati gli accessi di \"${DRIVE_FILE}\"`],
    [`Change who can open \"${DRIVE_FILE}\"?`, ["With the link: {link_sharing:word}."], "Change access", `Changed who opens \"${DRIVE_FILE}\"`]),
  question(google("manage_event", { action: "delete" }),
    ["Cancello l'evento \"{event_id:name}\"?", ["Se ci sono invitati, sparisce anche per loro."], "Cancella l'evento", "Cancellato l'evento \"{event_id:name}\""],
    ["Delete the event \"{event_id:name}\"?", ["If it has guests, it goes for them too."], "Delete event", "Deleted the event \"{event_id:name}\""]),
  question(google("manage_event", { action: "delete" }),
    ["Cancello un evento dal calendario?", ["Se ci sono invitati, sparisce anche per loro."], "Cancella l'evento", "Evento cancellato"],
    ["Delete an event from the calendar?", ["If it has guests, it goes for them too."], "Delete event", "Deleted an event"]),
  question(google("manage_event", { action: "rsvp" }),
    ["Rispondo {response:word} all'invito \"{event_id:name}\"?", ["Chi organizza vede la risposta."], "Rispondi", "Risposto {response:word} a \"{event_id:name}\""],
    ["Answer {response:word} to the invite \"{event_id:name}\"?", ["The organiser sees your answer."], "Answer", "Answered {response:word} to \"{event_id:name}\""]),
  question(google("manage_event", { attendees: "." }),
    ["Invito {attendees:list} a \"{summary|event_id:name}\"?", ["{start_time:time}.", "Ricevono l'invito."], "Invita", "Invitati a \"{summary|event_id:name}\""],
    ["Invite {attendees:list} to \"{summary|event_id:name}\"?", ["{start_time:time}.", "They get the invite."], "Invite", "Invited to \"{summary|event_id:name}\""]),
  question(google("manage_event"),
    ["Cambio l'evento \"{summary|event_id:name}\"?", ["{start_time:time}.", "Chi è invitato vede il cambio."], "Cambia l'evento", "Cambiato \"{summary|event_id:name}\""],
    ["Change the event \"{summary|event_id:name}\"?", ["{start_time:time}.", "Guests see the change."], "Change event", "Changed \"{summary|event_id:name}\""]),
  question(google("manage_gmail_label", { action: "delete" }),
    ["Cancello l'etichetta \"{name|label_id:name}\" di Gmail?", ["Le mail restano, perdono l'etichetta. Non si può annullare."], "Cancella l'etichetta", "Cancellata l'etichetta \"{name|label_id:name}\""],
    ["Delete the Gmail label \"{name|label_id:name}\"?", ["The mail stays and loses the label. This cannot be undone."], "Delete label", "Deleted the label \"{name|label_id:name}\""]),
  question(google("manage_gmail_label", { action: "delete" }),
    ["Cancello un'etichetta di Gmail?", ["Le mail restano, perdono l'etichetta. Non si può annullare."], "Cancella l'etichetta", "Etichetta cancellata"],
    ["Delete a Gmail label?", ["The mail stays and loses the label. This cannot be undone."], "Delete label", "Deleted a label"]),
  question(google("manage_gmail_filter"),
    ["Cambio le regole che filtrano la tua posta?", ["Il filtro è nei Dettagli."], "Cambia il filtro", "Filtro cambiato"],
    ["Change the rules that filter your mail?", ["The filter is under Details."], "Change filter", "Changed a filter"]),
  question(google("set_publish_settings"),
    ["Cambio chi può rispondere al modulo \"{form_id:name}\"?", ["La scelta è nei Dettagli."], "Cambia", "Modulo \"{form_id:name}\" cambiato"],
    ["Change who can answer the form \"{form_id:name}\"?", ["The choice is under Details."], "Change", "Changed the form \"{form_id:name}\""]),
  question(google("set_publish_settings"),
    ["Cambio chi può rispondere a un tuo modulo?", ["La scelta è nei Dettagli."], "Cambia", "Modulo cambiato"],
    ["Change who can answer one of your forms?", ["The choice is under Details."], "Change", "Changed a form"]),
  question(google("draft_gmail_message"),
    ["Salvo una bozza con allegati?", ["Resta nelle bozze, non parte."], "Salva la bozza", "Bozza salvata"],
    ["Save a draft with attachments?", ["It stays in your drafts and is not sent."], "Save draft", "Saved a draft"]),
  question({ tool: ["import_to_google_doc", "import_to_google_slides"] },
    ["Creo un documento copiando da {file_url|fileUrl:host}?", ["Finisce nel tuo Drive. Si può cestinare."], "Crea il documento", "Documento creato"],
    ["Create a document by copying from {file_url|fileUrl:host}?", ["It goes to your Drive. You can trash it."], "Create document", "Created a document"]),
  question({ tool: ["manage_doc_tab", "manage_sheet_tab", "manage_named_range", "manage_conditional_formatting"], when: { action: "delete" } },
    ["Cancello {title|sheet_name|name:human} da un documento di Google?", ["La cronologia del documento tiene la versione di prima."], "Cancella", "Cancellato da un documento"],
    ["Delete {title|sheet_name|name:human} from a Google document?", ["The document's history keeps the version before."], "Delete", "Deleted from a document"]),
  question({ tool: ["manage_doc_tab", "manage_sheet_tab", "manage_named_range", "manage_conditional_formatting"], when: { action: "delete" } },
    ["Cancello una parte di un documento di Google?", ["La cronologia del documento tiene la versione di prima."], "Cancella", "Cancellata una parte di un documento"],
    ["Delete a part of a Google document?", ["The document's history keeps the version before."], "Delete", "Deleted a part of a document"]),
];

const LINEAR = [
  question({ tool: ["DeleteIssueLabel"] },
    ["Cancello l'etichetta \"{id|label|name:name}\" di Linear?", ["Sparisce anche dalle issue che ce l'hanno. Non si può annullare."], "Cancella l'etichetta", "Cancellata l'etichetta \"{id|label|name:name}\""],
    ["Delete the Linear label \"{id|label|name:name}\"?", ["It comes off every issue that has it. This cannot be undone."], "Delete label", "Deleted the label \"{id|label|name:name}\""]),
  question({ tool: ["DeleteIssueLabel"] },
    ["Cancello un'etichetta di Linear?", ["Sparisce dalle issue che ce l'hanno. Non si può annullare."], "Cancella l'etichetta", "Etichetta cancellata"],
    ["Delete a Linear label?", ["It comes off every issue that has it. This cannot be undone."], "Delete label", "Deleted a label"]),
  question({ tool: ["DeleteIssue"] },
    ["Cancello la issue {id|issue:human} di Linear?", ["\"{id|issue:name}\".", "Va nel cestino e si può ripristinare."], "Cancella la issue", "Cancellata la issue {id|issue:human}"],
    ["Delete the Linear issue {id|issue:human}?", ["\"{id|issue:name}\".", "It goes to the trash and can be restored."], "Delete issue", "Deleted the issue {id|issue:human}"]),
  question({ tool: ["DeleteComment"] },
    ["Cancello un commento di Linear?", ["Non si può annullare."], "Cancella il commento", "Commento cancellato"],
    ["Delete a Linear comment?", ["This cannot be undone."], "Delete comment", "Deleted a comment"]),
  question({ tool: ["DeleteProject", "DeleteInitiative", "DeleteDocument"] },
    ["Cancello \"{id|project|initiative|document:name}\" da Linear?", ["Con quello che contiene."], "Cancella", "Cancellato \"{id|project|initiative|document:name}\""],
    ["Delete \"{id|project|initiative|document:name}\" from Linear?", ["With what it holds."], "Delete", "Deleted \"{id|project|initiative|document:name}\""]),
  question({ tool: ["ShareDocument"] },
    ["Condivido il documento \"{id|document:name}\" con altri?", ["Chi riceve l'accesso lo vede subito."], "Condividi", "Documento \"{id|document:name}\" condiviso"],
    ["Share the document \"{id|document:name}\" with others?", ["Whoever gets access sees it at once."], "Share", "Shared \"{id|document:name}\""]),
  question({ tool: ["CreateIssue", "UpdateIssue", "BulkUpdateIssue"], when: { delegate: "." } },
    ["Affido la issue \"{title|id:name}\" a {delegate:name}?", ["Parte subito un lavoro su quella issue."], "Affida", "Affidata \"{title|id:name}\""],
    ["Hand the issue \"{title|id:name}\" to {delegate:name}?", ["Work on it starts at once."], "Hand over", "Handed over \"{title|id:name}\""]),
  question({ tool: ["CreateIssue", "UpdateIssue", "BulkUpdateIssue"] },
    ["Condivido la issue \"{title|id:name}\" fuori dal team?", ["Chi la riceve la vede subito."], "Condividi", "Condivisa \"{title|id:name}\""],
    ["Share the issue \"{title|id:name}\" outside the team?", ["Whoever receives it sees it at once."], "Share", "Shared \"{title|id:name}\""]),
  question({ tool: ["executeDestructive"] },
    ["Cancello qualcosa su {server}?", ["{operation|name|toolName}.", "Non so se si può annullare."], "Cancella", "Cancellazione eseguita su {server}"],
    ["Delete something on {server}?", ["{operation|name|toolName}.", "I do not know whether it can be undone."], "Delete", "Deleted on {server}"]),
];

const MESSAGING = [
  question({ tool: ["LabelDelete"] },
    ["Cancello l'etichetta \"{id|labelId:name}\" di WhatsApp?", ["Le chat restano, perdono l'etichetta."], "Cancella l'etichetta", "Cancellata l'etichetta \"{id|labelId:name}\""],
    ["Delete the WhatsApp label \"{id|labelId:name}\"?", ["The chats stay and lose the label."], "Delete label", "Deleted the label \"{id|labelId:name}\""]),
  question({ tool: ["delete_messages"] },
    ["Cancello {message_ids:count} messaggi dalla chat \"{chat_id:name}\"?", ["Non si può annullare."], "Cancella i messaggi", "Cancellati {message_ids:count} messaggi"],
    ["Delete {message_ids:count} messages from the chat \"{chat_id:name}\"?", ["This cannot be undone."], "Delete messages", "Deleted {message_ids:count} messages"]),
  question({ tool: ["delete_messages"] },
    ["Cancello più messaggi da {server}?", ["Non si può annullare."], "Cancella i messaggi", "Messaggi cancellati"],
    ["Delete several messages from {server}?", ["This cannot be undone."], "Delete messages", "Deleted messages"]),
  question({ tool: ["MessageDelete", "delete_message"] },
    ["Cancello un messaggio da {server}?", ["Non si può annullare."], "Cancella il messaggio", "Messaggio cancellato"],
    ["Delete a message from {server}?", ["This cannot be undone."], "Delete message", "Deleted a message"]),
  question({ tool: ["delete_chat_history", "ChatDelete", "delete_chat"] },
    ["Cancello la chat \"{chatId|chat_id:name}\" da {server}?", ["I messaggi spariscono. Non si può annullare."], "Cancella la chat", "Chat cancellata"],
    ["Delete the chat \"{chatId|chat_id:name}\" from {server}?", ["Its messages go. This cannot be undone."], "Delete chat", "Deleted a chat"]),
  question({ tool: ["GroupLeave", "leave_chat"] },
    ["Esco dal gruppo \"{groupId|id|chat_id:name}\" di {server}?", ["Per rientrare serve un nuovo invito."], "Esci dal gruppo", "Uscito dal gruppo"],
    ["Leave the {server} group \"{groupId|id|chat_id:name}\"?", ["Coming back needs a new invite."], "Leave group", "Left the group"]),
];

const DATABASE = [
  question(sql({ "sql|query": DELETES }),
    ["Cancello dati dal database di {server}?", ["La query è nei Dettagli.", "Non si può annullare."], "Cancella", "Dati cancellati su {server}"],
    ["Delete data from the {server} database?", ["The query is under Details.", "This cannot be undone."], "Delete", "Deleted data on {server}"]),
  question(sql(),
    ["Cambio dati nel database di {server}?", ["La query è nei Dettagli."], "Esegui", "Query eseguita su {server}"],
    ["Change data in the {server} database?", ["The query is under Details."], "Run", "Ran a query on {server}"]),
  question({ tool: ["apply_migration"] },
    ["Cambio la struttura del database di {server}?", ["Modifica \"{name}\".", "Non si annulla da qui."], "Applica", "Database di {server} aggiornato"],
    ["Change the structure of the {server} database?", ["Change \"{name}\".", "It cannot be undone from here."], "Apply", "Updated the {server} database"]),
  question({ tool: ["delete_branch", "reset_branch"] },
    ["Cancello le modifiche di un ramo di prova su {server}?", ["I dati di quel ramo spariscono."], "Cancella", "Ramo cancellato su {server}"],
    ["Discard a test branch on {server}?", ["The branch's data is lost."], "Discard", "Discarded a branch on {server}"]),
  question({ tool: ["merge_branch"] },
    ["Porto un ramo di prova nel database vero di {server}?", ["Il cambio vale subito per chi usa l'app."], "Porta in produzione", "Ramo portato in produzione"],
    ["Merge a test branch into the live {server} database?", ["The app's users see it at once."], "Merge", "Merged the branch"]),
  question({ tool: ["deploy_edge_function"] },
    ["Metto online la funzione \"{name}\" su {server}?", ["Chi la usa riceve subito la nuova versione."], "Metti online", "Online la funzione \"{name}\""],
    ["Deploy the function \"{name}\" on {server}?", ["Whoever uses it gets the new version at once."], "Deploy", "Deployed \"{name}\""]),
];

const STRIPE_AMOUNT = "{parameters.amount:money:parameters.currency}";

const STRIPE = [
  question(stripe({ "stripe_api_operation_id|operation_id": "Refund" }),
    [`Rimborso ${STRIPE_AMOUNT} con Stripe?`, ["Il rimborso non si annulla."], `Rimborsa ${STRIPE_AMOUNT}`, `Rimborsati ${STRIPE_AMOUNT}`],
    [`Refund ${STRIPE_AMOUNT} with Stripe?`, ["A refund cannot be undone."], `Refund ${STRIPE_AMOUNT}`, `Refunded ${STRIPE_AMOUNT}`]),
  question(stripe({ "stripe_api_operation_id|operation_id": "Refund", "parameters.amount": "." }),
    ["Faccio un rimborso parziale con Stripe?", ["Importo indicato: {parameters.amount}, nell'unità minima della valuta (i centesimi, per l'euro).", "Il rimborso non si annulla."], "Rimborsa", "Rimborso fatto"],
    ["Make a partial refund with Stripe?", ["Amount given: {parameters.amount}, in the smallest unit of the currency (cents, for the euro).", "A refund cannot be undone."], "Refund", "Refunded"]),
  question(stripe({ "stripe_api_operation_id|operation_id": "Refund", "parameters.amount": "^$" }),
    ["Faccio un rimborso con Stripe?", ["L'importo non è indicato: di solito è tutto il pagamento.", "Il rimborso non si annulla."], "Rimborsa", "Rimborso fatto"],
    ["Make a refund with Stripe?", ["No amount is given: usually the whole payment.", "A refund cannot be undone."], "Refund", "Refunded"]),
  question(stripe({ "stripe_api_operation_id|operation_id": "Payout|Transfer" }),
    [`Mando ${STRIPE_AMOUNT} fuori dal saldo Stripe?`, ["Verso il conto indicato nei Dettagli."], `Manda ${STRIPE_AMOUNT}`, `Mandati ${STRIPE_AMOUNT}`],
    [`Send ${STRIPE_AMOUNT} out of your Stripe balance?`, ["To the account under Details."], `Send ${STRIPE_AMOUNT}`, `Sent ${STRIPE_AMOUNT}`]),
  question(stripe({ "stripe_api_operation_id|operation_id": "^Delete" }),
    ["Cancello qualcosa dal tuo Stripe?", ["Non si può annullare."], "Cancella", "Cancellato su Stripe"],
    ["Delete something from your Stripe?", ["This cannot be undone."], "Delete", "Deleted on Stripe"]),
  question(stripe(),
    ["Cambio qualcosa nel tuo Stripe, dove ci sono soldi e clienti?", ["La chiamata è nei Dettagli."], "Procedi", "Stripe cambiato"],
    ["Change something in your Stripe, where money and customers are?", ["The call is under Details."], "Go ahead", "Changed Stripe"]),
];

/** A write of a site that names what the call or the chat holds of it: the verb, where, what matters, the button and the fold. */
const SITE_NAMED = [
  ["publish", ["Pubblico", "sul sito", "Lo vede chi apre il sito.", "Pubblica", "Pubblicato sul sito"], ["Publish", "on the site", "Visitors of the site see it.", "Publish", "Published on the site"]],
  ["send", ["Spedisco", "dal sito", "Arriva ai destinatari e non si ritira.", "Spedisci", "Spedito dal sito"], ["Send", "from the site", "It reaches the recipients and cannot be taken back.", "Send", "Sent from the site"]],
  ["delete", ["Cancello", "dal sito", "Non so se si può recuperare.", "Cancella", "Cancellato dal sito"], ["Delete", "from the site", "I do not know whether it can be recovered.", "Delete", "Deleted from the site"]],
  ["create", ["Aggiungo", "al sito", "Se è pubblicato, si vede subito.", "Aggiungi", "Aggiunto al sito"], ["Add", "to the site", "If it is published, it shows at once.", "Add", "Added to the site"]],
  ["change", ["Modifico", "sul sito", "Se è pubblicato, si vede subito.", "Modifica", "Modificato sul sito"], ["Change", "on the site", "If it is published, it shows at once.", "Change", "Changed on the site"]],
];

const WIX = [
  question(wix({ "request.action": "^$" }),
    ["Eseguo sul tuo sito un programma che non so leggere?", ["Può cambiare o cancellare dati. Il programma è nei Dettagli."], "Esegui", "Programma eseguito sul sito"],
    ["Run a program on your site that I cannot read?", ["It can change or delete data. The program is under Details."], "Run", "Ran a program on the site"]),
  question(wix({ "request.action": "^read$" }),
    ["Leggo dati dal sito?", ["Sito \"{siteId:name}\".", "Non cambia niente."], "Leggi", "Letti i dati del sito"],
    ["Read data from the site?", ["Site \"{siteId:name}\".", "It changes nothing."], "Read", "Read data from the site"]),
  question(wix({ "request.action": "^publish$", "request.segment": "site-publisher|site" }),
    ["Pubblico il sito \"{siteId:name}\"?", ["Le modifiche diventano visibili a tutti."], "Pubblica il sito", "Sito pubblicato"],
    ["Publish the site \"{siteId:name}\"?", ["The changes become visible to everyone."], "Publish site", "Published the site"]),
  question(wix({ "request.action": "^publish$", "request.segment": "site-publisher|site" }),
    ["Pubblico il sito?", ["Le modifiche diventano visibili a tutti."], "Pubblica il sito", "Sito pubblicato"],
    ["Publish the site?", ["The changes become visible to everyone."], "Publish site", "Published the site"]),
  ...SITE_NAMED.map(([action, it, en]) => {
    /* What is changed is named by its id alone: a name in the body is what it will be called, not what it is. */
    const name = /^(create|send)$/.test(action) ? "{request.id:name|request.title}" : "{request.id:name}";
    return question(wix({ "request.action": `^${action}$` }),
      [`${it[0]} {request.resource} "${name}" ${it[1]}?`, ["Sito \"{siteId:name}\".", it[2]], it[3], it[4]],
      [`${en[0]} {request.resource} "${name}" ${en[1]}?`, ["Site \"{siteId:name}\".", en[2]], en[3], en[4]]);
  }),
  question(wix({ "request.action": "^publish$" }),
    ["Pubblico {request.resource} sul sito?", ["Lo vede chi apre il sito.", "Sito \"{siteId:name}\"."], "Pubblica", "Pubblicato sul sito"],
    ["Publish {request.resource} on the site?", ["Visitors of the site see it.", "Site \"{siteId:name}\"."], "Publish", "Published on the site"]),
  question(wix({ "request.action": "^send$" }),
    ["Spedisco {request.resource} dal sito?", ["Arriva ai destinatari e non si ritira.", "Sito \"{siteId:name}\"."], "Spedisci", "Spedito dal sito"],
    ["Send {request.resource} from the site?", ["It reaches the recipients and cannot be taken back.", "Site \"{siteId:name}\"."], "Send", "Sent from the site"]),
  question(wix({ "request.action": "^delete$" }),
    ["Cancello {request.resource} dal sito?", ["\"{request.id:name}\".", "Sito \"{siteId:name}\".", "Non so se si può recuperare."], "Cancella", "Cancellato dal sito"],
    ["Delete {request.resource} from the site?", ["\"{request.id:name}\".", "Site \"{siteId:name}\".", "I do not know whether it can be recovered."], "Delete", "Deleted from the site"]),
  question(wix({ "request.action": "^create$" }),
    ["Aggiungo {request.resource} al sito?", ["Sito \"{siteId:name}\".", "Se è pubblicato, si vede subito."], "Aggiungi", "Aggiunto al sito"],
    ["Add {request.resource} to the site?", ["Site \"{siteId:name}\".", "If it is published, it shows at once."], "Add", "Added to the site"]),
  question(wix({ "request.action": "^change$" }),
    ["Modifico {request.resource} sul sito?", ["\"{request.id:name}\".", "Sito \"{siteId:name}\".", "Se è pubblicato, si vede subito."], "Modifica", "Modificato sul sito"],
    ["Change {request.resource} on the site?", ["\"{request.id:name}\".", "Site \"{siteId:name}\".", "If it is published, it shows at once."], "Change", "Changed on the site"]),
  question(wix({ "request.action": "^delete$" }),
    ["Cancello qualcosa dal sito?", ["Parte: {request.segment}.", "Non so se si può recuperare."], "Cancella", "Cancellato dal sito"],
    ["Delete something from the site?", ["Part: {request.segment}.", "I do not know whether it can be recovered."], "Delete", "Deleted from the site"]),
  question(wix({ "request.action": "^publish$|^send$" }),
    ["Rendo pubblico qualcosa del sito?", ["Parte: {request.segment}.", "Lo vede chi apre il sito o lo riceve."], "Pubblica", "Pubblicato dal sito"],
    ["Make something of the site public?", ["Part: {request.segment}.", "Visitors or recipients see it."], "Publish", "Published from the site"]),
  question(wix({}),
    ["Cambio qualcosa sul sito?", ["Parte: {request.segment}.", "Se è pubblicato, si vede subito."], "Cambia", "Cambiato sul sito"],
    ["Change something on the site?", ["Part: {request.segment}.", "If it is published, it shows at once."], "Change", "Changed on the site"]),
];

const BROWSER_PLACE = "{host|label:human}";

/** What a dialog or a list counts, as a pattern of the page's own words, and how the question says it. */
const COUNTED = [
  ["messaggi|messages", "messaggi", "messages"],
  ["mail|emails?", "email", "emails"],
  ["conversazioni|conversations", "conversazioni", "conversations"],
  ["file|files", "file", "files"],
  ["foto|photos", "foto", "photos"],
  ["contatti|contacts", "contatti", "contacts"],
  ["elementi|items", "elementi", "items"],
];

const BROWSER = [
  question(browser({ class: "^purchase$" }),
    ["Pago {amount} su {host}?", ["Premo \"{label}\" nella pagina.", "Un pagamento fatto non si annulla da qui."], "Paga {amount}", "Pagati {amount} su {host}"],
    ["Pay {amount} on {host}?", ["I press \"{label}\" on the page.", "A payment cannot be undone from here."], "Pay {amount}", "Paid {amount} on {host}"]),
  question(browser({ class: "^purchase$" }),
    ["Confermo un pagamento su {host}?", ["Premo \"{label}\".", "Non ho letto l'importo: è nella pagina."], "Paga", "Pagamento confermato su {host}"],
    ["Confirm a payment on {host}?", ["I press \"{label}\".", "I did not read the amount: it is on the page."], "Pay", "Confirmed a payment on {host}"]),
  question(browser({ class: "^refund$" }),
    ["Rimborso {amount} su {host}?", ["Premo \"{label}\".", "Un rimborso non si annulla."], "Rimborsa {amount}", "Rimborsati {amount} su {host}"],
    ["Refund {amount} on {host}?", ["I press \"{label}\".", "A refund cannot be undone."], "Refund {amount}", "Refunded {amount} on {host}"]),
  question(browser({ class: "^refund$" }),
    ["Faccio un rimborso su {host}?", ["Premo \"{label}\".", "Un rimborso non si annulla."], "Rimborsa", "Rimborso fatto su {host}"],
    ["Make a refund on {host}?", ["I press \"{label}\".", "A refund cannot be undone."], "Refund", "Refunded on {host}"]),
  question(browser({ class: "^payoutOrBank$" }),
    ["Muovo {amount} su {host}?", ["Premo \"{label}\".", "Un bonifico inviato non si richiama da qui."], "Conferma {amount}", "Confermati {amount} su {host}"],
    ["Move {amount} on {host}?", ["I press \"{label}\".", "A transfer cannot be recalled from here."], "Confirm {amount}", "Confirmed {amount} on {host}"]),
  question(browser({ class: "^payoutOrBank$" }),
    ["Cambio soldi o coordinate bancarie su {host}?", ["Premo \"{label}\"."], "Conferma", "Confermato su {host}"],
    ["Change money or bank details on {host}?", ["I press \"{label}\"."], "Confirm", "Confirmed on {host}"]),
  question(browser({ class: "^moneyActionPage$" }),
    ["Premo \"{label}\" su {host}?", ["È una pagina di pagamenti o conti.", "{amount}."], "Premi", "Premuto \"{label}\" su {host}"],
    ["Press \"{label}\" on {host}?", ["It is a page of payments or accounts.", "{amount}."], "Press", "Pressed \"{label}\" on {host}"]),
  question(browser({ class: "^deletion$", context: "(svuot|empty)[^?!]{0,30}(cestino|trash|bin)" }),
    ["Svuoto il cestino di {host}?", ["{context}.", "Di solito non si può annullare."], "Svuota", "Svuotato il cestino di {host}"],
    ["Empty the trash of {host}?", ["{context}.", "This usually cannot be undone."], "Empty trash", "Emptied the trash of {host}"]),
  ...COUNTED.map(([noun, it, en]) =>
    question(browser({ class: "^deletion$", context: `\\d\\s+(${noun})` }),
      [`Cancello {context:number:${noun}} ${it} da {host}?`, ["{context}.", "Di solito non si può annullare."], "Cancella", `Cancellati {context:number:${noun}} ${it} da {host}`],
      [`Delete {context:number:${noun}} ${en} from {host}?`, ["{context}.", "This usually cannot be undone."], "Delete", `Deleted {context:number:${noun}} ${en} from {host}`])),
  question(browser({ class: "^deletion$" }),
    ["Cancello qualcosa su {host} premendo \"{label}\"?", ["{context}.", "Di solito non si può annullare."], "Cancella", "Cancellato su {host}"],
    ["Delete something on {host} by pressing \"{label}\"?", ["{context}.", "This usually cannot be undone."], "Delete", "Deleted on {host}"]),
  question(browser({ class: "^deletion$" }),
    ["Cancello qualcosa su {host}?", ["Di solito non si può annullare."], "Cancella", "Cancellato su {host}"],
    ["Delete something on {host}?", ["This usually cannot be undone."], "Delete", "Deleted on {host}"]),
  question(browser({ class: "^keyRotation$" }),
    ["Cambio una chiave di accesso su {host}?", ["Chi usa quella di prima smette di funzionare."], "Cambia la chiave", "Chiave cambiata su {host}"],
    ["Replace an access key on {host}?", ["Whatever uses the old one stops working."], "Replace key", "Replaced a key on {host}"]),
  question(browser({ class: "^liveMode$" }),
    ["Metto in funzione dal vero {host}?", ["Premo \"{label}\".", "Da lì soldi e clienti sono reali."], "Vai dal vero", "{host} in funzione dal vero"],
    ["Switch {host} to live?", ["I press \"{label}\".", "From there money and customers are real."], "Go live", "Switched {host} to live"]),
  question(browser({ class: "^sendOnBehalf$", label: "pubblica|publish|\\bpost\\b|tweet" }),
    ["Pubblico a tuo nome su {host}?", ["Premo \"{label}\".", "Lo vede subito chi può leggerlo."], "Pubblica", "Pubblicato su {host}"],
    ["Publish in your name on {host}?", ["I press \"{label}\".", "Whoever can read it sees it at once."], "Publish", "Published on {host}"]),
  question(browser({ class: "^sendOnBehalf$" }),
    ["Invio a tuo nome su {host}?", ["Premo \"{label}\".", "Chi lo riceve lo vede subito."], "Invia", "Inviato su {host}"],
    ["Send in your name on {host}?", ["I press \"{label}\".", "Whoever receives it sees it at once."], "Send", "Sent on {host}"]),
  question(browser({}, ["fill_secret"]),
    ["Scrivo la tua password nella pagina di {host}?", ["La password non passa dalla chat."], "Scrivi la password", "Password scritta su {host}"],
    ["Type your password into the page of {host}?", ["The password does not go through the chat."], "Type password", "Typed the password on {host}"]),
  question(browser({}, ["upload_file"]),
    ["Carico \"{filePath|paths:base}\" su {host}?", ["Il sito riceve il file."], "Carica", "Caricato \"{filePath|paths:base}\" su {host}"],
    ["Upload \"{filePath|paths:base}\" to {host}?", ["The site receives the file."], "Upload", "Uploaded \"{filePath|paths:base}\" to {host}"]),
  question(browser({}, ["click", "drag", "press_key", "type_text", "handle_dialog", "fill", "fill_form"]),
    [`Premo \"{label}\" su ${BROWSER_PLACE}?`, ["{context}.", "Guarda la pagina se non sei sicuro."], "Premi", "Premuto \"{label}\""],
    [`Press \"{label}\" on ${BROWSER_PLACE}?`, ["{context}.", "Look at the page if unsure."], "Press", "Pressed \"{label}\""]),
  question(browser({}, ["click", "drag", "press_key", "type_text", "handle_dialog", "fill", "fill_form"]),
    ["Premo un pulsante che non riesco a leggere su {host}?", ["Guarda la pagina prima di dire sì."], "Premi", "Pulsante premuto su {host}"],
    ["Press a button I cannot read on {host}?", ["Look at the page before you say yes."], "Press", "Pressed a button on {host}"]),
  question(browser({}),
    ["Faccio un'azione delicata su una pagina del browser?", ["Guarda la pagina prima di dire sì."], "Procedi", "Azione fatta nel browser"],
    ["Do something sensitive on a browser page?", ["Look at the page before you say yes."], "Go ahead", "Done in the browser"]),
];

/** The same nouns where the call touches more than one. */
const RESOURCES_MANY = {
  products: ["più prodotti", "several products"],
  inventory: ["le giacenze di più prodotti", "the stock of several products"],
  collections: ["più collezioni", "several collections"],
  categories: ["più categorie", "several categories"],
  posts: ["più articoli del blog", "several blog posts"],
  "draft-posts": ["più articoli del blog", "several blog posts"],
  tags: ["più tag", "several tags"],
  contacts: ["più contatti", "several contacts"],
  bookings: ["più prenotazioni", "several bookings"],
  services: ["più servizi", "several services"],
  orders: ["più ordini", "several orders"],
  payments: ["più pagamenti", "several payments"],
  refunds: ["più rimborsi", "several refunds"],
  coupons: ["più coupon", "several coupons"],
  members: ["più iscritti", "several members"],
  events: ["più eventi", "several events"],
  forms: ["più moduli", "several forms"],
  submissions: ["più risposte ai moduli", "several form submissions"],
  domains: ["più domini", "several domains"],
  campaigns: ["più campagne email", "several email campaigns"],
  files: ["più file", "several files"],
  media: ["più file", "several files"],
  pages: ["più pagine", "several pages"],
  redirects: ["più reindirizzamenti", "several redirects"],
  items: ["più elementi", "several items"],
  plans: ["più piani", "several plans"],
  invoices: ["più fatture", "several invoices"],
  discounts: ["più sconti", "several discounts"],
};

/** The noun a REST path names, with its article, by the path's last word. */
const RESOURCES = {
  products: ["un prodotto", "a product"],
  inventory: ["le giacenze", "the stock"],
  collections: ["una collezione", "a collection"],
  categories: ["una categoria", "a category"],
  posts: ["un articolo del blog", "a blog post"],
  "draft-posts": ["un articolo del blog", "a blog post"],
  tags: ["un tag", "a tag"],
  contacts: ["un contatto", "a contact"],
  bookings: ["una prenotazione", "a booking"],
  services: ["un servizio", "a service"],
  orders: ["un ordine", "an order"],
  payments: ["un pagamento", "a payment"],
  refunds: ["un rimborso", "a refund"],
  coupons: ["un coupon", "a coupon"],
  members: ["un iscritto", "a member"],
  events: ["un evento", "an event"],
  forms: ["un modulo", "a form"],
  submissions: ["una risposta a un modulo", "a form submission"],
  domains: ["un dominio", "a domain"],
  campaigns: ["una campagna email", "an email campaign"],
  files: ["un file", "a file"],
  media: ["un file", "a file"],
  pages: ["una pagina", "a page"],
  redirects: ["un reindirizzamento", "a redirect"],
  items: ["un elemento", "an item"],
  plans: ["un piano", "a plan"],
  invoices: ["una fattura", "an invoice"],
  discounts: ["uno sconto", "a discount"],
};

/** What a value of an argument is said as. */
const WORDS = {
  reader: ["in sola lettura", "to read only"],
  commenter: ["per commentare", "to comment"],
  writer: ["per modificare", "to edit"],
  owner: ["da proprietario", "as owner"],
  accepted: ["sì", "yes"],
  declined: ["no", "no"],
  tentative: ["forse", "maybe"],
  off: ["spento", "off"],
};

/** The names of the arguments in the Details of a question. */
const LABELS = {
  path: ["Percorso", "Path"],
  voices: ["Agenti", "Agents"],
  agents: ["Agenti di codice", "Coding agents"],
  commit: ["Cambio", "Change"],
  user_google_email: ["Account", "Account"],
  trashed: ["Nel cestino", "In the trash"],
  share_with: ["Con", "With"],
  share_type: ["Tipo di accesso", "Kind of access"],
  account: ["Conto", "Account"],
  period: ["Periodo", "Period"],
  overwrite: ["Sovrascrive", "Overwrites"],
  command: ["Comando", "Command"],
  code: ["Programma", "Program"],
  file_name: ["Nome del file", "File name"],
  name: ["Nome", "Name"],
  title: ["Titolo", "Title"],
  summary: ["Titolo", "Title"],
  to: ["A", "To"],
  recipients: ["Destinatari", "Recipients"],
  attendees: ["Invitati", "Guests"],
  amount: ["Importo", "Amount"],
  currency: ["Valuta", "Currency"],
  url: ["Indirizzo", "Address"],
  method: ["Metodo", "Method"],
  content: ["Contenuto", "Content"],
  body: ["Testo", "Text"],
  query: ["Query", "Query"],
  sql: ["Query", "Query"],
  action: ["Operazione", "Operation"],
  id: ["Identificativo", "Identifier"],
  role: ["Ruolo", "Role"],
  siteId: ["Sito", "Site"],
  file_id: ["File", "File"],
  folder_id: ["Cartella", "Folder"],
  event_id: ["Evento", "Event"],
  start_time: ["Inizio", "Start"],
  end_time: ["Fine", "End"],
};

const table = (rows) => Object.fromEntries(Object.entries(rows).map(([key, [it, en]]) => [key, { it, en }]));

/** The connectors whose tools a group of entries words: a tool of the same name on another server is not theirs. */
const of = (connectors, entries) => entries.map((entry) => ({ ...entry, connectors }));

/** The product's own tools, by the server that holds each. */
const OWN = { close_artifact: "artifacts", page_delete: "pages", manage_voice_skill: "skills", delete_skill: "skills", write_skill: "skills", edit_skill: "skills", propose_rule_change: "skills" };
/** Tools of no server: the head's own. */
const BUILTIN = ["execute_code", "bash_tool", "run_tools_with_code", "run_tools_with_bash", "create_file", "edit_file"];

const ownServer = (entry) => {
  if (entry.server !== undefined) return entry;
  if (BUILTIN.includes(entry.tool[0])) return { ...entry, server: "" };
  return OWN[entry.tool[0]] ? { ...entry, server: OWN[entry.tool[0]] } : entry;
};

/** The most entries the head's schema takes (`toolApprovalQuestionsSchema`): past it the head would not start. */
export const QUESTIONS_MAX = 4096;

/**
 * The questions of one installation: each entry of a connector is repeated for the server names it is mounted under, and dropped
 * where it is not. `mounted` is `[{ name, connector }]`.
 */
export function scopeQuestions(questions, mounted) {
  let room = QUESTIONS_MAX - questions.templates.filter((entry) => entry.connectors === undefined).length;
  /* A server whose entries no longer fit is asked about in plain words: better than a head that refuses its configuration. */
  const worded = mounted.filter(({ connector }) => {
    const size = questions.templates.filter((entry) => entry.connectors?.includes(connector)).length;
    if (size > room) return false;
    room -= size;
    return true;
  });
  const templates = questions.templates.flatMap(({ connectors, ...entry }) =>
    connectors === undefined ? [entry] : worded.filter(({ connector }) => connectors.includes(connector)).map(({ name }) => ({ ...entry, server: name })),
  );
  return { ...questions, templates };
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** `endpoints.agents.toolApproval.questions`, as the head reads it. */
export const QUESTIONS = deepFreeze({
  templates: [
    ...FILES.map(ownServer),
    ...PRODUCT.map(ownServer),
    ...of(["google-workspace"], GOOGLE),
    ...of(["linear", "atlassian"], LINEAR),
    ...of(["whatsapp", "telegram"], MESSAGING),
    ...of(["supabase", "neon", "postgres"], DATABASE),
    ...of(["stripe"], STRIPE),
    ...of(["wix"], WIX),
    ...BROWSER,
  ],
  resources: table(RESOURCES),
  resourcesMany: table(RESOURCES_MANY),
  words: table(WORDS),
  labels: table(LABELS),
});
