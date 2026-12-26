// What each tool of a catalog connector does beyond reading, for the levels of access from outside (`../tool-levels.mjs`). The tools that only
// read are the entry's `readTools` (`entries.mjs`); here are the others, by the vendor's own names:
//
//   write   creates or changes what is the person's: drafts, notes, files, calendar entries with no guests, issues, restoring, a deletion that can be undone
//   send    reaches another person and cannot be taken back: a mail, a message, an invitation or an event with guests, sharing, publishing, a comment or a reaction somebody is told of
//   never   offered to no outside tool: payments, deletions that cannot be undone, access and members, arbitrary SQL or code on somebody's system
//   read    tools that only read and are not in `readTools`, which also decides what asks in the chat and is left alone here
//   files   a call that names a file of the server's own machine (`file_path`, `file:`, an attachment by path) is `never`, whatever the tool
//   calls   a tool whose arguments decide: `from` is the lowest level any call of it can have (what lists it), `to` the highest, `of(args)` the level of one call, the strict one when the arguments do not say
//
// A tool in none of these is unknown and offered to nobody. A connector added here or a tool its vendor adds stays so until somebody classifies it.
//
// Pure: no I/O.

const names = (text) => text.trim().split(/\s+/);

const text = (value) => (typeof value === "string" ? value : "");
const given = (value) => value !== undefined && value !== null && value !== "" && value !== false && !(Array.isArray(value) && value.length === 0);
const absentOr = (value, allowed) => value === undefined || value === null || allowed.includes(value);

/** Whether any key or string anywhere in `value` passes `test`. */
const holds = (value, test) =>
  typeof value === "string" ? test(value) : value !== null && typeof value === "object" && Object.entries(value).some(([key, inner]) => (!Array.isArray(value) && test(key)) || holds(inner, test));

/** A tool whose arguments decide: `from` and `to` are the lowest and highest level a call can reach, `of` judges one; no arguments, or nothing like them, gets `to`. */
const call = (from, to, of) => ({ from, to, of: (args) => (args !== null && typeof args === "object" ? of(args) : to) });

/** A tool with an `action` argument: the level of each, and `otherwise` for one that is missing or not listed. */
const byAction = (from, to, levels, otherwise) =>
  call(from, to, (args) => {
    const action = text(args.action).toLowerCase();
    return Object.hasOwn(levels, action) ? levels[action] : otherwise;
  });

/** A new or copied file in a folder gets that folder's people; a file fetched from an address tells the address what is in it. */
const newFile = (folder, ...addresses) => call("write", "send", (args) => (absentOr(args[folder], ["", "root"]) && !addresses.some((key) => given(args[key])) ? "write" : "send"));

/** Whether a cell's text would be read as a formula: it opens with `=`, or with a sign and is no plain number. */
const formula = (cell) => /^\s*=/.test(cell) || (/^\s*[+-]/.test(cell) && !/^\s*[+-]?[\d.,\s]+%?\s*$/.test(cell));

