// The connectors this product supports, one entry each. Every field was read from the vendor's own pages (`sources`), never
// from memory: the streamable HTTP address, how the vendor signs a client in, and the names of the tools that only read.
//
//   auth.kind "oauth"  the vendor's server publishes OAuth metadata with a dynamic client registration endpoint, so the person only signs in
//   auth.kind "key"    the vendor documents a bearer key or token for the remote server (`header`, `scheme`, where it is made, how)
//   auth.kind "app"    the vendor requires an app registered with it (client id and secret); `authorizationUrl`, `tokenUrl`, `scope`, `appUrl`, `appHelp`
//   auth.kind "hosted"  no vendor server: a container of the installation itself (`hosted`: `google-workspace`), with the steps to make the Google OAuth client it needs (`appUrl`, `appHelp`, `apis`); it has no `url`
//   auth.kind "messaging" no vendor server either: a person's own account in a container of the installation (`hosted`: `openwa` for WhatsApp, `telegram`), linked from the Connections page and not made of anything typed; `help` the lines of advice; it has no `url`
//
//   auth.kind "database"  no vendor server either: a process of the head's own image (the database server `@bytebase/dbhub`, behind the launcher of `deploy/overlay/mcp`), started over stdio with the
//                         connection a form asks for, kept as one credential. `launch` is how it is started, `defaults` and `sslModes` what the form offers, `readOnlyTools` the tools that only read when the
//                         connector is made read-only (the launcher is told `--read-only`); it has no `url`
//
// `readTools` holds names or globs (`*` only) of tools that ONLY read. A tool the vendor does not list as read-only is not in it, so it
// asks first (`gateUnclassified`). The brand colours live only in `logos/<id>.svg`.

import { GWS_ACCOUNT_PORTS } from "../../../tenant/hosted-servers.mjs";
import { DEFAULTS, SSL_MODES } from "../../../../deploy/overlay/mcp/postgres-connection.mjs";
import { POSTGRES_LAUNCH } from "./database.mjs";
import { LINEAR_FORMER_READ_TOOLS, LINEAR_READ_TOOLS, LINEAR_URL } from "../../../tenant/catalog-reads.mjs";

/** @param {unknown} value */
function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

