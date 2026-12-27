// Which tools of a catalog connector send a message to a person, and which argument is what. The one description of a channel:
// the renderer writes it on the server (`messageTools`) and on the approval policy's ask list, and the head orders the sends of a
// step, draws their card and edits their text from it (docs/develop/head/approvals.md, "Messages leave first"). A new channel is
// one entry here. A connector with no entry is judged by its tools' schemas, strictly.
//
//   channel, label   what the channel is, and what to call it
//   labels           what the card calls each of the `details`, in en and it; added here from one table
//   fields           names of arguments: `to` (the recipients, primary first), `cc`, `bcc`, `subject`, `text`, `attachments`,
//                    `from` (the account), `reply` (the message answered or forwarded), `format` (the argument naming the text's
//                    format), `at` (when a scheduled one leaves), `details` (anything else that leaves or changes who gets it, shown
//                    read only) and `hidden` (what reaches nobody: a retry key, a draft's id)
//
// Every argument of a described tool is named by one of these, held by the tests against the recorded schemas
// (the fixture of `messages.test.mjs`): the card shows everything that leaves.
//
// Every tool `levels.mjs` puts at `send` is either described here or named below as no message, which the tests hold: a new one
// is classified before it can reach a person with a card that does not know what it sends.
//
// Pure: no I/O.

const names = (text) => text.trim().split(/\s+/);

/** The tools at `send` that are no message to a person: each asks as an ordinary question. */
export const SENDS_WITHOUT_MESSAGE = {
  "google-workspace": names("set_publish_settings"),
  linear: names(`
    CreateInitiativeUpdate CreateProject CreateProjectSlackChannel CreateProjectUpdate EditComment EditPullRequestComment PostComment ResolveComment ShareDocument
    SubmitPullRequestReview SubmitToolFeedback UpdateInitiativeUpdate UpdateProjectUpdate UpdatePullRequest`),
  atlassian: names("addOrEditJiraIssueComment"),
  slack: names("slack_add_list_comment slack_add_list_record slack_add_reaction slack_complete_file_upload slack_create_canvas slack_create_conversation slack_update_canvas slack_update_list slack_update_list_comment slack_update_list_record"),
  stripe: names("send_stripe_feedback"),
  supabase: names("submit_feedback"),
  whatsapp: names("GroupSetDescription GroupSetSubject MessageReact SessionMarkChatRead SessionSendChatState"),
  telegram: names("send_reaction"),
};

/** What the card calls each of the `details`, in the product's languages. */
const DETAIL_WORDS = Object.fromEntries(
  Object.entries({
    linkPreview: ["Link preview", "Anteprima del link"],
    customLinkPreview: ["Link preview", "Anteprima del link"],
    mentions: ["Mentions", "Menzioni"],
    fromChatId: ["Forwarded from", "Inoltrato da"],
    from_chat_id: ["Forwarded from", "Inoltrato da"],
    mimetype: ["File type", "Tipo di file"],
    filename: ["File name", "Nome del file"],
    ptt: ["Voice note", "Messaggio vocale"],
    latitude: ["Latitude", "Latitudine"],
    longitude: ["Longitude", "Longitudine"],
    address: ["Address", "Indirizzo"],
    contactName: ["Contact name", "Nome del contatto"],
    contactNumber: ["Contact number", "Numero del contatto"],
    templateName: ["Template", "Modello"],
    templateId: ["Template ID", "ID del modello"],
    vars: ["Template values", "Valori del modello"],
    format_date: ["Date to add to calendar", "Data da mettere in calendario"],
    custom_emojis: ["Custom emoji", "Emoji personalizzate"],
    expand_album: ["Whole album", "Album intero"],
    topic_id: ["Topic", "Argomento"],
    send_as: ["Send as", "Invia come"],
    drop_author: ["Hide original author", "Nascondi l'autore originale"],
    silent: ["Without notification", "Senza notifica"],
    reply_broadcast: ["Also post to the channel", "Pubblica anche nel canale"],
    from_email: ["Send from address", "Indirizzo del mittente"],
    from_name: ["Sender name", "Nome del mittente"],
    reply_all: ["Reply to all", "Rispondi a tutti"],
    forward_message_id: ["Forwarded email", "Email inoltrata"],
    include_forwarded_attachments: ["Forward its attachments", "Inoltra i suoi allegati"],
    in_reply_to: ["In reply to", "In risposta a"],
    references: ["Earlier messages in the thread", "Messaggi precedenti della conversazione"],
    quote_original: ["Quote the original", "Cita l'originale"],
    include_signature: ["Add signature", "Aggiungi la firma"],
  }).map(([argument, [en, it]]) => [argument, { en, it }]),
);

const channel = (id, label, tools) =>
  Object.fromEntries(
    Object.entries(tools).map(([tool, fields]) => {
      const labels = Object.fromEntries((fields.details ?? []).map((argument) => [argument, DETAIL_WORDS[argument]]));
      return [tool, { channel: id, label, fields, ...(fields.details ? { labels } : {}) }];
    }),
  );

/** A WhatsApp send to a chat: the account and the retry key are the same on all of them. */
const whatsappSend = (fields, ...details) => ({ to: ["chatId"], from: "sessionId", hidden: ["idempotencyKey"], ...fields, ...(details.length > 0 ? { details } : {}) });
const media = (...details) => whatsappSend({ text: "caption", attachments: ["url", "base64"], reply: "quotedMessageId" }, "mimetype", "filename", "mentions", ...details);

