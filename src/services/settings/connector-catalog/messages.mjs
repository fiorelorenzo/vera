// Which tools of a catalog connector send a message to a person, and which argument is what. The one description of a channel:
// the renderer writes it on the server (`messageTools`) and on the approval policy's ask list, and the head orders the sends of a
// step, draws their card and edits their text from it (docs/develop/head/approvals.md, "Messages leave first"). A new channel is
// one entry here. A connector with no entry is judged by its tools' schemas, strictly.
//
//   channel, label   what the channel is, and what to call it
//   fields           names of arguments: `to` (the recipients, primary first), `cc`, `bcc`, `subject`, `text`, `attachments`,
//                    `from` (the account), `reply` (the message answered or forwarded), `format` (the argument naming the text's format)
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

const channel = (id, label, tools) => Object.fromEntries(Object.entries(tools).map(([tool, fields]) => [tool, { channel: id, label, fields }]));

/** A WhatsApp send of `args` text or files to a chat. */
const whatsappSend = (extra) => ({ to: ["chatId"], from: "sessionId", ...extra });
const media = whatsappSend({ text: "caption", attachments: ["url", "base64"] });

export const CATALOG_MESSAGES = {
  whatsapp: channel("whatsapp", "WhatsApp", {
    MessageSendText: whatsappSend({ text: "text" }),
    MessageReply: whatsappSend({ text: "text", reply: "quotedMessageId" }),
    MessageForward: { to: ["toChatId", "chatId"], from: "sessionId", reply: "messageId" },
    MessageSendImage: media,
    MessageSendDocument: media,
    MessageSendVideo: media,
    MessageSendAudio: media,
    MessageSendAlbum: whatsappSend({ text: "caption", attachments: ["images"] }),
    MessageSendSticker: whatsappSend({ attachments: ["url", "base64"] }),
    MessageSendLocation: whatsappSend({ text: "description" }),
    MessageSendContact: whatsappSend({ text: "contactName" }),
    MessageSendTemplate: whatsappSend({}),
  }),
  telegram: channel("telegram", "Telegram", {
    send_message: { to: ["chat_id"], text: "message", reply: "reply_to", format: "parse_mode", from: "account" },
    schedule_message: { to: ["chat_id"], text: "message", from: "account" },
    reply_to_message: { to: ["chat_id"], text: "text", reply: "message_id", format: "parse_mode", from: "account" },
    forward_message: { to: ["to_chat_id"], reply: "message_id", from: "account" },
  }),
  slack: channel("slack", "Slack", {
    slack_send_message: { to: ["channel_id"], text: "message", reply: "thread_ts" },
    slack_schedule_message: { to: ["channel_id"], text: "message", reply: "thread_ts" },
  }),
  "google-workspace": channel("gmail", "Gmail", {
    send_gmail_message: { to: ["to"], cc: "cc", bcc: "bcc", subject: "subject", text: "body", attachments: ["attachments"], from: "user_google_email", reply: "thread_id", format: "body_format" },
  }),
};