const entries = [
  {
    id: "linear",
    name: "Linear",
    summary: {
      en: "Find, create and update Linear issues, projects and comments.",
      it: "Cerca, crea e aggiorna issue, progetti e commenti di Linear.",
    },
    access: {
      en: "It can read your issues, projects and documents, and create and edit them.",
      it: "Può leggere le tue issue, i progetti e i documenti, e crearli e modificarli.",
    },
    url: LINEAR_URL,
    auth: { kind: "oauth" },
    readTools: LINEAR_READ_TOOLS,
    formerReadTools: [LINEAR_FORMER_READ_TOOLS],
    voices: "chat",
    // `otherwise` is the same call on a server that still lists the former names.
    check: { tool: "ListProjects", arguments: { view: { type: "All" } }, otherwise: { tool: "list_projects", arguments: {} }, noun: { en: "projects", it: "progetti" } },
    sources: ["https://linear.app/docs/mcp", "https://mcp.linear.app/.well-known/oauth-authorization-server"],
  },
  {
    id: "notion",
    name: "Notion",
    summary: {
      en: "Search, read and edit the pages and databases of your Notion workspace.",
      it: "Cerca, leggi e modifica le pagine e i database del tuo spazio di lavoro Notion.",
    },
    access: {
      en: "It can search and read your pages and databases, and create, edit and move them.",
      it: "Può cercare e leggere le tue pagine e i database, e crearli, modificarli e spostarli.",
    },
    url: "https://mcp.notion.com/mcp",
    auth: { kind: "oauth" },
    readTools: [
      "notion-search",
      "notion-ai-search",
      "notion-connector-search",
      "notion-memory-search",
      "notion-fetch",
      "notion-get-*",
      "notion-list-*",
      "notion-query-*",
      "notion-view-version",
    ],
    voices: "chat",
    check: { tool: "notion-get-self", arguments: {} },
    sources: [
      "https://developers.notion.com/guides/mcp/mcp-supported-tools",
      "https://developers.notion.com/guides/mcp/build-mcp-client",
    ],
  },
  {
    id: "slack",
    name: "Slack",
    summary: {
      en: "Search and read Slack conversations, and post messages.",
      it: "Cerca e leggi le conversazioni di Slack, e pubblica messaggi.",
    },
    access: {
      en: "It can search and read the channels, threads, files, people and canvases you can see, and send messages, create channels and write canvases as you.",
      it: "Può cercare e leggere i canali, i thread, i file, le persone e i canvas che vedi tu, e inviare messaggi, creare canali e scrivere canvas a tuo nome.",
    },
    url: "https://mcp.slack.com/mcp",
    auth: {
      kind: "app",
      authorizationUrl: "https://slack.com/oauth/v2_user/authorize",
      tokenUrl: "https://slack.com/api/oauth.v2.user.access",
      scope:
        "search:read.public search:read.private search:read.mpim search:read.im search:read.files search:read.users files:read files:write emoji:read chat:write channels:history groups:history mpim:history im:history channels:read groups:read im:read mpim:read channels:write groups:write im:write mpim:write reactions:read reactions:write canvases:read canvases:write lists:read lists:write users:read users:read.email",
      appUrl: "https://api.slack.com/apps",
      appHelp: {
        en: [
          "Open the Slack apps page and create an app from scratch in your workspace.",
          "Under OAuth & Permissions, add the redirect address shown above as a redirect URL.",
          "Turn on MCP access in the app's settings. Slack lets only apps internal to a workspace or listed in its Marketplace use MCP.",
          "Copy the client id and the client secret from Basic Information and paste them below.",
        ],
        it: [
          "Apri la pagina delle app di Slack e crea un'app da zero nel tuo workspace.",
          "In OAuth & Permissions aggiungi come redirect URL l'indirizzo di reindirizzamento mostrato sopra.",
          "Attiva l'accesso MCP nelle impostazioni dell'app. Slack lo consente solo alle app interne a un workspace o presenti nel suo Marketplace.",
          "Copia il client id e il client secret da Basic Information e incollali qui sotto.",
        ],
      },
    },
    readTools: ["slack_search_*", "slack_read_*", "slack_list_channel_members", "slack_get_reactions"],
    voices: "chat",
    check: { tool: "slack_read_user_profile", arguments: {} },
    sources: [
      "https://docs.slack.dev/ai/slack-mcp-server",
      "https://mcp.slack.com/.well-known/oauth-protected-resource",
      "https://github.com/geobio/slack-official-mcp-tools-list",
    ],
  },
  {
    id: "atlassian",
    name: "Jira and Confluence",
    summary: {
      en: "Search and update Jira work items and Confluence pages.",
      it: "Cerca e aggiorna gli elementi di lavoro di Jira e le pagine di Confluence.",
    },
    access: {
      en: "It can read your Jira work items, boards and Confluence pages, and create and edit them, within what your Atlassian account is allowed to do.",
      it: "Può leggere gli elementi di lavoro di Jira, le board e le pagine di Confluence, e crearli e modificarli, entro ciò che il tuo account Atlassian può fare.",
    },
    url: "https://mcp.atlassian.com/v2/mcp",
    auth: { kind: "oauth" },
    readTools: [
      "atlassianUserInfo",
      "getAccessibleAtlassianResources",
      "discover",
      "executeRead",
      "get*",
      "list*",
      "search*",
      "query*",
      "lookup*",
      "scan*",
      "download*",
      "diff*",
    ],
    voices: "chat",
    check: { tool: "atlassianUserInfo", arguments: {} },
    sources: [
      "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/",
      "https://support.atlassian.com/atlassian-ai-gateway/docs/supported-tools/",
      "https://mcp.atlassian.com/.well-known/oauth-authorization-server",
    ],
  },
  {
    id: "github",
    name: "GitHub",
    summary: {
      en: "Browse GitHub repositories, issues, pull requests and Actions runs, and change them.",
      it: "Sfoglia repository, issue, pull request ed esecuzioni di Actions su GitHub, e modificale.",
    },
    access: {
      en: "It can read repositories, issues, pull requests, Actions runs and security alerts, and create and change them, within what your token allows.",
      it: "Può leggere repository, issue, pull request, esecuzioni di Actions e avvisi di sicurezza, e crearli e modificarli, entro ciò che il tuo token consente.",
    },
    url: "https://api.githubcopilot.com/mcp/",
    auth: {
      kind: "key",
      header: "Authorization",
      scheme: "Bearer",
      keyUrl: "https://github.com/settings/personal-access-tokens/new",
      keyName: { en: "Personal access token", it: "Token di accesso personale" },
      keyHelp: {
        en: [
          "Open the link to create a fine-grained personal access token.",
          "Pick the repositories it may reach, and give it only the permissions you want Vera to have.",
          "Create it, copy it (GitHub shows it once) and paste it below.",
        ],
        it: [
          "Apri il link per creare un token di accesso personale a grana fine.",
          "Scegli i repository che può raggiungere e dagli solo i permessi che vuoi dare all'assistente.",
          "Crealo, copialo (GitHub lo mostra una volta sola) e incollalo qui sotto.",
        ],
      },
    },
    readTools: [
      "get_*",
      "list_*",
      "search_*",
      "actions_get",
      "actions_list",
      "issue_read",
      "pull_request_read",
      "projects_get",
      "projects_list",
      "custom_properties_read",
      "repository_ruleset_read",
    ],
    voices: "chat",
    check: { tool: "get_me", arguments: {} },
    sources: [
      "https://github.com/github/github-mcp-server",
      "https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp/set-up-the-github-mcp-server",
    ],
  },
  {
    id: "stripe",
    name: "Stripe",
    summary: {
      en: "Look up Stripe customers, payments, invoices and subscriptions, and search Stripe's documentation.",
      it: "Consulta clienti, pagamenti, fatture e abbonamenti di Stripe, e cerca nella documentazione di Stripe.",
    },
    access: {
      en: "It can read your Stripe data, such as customers, payments, invoices and subscriptions, and create or change them, within the permissions you grant when you sign in.",
      it: "Può leggere i tuoi dati Stripe, come clienti, pagamenti, fatture e abbonamenti, e crearli o modificarli, entro i permessi che concedi quando accedi.",
    },
    url: "https://mcp.stripe.com",
    auth: { kind: "oauth" },
    readTools: [
      "stripe_api_search",
      "stripe_api_details",
      "stripe_api_read",
      "get_stripe_account_info",
      "get_balance_summary",
      "search_stripe_documentation",
    ],
    voices: "chat",
    check: { tool: "get_stripe_account_info", arguments: {} },
    sources: ["https://docs.stripe.com/mcp", "https://access.stripe.com/.well-known/oauth-authorization-server/mcp"],
  },
  {
    id: "sentry",
    name: "Sentry",
    summary: {
      en: "Search Sentry errors, traces and logs, and look into issues.",
      it: "Cerca errori, trace e log in Sentry, e analizza le issue.",
    },
    access: {
      en: "It can read your organizations, projects, issues, events, traces and replays, and update issues and create projects and alerts.",
      it: "Può leggere le tue organizzazioni, i progetti, le issue, gli eventi, i trace e i replay, e aggiornare le issue e creare progetti e avvisi.",
    },
    url: "https://mcp.sentry.dev/mcp",
    auth: { kind: "oauth" },
    readTools: ["find_*", "get_*", "search_*", "whoami"],
    voices: "chat",
    check: { tool: "find_organizations", arguments: {}, noun: { en: "organizations", it: "organizzazioni" } },
    sources: ["https://mcp.sentry.dev/", "https://github.com/getsentry/sentry-mcp"],
  },
  {
    id: "asana",
    name: "Asana",
    summary: {
      en: "Find, create and update Asana tasks and projects.",
      it: "Cerca, crea e aggiorna le attività e i progetti di Asana.",
    },
    access: {
      en: "It can read your tasks, projects, portfolios and comments, and create and change them.",
      it: "Può leggere le tue attività, i progetti, i portfolio e i commenti, e crearli e modificarli.",
    },
    url: "https://mcp.asana.com/v2/mcp",
    auth: {
      kind: "app",
      authorizationUrl: "https://app.asana.com/-/oauth_authorize",
      tokenUrl: "https://app.asana.com/-/oauth_token",
      scope: "default",
      appUrl: "https://app.asana.com/0/my-apps",
      appHelp: {
        en: [
          "Open the Asana developer console and select Create new app.",
          "Name it and choose MCP app as the type.",
          "Under OAuth, add the redirect address shown above as a redirect URL.",
          "Under Manage distribution, pick your workspace.",
          "Copy the client id and the client secret of the app and paste them below.",
        ],
        it: [
          "Apri la console per sviluppatori di Asana e scegli Create new app.",
          "Dagli un nome e scegli MCP app come tipo.",
          "In OAuth aggiungi come redirect URL l'indirizzo di reindirizzamento mostrato sopra.",
          "In Manage distribution scegli il tuo workspace.",
          "Copia il client id e il client secret dell'app e incollali qui sotto.",
        ],
      },
    },
    readTools: ["get_*", "search_objects", "search_tasks"],
    voices: "chat",
    check: { tool: "get_me", arguments: {} },
    sources: [
      "https://developers.asana.com/docs/using-asanas-mcp-server",
      "https://developers.asana.com/docs/integrating-with-asanas-mcp-server",
      "https://developers.asana.com/docs/mcp-tools-reference",
    ],
  },
  {
    id: "supabase",
    name: "Supabase",
    summary: {
      en: "Inspect Supabase projects and databases, read logs and docs, and apply changes.",
      it: "Esamina i progetti e i database di Supabase, leggi log e documentazione, e applica modifiche.",
    },
    access: {
      en: "It can read your projects, tables, logs and settings, and run SQL, apply migrations and deploy functions.",
      it: "Può leggere i tuoi progetti, le tabelle, i log e le impostazioni, ed eseguire SQL, applicare migrazioni e pubblicare funzioni.",
    },
    url: "https://mcp.supabase.com/mcp",
    auth: { kind: "oauth" },
    readTools: ["list_*", "get_*", "search_docs", "query_logs", "generate_typescript_types"],
    voices: "chat",
    check: { tool: "list_projects", arguments: {}, noun: { en: "projects", it: "progetti" } },
    sources: ["https://supabase.com/docs/guides/getting-started/mcp"],
  },
  {
    id: "neon",
    name: "Neon",
    summary: {
      en: "Inspect Neon projects, branches and databases, and run queries.",
      it: "Esamina i progetti, i branch e i database di Neon, ed esegui query.",
    },
    access: {
      en: "It can read your projects, branches and database schemas, and create and change them, and run SQL.",
      it: "Può leggere i tuoi progetti, i branch e gli schemi dei database, e crearli e modificarli, ed eseguire SQL.",
    },
    url: "https://mcp.neon.tech/mcp",
    auth: { kind: "oauth" },
    readTools: [
      "list_projects",
      "describe_project",
      "list_organizations",
      "list_branches",
      "describe_branch",
      "get_database_tables",
      "describe_table_schema",
      "compare_database_schema",
      "list_slow_queries",
      "inspect_database",
      "list_log_fields",
      "list_log_field_values",
      "query_logs",
      "search",
      "fetch",
      "search_docs",
      "get_doc",
    ],
    voices: "chat",
    check: { tool: "list_projects", arguments: {}, noun: { en: "projects", it: "progetti" } },
    sources: ["https://neon.com/docs/ai/neon-mcp-server", "https://github.com/neondatabase/mcp-server-neon"],
  },
  {
    id: "clickup",
    name: "ClickUp",
    summary: {
      en: "Find, create and update ClickUp tasks, docs and time entries.",
      it: "Cerca, crea e aggiorna attività, documenti e registrazioni di tempo di ClickUp.",
    },
    access: {
      en: "It can read your tasks, lists, docs, comments and chats, and create and edit them.",
      it: "Può leggere le tue attività, le liste, i documenti, i commenti e le chat, e crearli e modificarli.",
    },
    url: "https://mcp.clickup.com/mcp",
    auth: { kind: "oauth" },
    readTools: [
      "clickup_get_*",
      "clickup_filter_tasks",
      "clickup_search",
      "clickup_search_reminders",
      "clickup_find_member_by_name",
      "clickup_resolve_assignees",
      "clickup_list_document_pages",
      "clickup_list_document_page_attachments",
      "clickup_download_task_attachment",
      "clickup_download_document_page_attachment",
    ],
    voices: "chat",
    check: { tool: "clickup_get_user", arguments: {} },
    sources: [
      "https://developer.clickup.com/docs/connect-an-ai-vera-to-clickups-mcp-server",
      "https://developer.clickup.com/docs/mcp-tools",
    ],
  },
  {
    id: "monday",
    name: "monday.com",
    summary: {
      en: "Find, create and update monday.com boards, items and docs.",
      it: "Cerca, crea e aggiorna board, elementi e documenti di monday.com.",
    },
    access: {
      en: "It can read your boards, items, docs and updates, and create and change them, with the permissions of your monday.com account.",
      it: "Può leggere le tue board, gli elementi, i documenti e gli aggiornamenti, e crearli e modificarli, con i permessi del tuo account monday.com.",
    },
    url: "https://mcp.monday.com/mcp",
    auth: {
      kind: "key",
      header: "Authorization",
      scheme: "Bearer",
      keyUrl: "https://developer.monday.com/api-reference/docs/mcp-api-token",
      keyName: { en: "Personal API token", it: "Token API personale" },
      keyHelp: {
        en: [
          "In monday.com, click your profile picture at the top right and choose Developers.",
          "Open My access tokens in the left menu.",
          "Copy your personal token and paste it below. It can reach everything your account can.",
        ],
        it: [
          "In monday.com clicca sulla tua immagine del profilo in alto a destra e scegli Developers.",
          "Apri My access tokens nel menu a sinistra.",
          "Copia il tuo token personale e incollalo qui sotto. Può raggiungere tutto ciò che il tuo account può.",
        ],
      },
    },
    readTools: [
      "get_board_info",
      "get_board_items_page",
      "get_board_activity",
      "board_insights",
      "get_column_type_info",
      "list_workspaces",
      "workspace_info",
      "read_docs",
      "all_widgets_schema",
      "get_form",
      "get_user_context",
      "list_users_and_teams",
      "get_updates",
      "search",
      "get_assets",
      "list_automations",
    ],
    voices: "chat",
    check: { tool: "get_user_context", arguments: {} },
    sources: [
      "https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp",
      "https://developer.monday.com/api-reference/docs/mcp-api-token",
      "https://developer.monday.com/api-reference/docs/platform-mcp-tools",
    ],
  },
  {
    id: "context7",
    publicService: true,
    name: "Context7",
    summary: {
      en: "Look up current documentation and code examples for libraries and frameworks.",
      it: "Consulta documentazione aggiornata ed esempi di codice per librerie e framework.",
    },
    access: {
      en: "It can look up library documentation and code examples. It cannot read or change anything of yours.",
      it: "Può consultare la documentazione delle librerie e gli esempi di codice. Non può leggere né modificare nulla di tuo.",
    },
    url: "https://mcp.context7.com/mcp/oauth",
    auth: { kind: "oauth" },
    readTools: ["resolve-library-id", "query-docs"],
    voices: "chat",
    check: { tool: "resolve-library-id", arguments: { libraryName: "React", query: "hooks" } },
    sources: ["https://context7.com/docs/resources/all-clients"],
  },
  {
    // The one entry that is not a vendor's server. It is a container of the installation itself (`hosted: { kind: google-workspace }`, docs/develop/servers/gws.md, "Several accounts"): the Google
    // Workspace MCP server pinned to one Google account, which signs in with a Google OAuth client the person makes (a Desktop app, whose redirect is a `localhost` address any port of which Google
    // accepts). Several accounts are several runs of the wizard, each its own server, port (`ports`) and client file. `readTools` are the tools of workspace-mcp 1.28.0 that only read, read from
    // its own `core/tool_tiers.yaml`; every other tool of the server (send, create, manage, share, import, update) asks first.
    id: "google-workspace",
    name: "Google Workspace",
    summary: {
      en: "Read your Gmail, Calendar, Drive, Docs, Sheets, Slides and Forms, and ask first before anything is sent or changed.",
      it: "Leggi Gmail, Calendar, Drive, Documenti, Fogli, Presentazioni e Moduli, e chiedi prima di inviare o cambiare qualcosa.",
    },
    access: {
      en: "It can read the mail, calendars, files, documents, spreadsheets, presentations and forms of one Google account, and send mail and create or change them. Anything that sends, creates, shares or changes asks first.",
      it: "Può leggere la posta, i calendari, i file, i documenti, i fogli di calcolo, le presentazioni e i moduli di un account Google, e inviare posta, crearli o modificarli. Tutto ciò che invia, crea, condivide o modifica chiede prima.",
    },
    auth: {
      kind: "hosted",
      hosted: "google-workspace",
      appUrl: "https://console.developers.google.com/auth/clients",
      appHelp: {
        en: [
          "Open the Google Cloud console (the link below) and sign in. Any Google account can own the project; it does not have to be the one you add here.",
          "Open the project picker at the top, choose New project, give it a name such as Vera, and choose Create. Make sure that project is the one selected.",
          "Turn on seven Google APIs for it: Gmail, Drive, Calendar, Docs, Sheets, Slides and Forms. The links under these steps open each one; choose Enable on each.",
          "Open Google Auth Platform and choose Get started. Give the app a name, choose your email as the support address, choose External as the audience, add your email as the contact, agree to the policy and choose Create.",
          "Open Audience and choose Publish app, then Confirm. Without this Google ends the sign-in after seven days. If the account belongs to a Google Workspace organisation, you can choose Internal as the audience instead and skip this step.",
          "Open Clients and choose Create client. For Application type choose Desktop app, give it a name and choose Create.",
          "In the box that appears choose Download JSON. That file is what you choose in the next field. Google shows an unverified app warning when you sign in; for your own app that is expected.",
        ],
        it: [
          "Apri la console di Google Cloud (il link qui sotto) e accedi. Qualsiasi account Google può essere il proprietario del progetto; non deve essere quello che aggiungi qui.",
          "Apri il selettore dei progetti in alto, scegli Nuovo progetto, dagli un nome come Vera e scegli Crea. Controlla che quel progetto sia quello selezionato.",
          "Attiva per quel progetto sette API di Google: Gmail, Drive, Calendar, Docs, Sheets, Slides e Forms. I link sotto questi passaggi aprono ciascuna; scegli Abilita su ognuna.",
          "Apri Google Auth Platform e scegli Inizia. Dai un nome all'app, scegli la tua email come indirizzo di assistenza, scegli Esterno come pubblico, aggiungi la tua email come contatto, accetta le norme e scegli Crea.",
          "Apri Pubblico e scegli Pubblica app, poi Conferma. Senza questo passaggio Google interrompe l'accesso dopo sette giorni. Se l'account appartiene a un'organizzazione Google Workspace, puoi scegliere Interno come pubblico e saltare questo passaggio.",
          "Apri Client e scegli Crea client. Come Tipo di applicazione scegli App desktop, dai un nome e scegli Crea.",
          "Nella finestra che compare scegli Scarica JSON. Quel file è quello che scegli nel campo successivo. Quando accedi Google mostra un avviso di app non verificata; per la tua app è normale.",
        ],
      },
      apis: [
        { id: "gmail.googleapis.com", name: "Gmail API" },
        { id: "drive.googleapis.com", name: "Google Drive API" },
        { id: "calendar-json.googleapis.com", name: "Google Calendar API" },
        { id: "docs.googleapis.com", name: "Google Docs API" },
        { id: "sheets.googleapis.com", name: "Google Sheets API" },
        { id: "slides.googleapis.com", name: "Google Slides API" },
        { id: "forms.googleapis.com", name: "Google Forms API" },
      ],
      ports: { from: GWS_ACCOUNT_PORTS.from, to: GWS_ACCOUNT_PORTS.to },
    },
    readTools: [
      "search_gmail_messages",
      "get_gmail_message_content",
      "get_gmail_messages_content_batch",
      "get_gmail_thread_content",
      "get_gmail_threads_content_batch",
      "get_gmail_attachment_content",
      "list_gmail_labels",
      "list_gmail_filters",
      "list_calendars",
      "get_events",
      "query_freebusy",
      "search_drive_files",
      "list_drive_items",
      "get_drive_file_content",
      "get_drive_file_download_url",
      "get_drive_file_permissions",
      "get_drive_shareable_link",
      "check_drive_file_public_access",
      "search_docs",
      "get_doc_content",
      "get_doc_as_markdown",
      "list_docs_in_folder",
      "inspect_doc_structure",
      "list_document_comments",
      "list_spreadsheets",
      "get_spreadsheet_info",
      "read_sheet_values",
      "list_sheet_tables",
      "list_spreadsheet_comments",
      "get_presentation",
      "get_page",
      "get_page_thumbnail",
      "list_presentation_comments",
      "get_form",
      "list_form_responses",
      "get_form_response",
    ],
    voices: "chat",
    check: { tool: "list_calendars", arguments: {}, noun: { en: "calendars", it: "calendari" } },
    sources: [
      "https://github.com/taylorwilsdon/google_workspace_mcp",
      "https://developers.google.com/identity/protocols/oauth2/native-app",
      "https://developers.google.com/workspace/guides/enable-apis",
      "https://support.google.com/cloud/answer/15549257",
    ],
  },
  {
    // WhatsApp is a person's own account, run by the installation's OpenWA container (`hosted: { kind: openwa }`, docs/develop/servers/openwa.md): one session of the one container for each person, reached with an
    // operator key limited to that session. The person links their own phone from the Connections page (a QR code, or a number and a code), so there is nothing to type here and nothing to make first.
    // `readTools` are the 12 tools of OpenWA's MCP endpoint that only read (the same set the owner's own voice kept before this was a catalog entry); every send, reply, forward and reaction, and every other tool, asks first.
    id: "whatsapp",
    name: "WhatsApp",
    summary: {
      en: "Read your WhatsApp chats and contacts, and ask first before anything is sent.",
      it: "Leggi le tue chat e i tuoi contatti WhatsApp, e chiedi prima di inviare qualcosa.",
    },
    access: {
      en: "It can read the chats, messages and contacts of the WhatsApp account you link, and send, reply to, forward and react to messages. Anything that sends or changes asks first.",
      it: "Può leggere le chat, i messaggi e i contatti dell'account WhatsApp che colleghi, e inviare messaggi, rispondere, inoltrare e reagire. Tutto ciò che invia o modifica chiede prima.",
    },
    auth: {
      kind: "messaging",
      hosted: "openwa",
      help: {
        en: [
          "You link your own phone: WhatsApp shows a QR code to scan with the phone, or an eight-character code to type under Linked devices. WhatsApp allows four linked devices on an account.",
          "This is an unofficial client of WhatsApp. WhatsApp can restrict an account that automation uses, so link a number you can afford to lose, and keep Vera from opening conversations with people you have never written to.",
          "Nothing you link is visible to anyone else on this installation: your account has a session and a key of its own.",
        ],
        it: [
          "Colleghi il tuo telefono: WhatsApp mostra un codice QR da inquadrare con il telefono, oppure un codice di otto caratteri da digitare in Dispositivi collegati. WhatsApp permette quattro dispositivi collegati per account.",
          "Questo è un client non ufficiale di WhatsApp. WhatsApp può limitare un account usato da un'automazione: collega un numero che puoi permetterti di perdere e non lasciare che l'assistente avvii conversazioni con persone a cui non hai mai scritto.",
          "Quello che colleghi non è visibile a nessun altro di questa installazione: il tuo account ha una sessione e una chiave proprie.",
        ],
      },
    },
    readTools: ["SessionFindAll", "SessionFindOne", "SessionGetChats", "MessageList", "MessageHistory", "MessageGetReactions", "ContactFindAll", "ContactFindOne", "ContactCheckNumber", "ContactResolvePhone", "GroupFindAll", "GroupFindOne"],
    voices: "chat",
    check: { tool: "SessionFindAll", arguments: {}, noun: { en: "sessions", it: "sessioni" } },
    sources: ["https://github.com/rmyndharis/OpenWA", "https://github.com/rmyndharis/OpenWA/blob/main/docs/24-mcp-integration.md"],
  },
  {
    // Telegram is a person's own account too (`hosted: { kind: telegram }`, docs/develop/servers/telegram.md): a user session of their own in the one telegram-mcp container, signed in from the Connections page with
    // their phone number, the code Telegram sends and, where they have one, the two-step password. The Telegram application it signs in through (an API id and hash from my.telegram.org/apps) is the
    // installation's, entered once by an administrator. The server registers upstream's read-only tools and four sends only (`TELEGRAM_EXPOSED_TOOLS`); `readTools` are the 14 that only read, and the sends ask first.
    id: "telegram",
    name: "Telegram",
    summary: {
      en: "Read your Telegram chats and contacts, and ask first before anything is sent.",
      it: "Leggi le tue chat e i tuoi contatti Telegram, e chiedi prima di inviare qualcosa.",
    },
    access: {
      en: "It can read the chats, messages and contacts of the Telegram account you sign in, and send, reply to, forward and react to messages. Anything that sends asks first. It cannot delete, ban or change a group or your profile.",
      it: "Può leggere le chat, i messaggi e i contatti dell'account Telegram con cui accedi, e inviare messaggi, rispondere, inoltrare e reagire. Tutto ciò che invia chiede prima. Non può cancellare, bannare o modificare un gruppo o il tuo profilo.",
    },
    auth: {
      kind: "messaging",
      hosted: "telegram",
      help: {
        en: [
          "You sign in with your own phone number: Telegram sends a code to its app on your phone, and asks for your two-step password if you set one. The code and the password are not kept anywhere.",
          "The installation needs one Telegram application (an API id and hash from my.telegram.org/apps) before the first person signs in. An administrator enters it once; it is the same for everyone.",
          "The device shows up in Telegram under Settings, Devices. Ending it there signs Vera out of your account.",
        ],
        it: [
          "Accedi con il tuo numero di telefono: Telegram invia un codice alla sua app sul telefono e chiede la password a due passaggi se ne hai impostata una. Il codice e la password non vengono conservati.",
          "L'installazione ha bisogno di un'applicazione Telegram (un API id e un hash da my.telegram.org/apps) prima che la prima persona acceda. Un amministratore la inserisce una volta sola; è la stessa per tutti.",
          "Il dispositivo compare in Telegram, in Impostazioni, Dispositivi. Terminarlo da lì disconnette l'assistente dal tuo account.",
        ],
      },
    },
    readTools: ["get_me", "list_chats", "get_chat", "get_history", "list_messages", "get_message_context", "search_messages", "search_global", "get_pinned_messages", "get_message_reactions", "search_contacts", "get_direct_chat_by_contact", "resolve_username", "get_participants"],
    voices: "chat",
    check: { tool: "get_me", arguments: {}, noun: { en: "account", it: "account" } },
    sources: ["https://github.com/chigwell/telegram-mcp", "https://my.telegram.org/apps"],
  },
  {
    // The one entry that is a database. The head's image carries the database server (`@bytebase/dbhub` 2.3.0, pinned in `deploy/overlay/mcp`) and a launcher that writes its configuration at the start from the connection a
    // person typed; the connection (host, port, database, user, password, SSL mode and, optionally, an SSH tunnel with its private key) is one credential of the person's connector, never an argument or a line of the tenant file.
    // `search_objects` (the list of schemas, tables, columns and indexes) only reads. `execute_sql` runs whatever SQL it is given, so it asks first, unless the connector is made read-only: dbhub then refuses anything
    // but select, with, explain and show, and runs the statement in a read-only transaction.
    id: "postgres",
    name: "PostgreSQL",
    summary: {
      en: "Look up the tables of a PostgreSQL database and run queries on it. Read only unless you choose otherwise.",
      it: "Consulta le tabelle di un database PostgreSQL ed esegui interrogazioni. Solo lettura, salvo diversa scelta.",
    },
    access: {
      en: "It can list the schemas, tables and columns of one database and run SQL on it with the user you give. Read only, it can only look; otherwise any statement that user is allowed runs, and each one asks first.",
      it: "Può elencare schemi, tabelle e colonne di un database ed eseguire SQL con l'utente che indichi. In sola lettura può solo guardare; altrimenti ogni istruzione che quell'utente può eseguire parte, e ognuna chiede prima.",
    },
    auth: {
      kind: "database",
      engine: "postgres",
      launch: POSTGRES_LAUNCH,
      defaults: { port: DEFAULTS.port, sslmode: DEFAULTS.sslmode, sshPort: DEFAULTS.sshPort, readOnly: true },
      sslModes: [...SSL_MODES],
      readOnlyTools: ["execute_sql"],
      help: {
        en: [
          "Use a user made for this: one that can read only the tables you want Vera to see. A database user that can also change or drop data is the one thing read only cannot make safe.",
          "The database has to be reachable from the machine Vera runs on. If it is only reachable through a jump host, fill in the SSH tunnel as well.",
          "The details are kept sealed with the installation's other keys and are never shown again; to change them, remove the connector and add it again.",
        ],
        it: [
          "Usa un utente creato apposta: uno che legge solo le tabelle che vuoi far vedere all'assistente. Un utente del database che può anche modificare o cancellare i dati è l'unica cosa che la sola lettura non può rendere sicura.",
          "Il database deve essere raggiungibile dalla macchina su cui gira l'assistente. Se si raggiunge solo da un host intermedio, compila anche il tunnel SSH.",
          "I dettagli sono custoditi insieme alle altre chiavi dell'installazione e non vengono più mostrati; per cambiarli, rimuovi il connettore e aggiungilo di nuovo.",
        ],
      },
    },
    readTools: ["search_objects"],
    voices: "chat",
    check: { tool: "search_objects", arguments: { object_type: "schema" }, noun: { en: "schemas", it: "schemi" } },
    sources: ["https://github.com/bytebase/dbhub", "https://www.npmjs.com/package/@bytebase/dbhub/v/2.3.0"],
  },
];

/** The catalog's entries, deeply frozen. */
export const ENTRIES = /** @type {ReadonlyArray<Readonly<Record<string, any>>>} */ (deepFreeze(entries));