export const CATALOG_MESSAGES = {
  whatsapp: channel("whatsapp", "WhatsApp", {
    MessageSendText: whatsappSend({ text: "text", reply: "quotedMessageId" }, "linkPreview", "mentions", "customLinkPreview"),
    MessageReply: whatsappSend({ text: "text", reply: "quotedMessageId" }, "mentions"),
    MessageForward: { to: ["toChatId"], from: "sessionId", reply: "messageId", details: ["fromChatId"], hidden: ["idempotencyKey"] },
    MessageSendImage: media(),
    MessageSendDocument: media(),
    MessageSendVideo: media(),
    MessageSendAudio: media("ptt"),
    MessageSendSticker: media(),
    MessageSendAlbum: whatsappSend({ attachments: ["items"] }),
    MessageSendLocation: whatsappSend({ text: "description", reply: "quotedMessageId" }, "latitude", "longitude", "address"),
    MessageSendContact: whatsappSend({ reply: "quotedMessageId" }, "contactName", "contactNumber"),
    MessageSendTemplate: whatsappSend({}, "templateName", "templateId", "vars", "mentions", "linkPreview"),
  }),
  telegram: channel("telegram", "Telegram", {
    send_message: { to: ["chat_id"], text: "message", reply: "reply_to", format: "parse_mode", from: "account", details: ["format_date", "custom_emojis"] },
    send_scheduled_message: { to: ["chat_id"], text: "message", at: "schedule_date", format: "parse_mode", from: "account" },
    reply_to_message: { to: ["chat_id"], text: "text", reply: "message_id", format: "parse_mode", from: "account", details: ["format_date", "custom_emojis"] },
    forward_message: { to: ["to_chat_id"], reply: "message_id", from: "account", details: ["from_chat_id", "expand_album", "topic_id", "send_as", "drop_author", "silent"] },
  }),
  slack: channel("slack", "Slack", {
    slack_send_message: { to: ["channel_id"], text: "message", reply: "thread_ts", details: ["reply_broadcast"], hidden: ["draft_id"] },
    slack_schedule_message: { to: ["channel_id"], text: "message", at: "post_at", reply: "thread_ts", details: ["reply_broadcast"] },
  }),
  "google-workspace": channel("gmail", "Gmail", {
    send_gmail_message: {
      to: ["to"],
      cc: "cc",
      bcc: "bcc",
      subject: "subject",
      text: "body",
      attachments: ["attachments"],
      from: "user_google_email",
      reply: "thread_id",
      format: "body_format",
      details: ["from_email", "from_name", "reply_all", "forward_message_id", "include_forwarded_attachments", "in_reply_to", "references", "quote_original", "include_signature"],
    },
  }),
};

/**
 * Where a channel says who an address is, for the card (`messageDirectory`): reads of the connector's own, as the person. `$to`
 * is the recipient and `$from` the account of the call. Slack's and mail's reads answer in prose or addresses that already say
 * the name, so they have none; a name a read of the answer's own gave still shows.
 */
export const CATALOG_DIRECTORIES = {
  whatsapp: {
    // `name` is what the person saved, `pushName` what the other side calls themselves.
    people: [
      { tool: "GroupFindOne", arguments: { sessionId: "$from", groupId: "$to" }, name: ["name"], members: ["participants"], ending: "@g.us" },
      { tool: "ContactFindOne", arguments: { sessionId: "$from", contactId: "$to" }, name: ["name"], alias: ["pushName"] },
    ],
    // A session's `name` is its slug, never a person's: the profile's name is `pushName`.
    accounts: { tool: "SessionFindAll", arguments: {}, name: ["pushName"] },
    // `@lid` is WhatsApp's own id for someone whose number it hides.
    numbers: { tool: "ContactResolvePhone", arguments: { sessionId: "$from", contactId: "$to" }, name: [], number: ["phone"], ending: "@lid" },
    ids: [
      { pattern: "@g\\.us$", kind: "group" },
      { pattern: "@lid$", kind: "hidden" },
      { pattern: "@newsletter$", kind: "group" },
    ],
  },
  telegram: {
    people: [{ tool: "get_chat", arguments: { chat_id: "$to", account: "$from" }, name: ["name", "title"], number: ["phone"], handle: ["username"], members: ["participants"] }],
    accounts: { tool: "get_me", arguments: { account: "$from" }, name: ["name"] },
    ids: [
      { pattern: "^-\\d+$", kind: "group" },
      { pattern: "^\\d+$", kind: "person" },
    ],
  },
  slack: {
    // Slack's reads answer in prose. Each line is anchored at its start, since a quoted message opens with `> `.
    lines: [
      { tools: ["search_public", "search_public_and_private", "read_channel", "read_thread"], pattern: "^Channel: (?<name>#[^\\n()]+?) \\((?:ID: )?(?<id>[CG][A-Z0-9]{7,})\\)" },
      { tools: ["search_public", "search_public_and_private", "read_channel", "read_thread"], pattern: "^(?:From: |=== Message from )(?<name>[^<>()\\n]+?) (?:<[^<>\\n]*> )?\\((?:ID: )?(?<id>[UW][A-Z0-9]{7,})\\)" },
      { tools: ["search_users"], pattern: "^\\d+\\. (?<name>[^\\n]+?) - (?<id>[UW][A-Z0-9]{7,}) - " },
      { tools: ["search_channels"], pattern: "^Name: (?<name>#[^\\n]+)\\n(?:(?!Name:|###|---)[^\\n]*\\n)*?Permalink: \\[link\\]\\(https://[^/\\s)]+/archives/(?<id>[CG][A-Z0-9]{7,})\\)" },
    ],
    ids: [
      { pattern: "^[CG][A-Z0-9]{7,}$", kind: "group" },
      { pattern: "^[UWDB][A-Z0-9]{7,}$", kind: "person" },
    ],
  },
};