/** Whether any cell of a table written as text (CSV, TSV, HTML) would be read as a formula. */
const formulaIn = (table) => table.split(/[\n\r,;\t|<>]/).some((cell) => formula(cell.replace(/^[\s"']+/, "")));

/** The rows a tool was given, which it also takes written as a JSON text; undefined for one that cannot be read. */
const rows = (values) => {
  if (typeof values !== "string") return values;
  try {
    return JSON.parse(values);
  } catch {
    return undefined;
  }
};

/** A formula can send what a sheet holds to an address of its writer's choosing. */
const cells = call("write", "send", (args) => {
  if (args.value_input_option === "RAW") return "write";
  const values = rows(args.values);
  return (given(args.values) && values === undefined) || holds(values, formula) ? "send" : "write";
});

/** An address an operation of a document, a slide or a form would fetch from: what is in it is told to whoever answers there. */
const linksOut = (value) =>
  value !== null && typeof value === "object" && Object.entries(value).some(([key, inner]) => (/(ur[il]s?|source|image)$/i.test(key) && typeof inner === "string" && /^\s*(https?:)?\/\//i.test(inner)) || linksOut(inner));

/**
 * New or changed content that a sheet could take in: sent unless it is text that holds no formula. Bytes and addresses cannot be
 * looked into. Markdown is a document's.
 */
const unreadCells = (args) =>
  given(args.base64_content) || given(args.file_url) || given(args.fileUrl) || (typeof args.content === "string" && !["md", "markdown"].includes(text(args.source_format).toLowerCase()) && formulaIn(args.content));

/** Whether an argument names a file of the server's own machine: offered to nobody. */
const readsFile = (value, inAttachment = false) => {
  if (typeof value === "string") return /^\s*file:/i.test(value);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, inner]) => {
    if (given(inner) && (/^(file_?path|local_?path|file_?paths)$/i.test(key) || (inAttachment && key === "path"))) return true;
    return readsFile(inner, inAttachment || /^attachments?$/i.test(key));
  });
};

/** Whom a tracker tells about a change: somebody named as assignee, subscriber or member, or mentioned in a text. */
const PEOPLE_KEY = /assignee|subscriber|watcher|reviewer|mention|member|^lead(_?id)?$|^owner(_?id)?$/i;
const MENTION = /(^|[\s([>{*_])@[\p{L}\p{N}_]|\[~|\/profiles\/|"mention"|^mention$/iu;
const namesSomebody = (value) => {
  if (typeof value === "string") return MENTION.test(value);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, inner]) => (!Array.isArray(value) && PEOPLE_KEY.test(key) && given(inner)) || namesSomebody(inner));
};

/** A change a tracker tells nobody of is written; one that names somebody is sent. */
const tracked = call("write", "send", (args) => (namesSomebody(args) ? "send" : "write"));

const ownCalendar = (args) => absentOr(args.calendar_id, ["", "primary"]);

/** An event of one's own with no guests is written; anything that reaches somebody is sent. A change of an existing one is, since the guests it already has are not in the arguments. */
const calendarEvent = call("write", "send", (args) => (args.action === "create" && ownCalendar(args) && !given(args.attendees) && absentOr(args.send_updates, ["", "none"]) ? "write" : "send"));

/** A block that declines invitations answers other people, unless a new one says it declines none; the id of an existing one may be a meeting's. */
const timeBlock = call("read", "send", (args) => {
  if (args.action === "list") return "read";
  return args.action === "create" && ownCalendar(args) && args.auto_decline_mode === "declineNone" ? "write" : "send";
});

const SHARE_ROLES = ["reader", "commenter", "writer"];
/** Giving somebody access shares the file; taking it away, changing it and handing over ownership change who has access. */
const driveAccess = call("send", "never", (args) => {
  if (!["grant", "grant_batch"].includes(args.action) || given(args.new_owner_email) || !absentOr(args.role, SHARE_ROLES)) return "never";
  if (args.recipients !== undefined && !(Array.isArray(args.recipients) && args.recipients.every((each) => absentOr(each?.role, SHARE_ROLES)))) return "never";
  return "send";
});

/** Edits of many parts at once: one that takes a part away (a tab, a slide, a question) is not offered. */
const batch = (key) =>
  call("write", "never", (args) => {
    if (!Array.isArray(args[key]) || holds(args[key], (value) => /^delete/i.test(value))) return "never";
    return linksOut(args[key]) ? "send" : "write";
  });

/** Editing a part of a document: taking a part away is not undone by a call. */
const editOrDelete = byAction("write", "never", { create: "write", update: "write", rename: "write", move: "write", add: "write", populate: "write" }, "never");

/** A comment is told to the people of the file; deleting one is not undone. */
const comment = byAction("send", "never", { create: "send", reply: "send", resolve: "send", edit: "send" }, "never");

/** A Jira edit or a move of a ticket can carry a comment. */
const ticketChange = call("write", "send", (args) => (holds(args, (value) => value === "comment" || value === "update") || namesSomebody(args) ? "send" : "write"));

/** A Linear issue: handing it to an agent starts code, sharing it or tying it to a Slack thread reaches others. */
const issue = call("write", "never", (args) => {
  if (given(args.delegate)) return "never";
  return given(args.sharedWith) || given(args.shouldSyncSlackThread) || given(args.synced) || namesSomebody(args) ? "send" : "write";
});

const google = {
  read: names("debug_docs_runtime_info debug_table_structure"),
  write: names(`
    batch_modify_gmail_message_labels create_calendar create_doc create_form create_presentation create_sheet create_spreadsheet create_table_with_data find_and_replace_doc
    format_sheet_range insert_doc_elements modify_doc_text modify_gmail_message_labels move_sheet_rows resize_sheet_dimensions update_doc_headers_footers update_paragraph_style`),
  send: names("send_gmail_message set_publish_settings"),
  // The last two answer a link to the file on the installation, which its proxy serves to whoever holds it, no sign-in asked.
  never: names("manage_gmail_filter start_google_auth get_gmail_attachment_content get_drive_file_download_url"),
  calls: {
    // With `full` the message is written to such a file; a client's "true" or 1 is taken as true.
    get_gmail_message_content: call("read", "never", (args) => (args.full === undefined || args.full === null || args.full === false ? "read" : "never")),
    manage_event: calendarEvent,
    manage_focus_time: timeBlock,
    manage_out_of_office: timeBlock,
    manage_drive_access: driveAccess,
    set_drive_file_permissions: call("send", "never", (args) => (SHARE_ROLES.includes(args.link_sharing) && !("writers_can_share" in args) && !("copy_requires_writer_permission" in args) ? "send" : "never")),
    // Moving a file into a folder gives it that folder's people and moving it out takes theirs away; the trash gives a file back.
    update_drive_file: call("write", "never", (args) => {
      if ("writers_can_share" in args || "copy_requires_writer_permission" in args) return "never";
      if (given(args.add_parents)) return "send";
      if (given(args.remove_parents)) return "never";
      /* The file may be a sheet, which takes a formula from what replaces it. */
      return unreadCells(args) ? "send" : "write";
    }),
    copy_drive_file: newFile("parent_folder_id"),
    create_drive_folder: newFile("parent_folder_id"),
    create_drive_file: call("write", "send", (args) => {
      const sheet = /sheet|csv|excel|tab-separated/i.test(`${text(args.mime_type)} ${text(args.content_mime_type)}`);
      return (sheet && unreadCells(args)) || given(args.fileUrl) || !absentOr(args.folder_id, ["", "root"]) ? "send" : "write";
    }),
    export_doc_to_pdf: newFile("folder_id"),
    import_to_google_doc: newFile("folder_id", "file_url"),
    import_to_google_sheets: call("write", "send", (args) =>
      typeof args.content === "string" && !unreadCells({ ...args, source_format: undefined }) && absentOr(args.folder_id, ["", "root"]) && ["", "csv", "tsv"].includes(text(args.source_format).toLowerCase())
        ? "write"
        : "send",
    ),
    import_to_google_slides: newFile("folder_id", "file_url"),
    insert_doc_image: call("write", "send", (args) => (/^https?:/i.test(text(args.image_source)) ? "send" : "write")),
    draft_gmail_message: call("write", "send", (args) => (holds(args.attachments ?? null, (value) => /^https?:/i.test(value)) ? "send" : "write")),
    modify_sheet_values: cells,
    append_table_rows: cells,
    batch_update_doc: batch("operations"),
    batch_update_presentation: batch("requests"),
    batch_update_form: batch("requests"),
    manage_gmail_label: byAction("write", "never", { create: "write", update: "write" }, "never"),
    manage_doc_tab: editOrDelete,
    manage_sheet_tab: editOrDelete,
    manage_named_range: editOrDelete,
    manage_conditional_formatting: editOrDelete,
    manage_document_comment: comment,
    manage_presentation_comment: comment,
    manage_spreadsheet_comment: comment,
  },
};

const linear = {
  read: names("ReadCodingSessionTrace ViewImage SuggestCustomerProperties SuggestCustomerRequestProperties SuggestDocumentProperties SuggestIconProperties SuggestInitiativeProperties SuggestIssueProperties SuggestProjectProperties"),
  write: names(`
    CreateAttachmentFromUpload CreateCustomer CreateCustomerRequest CreateDocument CreateDocumentTemplate CreateFile CreateInitiative CreateInitiativeLabel
    CreateInitiativeView CreateIssueLabel CreateIssueTemplate CreateIssueView CreateProject CreateProjectLabel CreateProjectMilestone CreateProjectTemplate CreateProjectView
    CreateTeamResource CreateUserSkill CreateWorkspaceResource DeleteDocument DeleteInitiative DeleteIssue DeleteProject 
    PinDocument PrepareFileUpload RestoreDocument RestoreInitiative RestoreInitiativeLabel RestoreIssue RestoreIssueLabel RestoreProject RestoreProjectLabel RetireInitiativeLabel
    RetireIssueLabel RetireProjectLabel SaveReviewCriterion SetReminder UpdateAttachment UpdateCustomer UpdateCustomerRequest UpdateCycle UpdateDocument UpdateDocumentTemplate
    UpdateInboxNotification UpdateInitiative UpdateInitiativeLabel UpdateInitiativeView UpdateIssueLabel UpdateIssueTemplate UpdateIssueView UpdateProject
    UpdateProjectLabel UpdateProjectMilestone UpdateProjectTemplate UpdateProjectView UpdatePullRequestReviewFinding UpdateRiskAssessment UpdateTeamResource UpdateUserSkill
    UpdateWorkspaceResource UpsertInitiativeUpdateDraft UpsertProjectUpdateDraft`),
  send: names(`
    CreateInitiativeUpdate CreateProjectSlackChannel CreateProjectUpdate EditComment EditPullRequestComment PostComment ResolveComment ShareDocument SubmitPullRequestReview
    SubmitToolFeedback UpdateInitiativeUpdate UpdateProjectUpdate UpdatePullRequest`),
  never: names(`
    AddTeamMember BulkAddTeamMember CreateAutomation CreateTeam DeleteAttachment DeleteAutomation DeleteComment DeleteCustomer DeleteCustomerRequest DeleteDocumentTemplate DeleteInitiativeLabel DeleteIssueLabel DeleteProjectLabel
    DeleteInitiativeUpdate DeleteInitiativeUpdateDraft DeleteInitiativeView DeleteIssueView DeleteProjectMilestone DeleteProjectUpdate DeleteProjectUpdateDraft DeleteProjectView
    DeletePullRequestComment DeleteReviewCriterion DeleteTeamResource DeleteUserSkill DeleteWorkspaceResource EditAutomation EnablePullRequestAutoMerge MergeInitiativeLabels
    MergeIssueLabels MergeProjectLabels MergePullRequest PromptCodingSession RemoveTeamMember RerunPullRequestReview RetryPullRequestCheck RunAutomation StopCodingSession
    UpdateAutomation UpdateTeam UpdateTeamMemberRole`),
  calls: {},
};
for (const tool of linear.write) if (/^(Create|Update|Upsert)/.test(tool)) linear.calls[tool] = tracked;
Object.assign(linear.calls, { CreateIssue: issue, UpdateIssue: issue, BulkUpdateIssue: issue });

const slack = {
  read: names("slack_list_user_channels"),
  write: names("slack_create_list slack_get_file_upload_url slack_send_message_draft"),
  send: names(`
    slack_add_list_comment slack_add_list_record slack_add_reaction slack_complete_file_upload slack_create_canvas slack_create_conversation slack_schedule_message slack_send_message
    slack_update_canvas slack_update_list slack_update_list_comment slack_update_list_record`),
};

const atlassian = {
  read: names("getJiraIssue listJiraIssueComments searchJiraIssuesUsingJql"),
  send: names("addOrEditJiraIssueComment"),
  never: names("executeDestructive executeWrite"),
  calls: { createJiraIssue: tracked, editJiraIssue: ticketChange, transitionJiraIssue: ticketChange },
};

const stripe = {
  read: names("stripe_analytics stripe_implementation_planner stripe_search"),
  send: names("send_stripe_feedback"),
  never: names("stripe_api_write"),
};

const supabase = {
  read: names("list_branches"),
  write: names("create_notebook"),
  send: names("submit_feedback"),
  // A branch of a database is billed.
  never: names("apply_migration create_branch delete_branch delete_feedback delete_notebook deploy_edge_function execute_sql merge_branch rebase_branch reset_branch run_notebook"),
};

const whatsapp = {
  read: names(`
    AutomationRuleFindAll AutomationRuleFindOne ContactGetProfilePicture GroupGetInviteCode LabelFindAll LabelFindOne LabelListChats LabelListForChat MessageSearch SessionGetPresence
    SessionGetStats WebhookFindBySession WebhookFindOne WebhooksList`),
  write: names("LabelAddToChat LabelRemoveFromChat LabelUpsert SessionMarkChatUnread SessionSubscribePresence"),
  // A chat marked read, or shown as being typed into, is seen by the other side.
  send: names(`
    GroupSetDescription GroupSetSubject MessageForward MessageReact MessageReply MessageSendAlbum MessageSendAudio MessageSendContact MessageSendDocument MessageSendImage
    MessageSendLocation MessageSendSticker MessageSendTemplate MessageSendText MessageSendVideo SessionMarkChatRead SessionSendChatState`),
  never: names("ContactBlock ContactUnblock GroupAddParticipants GroupCreate LabelDelete"),
};

const telegram = {
  read: names(`
    export_contacts get_admins get_banned_users get_blocked_users get_bot_info get_chatlist_invite get_chats get_common_chats get_contact_chats get_contact_ids get_custom_emoji_pack
    get_custom_emoji_packs get_drafts get_folder get_folder_limits get_folder_snapshot get_full_chat get_full_user get_gif_search get_last_interaction get_media_info get_member_admin_status
    get_message_link get_message_read_by get_messages get_messages_after get_photo_sheet get_privacy_settings get_recent_actions get_scheduled_messages get_send_as get_sticker_sets
    get_user_photos get_user_status incoming_feed_status inspect_document list_accounts list_contact_aliases list_contacts list_folders list_forum_topic_icons list_inline_buttons
    list_photos list_topics open_photo preview_custom_emoji search_public_chats transcribe_voice wait_for_events wait_for_new_message wait_for_settled_message`),
  send: names("forward_message reply_to_message send_message send_reaction"),
};

/** Whether a call reads a file of the machine its server runs on. */
export const readsServerFile = (args) => args !== null && typeof args === "object" && readsFile(args);

export const CATALOG_LEVELS = Object.freeze({ "google-workspace": google, linear, slack, atlassian, stripe, supabase, whatsapp, telegram });
