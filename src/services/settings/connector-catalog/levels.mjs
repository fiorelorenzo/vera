// What each tool of a catalog connector does beyond reading, for the levels of access from outside (`../tool-levels.mjs`). The tools that only
// read are the entry's `readTools` (`entries.mjs`); here are the others, by the vendor's own names:
//
//   write   creates or changes what is the person's: drafts, notes, files, calendar entries with no guests, issues, restoring, a deletion that can be undone
//   send    reaches another person and cannot be taken back: a mail, a message, an invitation or an event with guests, sharing, publishing, a comment or a reaction somebody is told of
//   never   offered to no outside tool: payments, deletions that cannot be undone, access and members, arbitrary SQL or code on somebody's system
//   read    tools that only read and are not in `readTools`, which also decides what asks in the chat and is left alone here
//   files   a call that names a file of the server's own machine (`file_path`, `file:`, an attachment by path) is `never`, whatever the tool
//   calls   a tool whose arguments decide, and writes only on its closed list of keys with plain texts (`closed`): `from` is the lowest level any call of it can have (what lists it), `to` the highest, `of(args)` the level of one call, the strict one when the arguments do not say
//   unprepared  the write tools an agent of a person's own at "reads and prepares" runs none of: they delete, archive or bring back
//   beyond      a write tool some of whose calls an agent at "reads and prepares" may not make, told by its arguments: `(args)` is whether this call
//               deletes or empties something, or shows it to more people; or cannot be judged surely. Neither list changes a level of access from outside.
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
const formula = (cell) => /^\s*=/.test(cell) || (/^\s*[+-]/.test(cell) && !PLAIN_NUMBER.test(cell.trim()));
/* Anchored, and its parts share no character: linear in a cell an app chose. */
const PLAIN_NUMBER = /^[+-]?[\d.,\s]+%?$/;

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
    if (given(inner) && (/^(file_?path|local_?path|file_?paths|workspace_?path)$/i.test(key) || (inAttachment && key === "path"))) return true;
    return readsFile(inner, inAttachment || /^attachments?$/i.test(key));
  });
};

/*
 * A tool whose arguments decide writes only what is plainly a write: every argument, at any depth, on the tool's own list of keys,
 * and every text free of what a service would fetch, run or tell somebody about. Anything else, an argument nobody listed or one
 * that cannot be read included, is sent. A search for dangerous shapes was tried first and every new shape got through it.
 */

/** A tag or a `<...>` mention, an address of a person, a Jira or Linear mention, an image, a style that fetches, a formula. */
const MARKUP = /<[a-z!\/?@#]|@|\[~|!\[|url\s*\(|\/profiles\/|^\s*=/i;

/** Under a key that names where something comes from, an address is fetched. */
const ADDRESS_KEY = /(ur[il]s?|source|image)$/i;
const ADDRESS = /^\s*(https?:)?\/\//i;

/** Text that is a structure written out: judged as that structure. */
const WRITTEN_OUT = /^\s*(\[\s*[\[{"]|\{\s*")/;

const plain = (value, keys, unread) => {
  if (typeof value === "string") {
    if (!WRITTEN_OUT.test(value)) return !MARKUP.test(value);
    try {
      return plain(JSON.parse(value), keys, unread);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) return value.every((each) => plain(each, keys, unread));
  if (value !== null && typeof value === "object") return Object.entries(value).every(([key, inner]) => keys.has(key) && !(ADDRESS_KEY.test(key) && ADDRESS.test(text(inner))) && (unread.has(key) || plain(inner, keys, unread)));
  return true;
};

/**
 * `tool`, held to the closed list `keys` (words). `addresses` are the arguments that hold people's addresses or message ids and
 * reach nobody by being written: whose account it is, and a draft's recipients.
 */
const closed = (tool, keys, addresses = []) => {
  const unread = new Set(["user_google_email", ...addresses]);
  const known = new Set([...names(keys), ...unread]);
  const of = (args) => {
    if (args === null || typeof args !== "object") return tool.of(args);
    /* Handing a card to an agent starts a run on the person's own machines. */
    if (holdsKey(args, "delegate")) return "never";
    const level = tool.of(args);
    return level === "write" && !plain(args, known, unread) ? "send" : level;
  };
  return { from: tool.from, to: tool.to, keys: known, of };
};

/** Whether an argument of that name is anywhere in `value`, whatever it says: unarchiving is `false`. */
const holdsName = (value, key) => value !== null && typeof value === "object" && Object.entries(value).some(([name, inner]) => name === key || holdsName(inner, key));

/** Whether `key` is given a value anywhere in `value`. */
const holdsKey = (value, key) => value !== null && typeof value === "object" && Object.entries(value).some(([name, inner]) => (name === key && given(inner)) || holdsKey(inner, key));

/** A change that is a write as long as it is plain. */
const written = call("write", "send", () => "write");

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
const batch = (key) => call("write", "never", (args) => (Array.isArray(args[key]) && !holds(args[key], (value) => /^delete/i.test(value)) ? "write" : "never"));

/** Editing a part of a document: taking a part away is not undone by a call. */
const editOrDelete = byAction("write", "never", { create: "write", update: "write", rename: "write", move: "write", add: "write", populate: "write" }, "never");

/** A comment is told to the people of the file; deleting one is not undone. */
const comment = byAction("send", "never", { create: "send", reply: "send", resolve: "send", edit: "send" }, "never");

/** A Linear issue: handing it to an agent starts code, sharing it or tying it to a Slack thread reaches others. */
const issue = call("write", "never", (args) => {
  if (given(args.delegate)) return "never";
  return given(args.sharedWith) || given(args.shouldSyncSlackThread) || given(args.synced) ? "send" : "write";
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
    manage_event: closed(calendarEvent, "action summary start_time end_time event_id calendar_id description location timezone add_google_meet reminders method minutes use_default_reminders transparency visibility color_id recurrence start_timezone end_timezone send_updates attendees"),
    manage_focus_time: closed(timeBlock, "action start_time end_time calendar_id summary auto_decline_mode chat_status recurrence timezone event_id description time_min time_max max_results"),
    manage_out_of_office: closed(timeBlock, "action start_time end_time calendar_id summary auto_decline_mode chat_status recurrence timezone event_id time_min time_max max_results"),
    manage_drive_access: driveAccess,
    set_drive_file_permissions: call("send", "never", (args) => (SHARE_ROLES.includes(args.link_sharing) && !("writers_can_share" in args) && !("copy_requires_writer_permission" in args) ? "send" : "never")),
    // Moving a file into a folder gives it that folder's people and moving it out takes theirs away; the trash gives a file back.
    update_drive_file: closed(call("write", "never", (args) => {
      if ("writers_can_share" in args || "copy_requires_writer_permission" in args) return "never";
      if (given(args.add_parents)) return "send";
      if (given(args.remove_parents)) return "never";
      /* The file may be a sheet, which takes a formula from what replaces it. */
      return unreadCells(args) ? "send" : "write";
    }), "file_id name description mime_type starred trashed content source_format mode add_parents remove_parents"),
    copy_drive_file: closed(newFile("parent_folder_id"), "file_id new_name parent_folder_id"),
    create_drive_folder: closed(newFile("parent_folder_id"), "folder_name parent_folder_id"),
    create_drive_file: closed(call("write", "send", (args) => {
      const sheet = /sheet|csv|excel|tab-separated/i.test(`${text(args.mime_type)} ${text(args.content_mime_type)}`);
      return (sheet && unreadCells(args)) || given(args.fileUrl) || !absentOr(args.folder_id, ["", "root"]) ? "send" : "write";
    }), "file_name content folder_id mime_type content_mime_type"),
    export_doc_to_pdf: closed(newFile("folder_id"), "document_id pdf_filename folder_id"),
    import_to_google_doc: closed(newFile("folder_id", "file_url"), "file_name content source_format folder_id"),
    import_to_google_sheets: closed(call("write", "send", (args) =>
      typeof args.content === "string" && !unreadCells({ ...args, source_format: undefined }) && absentOr(args.folder_id, ["", "root"]) && ["", "csv", "tsv"].includes(text(args.source_format).toLowerCase())
        ? "write"
        : "send",
    ), "file_name content source_format folder_id"),
    import_to_google_slides: closed(newFile("folder_id", "file_url"), "file_name source_format folder_id"),
    insert_doc_image: closed(call("write", "send", (args) => (/^https?:/i.test(text(args.image_source)) ? "send" : "write")), "document_id image_source index width height"),
    draft_gmail_message: closed(call("write", "send", (args) => (holds(args.attachments ?? null, (value) => /^https?:/i.test(value)) ? "send" : "write")), "subject body body_format to cc bcc from_name from_email thread_id in_reply_to references attachments content filename mime_type content_id include_signature quote_original", ["to", "cc", "bcc", "from_email", "in_reply_to", "references"]),
    modify_sheet_values: closed(cells, "spreadsheet_id range_name values value_input_option clear_values"),
    append_table_rows: closed(cells, "spreadsheet_id table_id values"),
    batch_update_doc: closed(batch("operations"), "after_heading alignment anchor_position anchor_text avoid_widow_and_orphan background_color baseline_offset before_heading bold border_color border_dash border_edges border_padding border_width bullet_preset clear_link column_count column_index column_indices column_separator_style column_spacing column_span columns content_alignment content_direction direction document_id document_mode end_index end_of_segment find_text flip_page_orientation font_family font_size font_weight header_footer_type heading_level height indent_end indent_first_line indent_start index insert_below insert_right italic keep_lines_together keep_with_next line_spacing list_type margin_bottom margin_footer margin_header margin_left margin_right margin_top match_case min_row_height name named_range_id named_range_name named_style_type nesting_level operations padding_bottom padding_left padding_right padding_top page_break_before page_height page_number_start page_width paragraph_start_indices parent_tab_id pinned_header_rows_count replace_text row_index row_indices row_span rows section_break_index section_type segment_id shading_color small_caps space_above space_below spacing_mode start_index strikethrough tab_id table_start_index text text_color title type underline use_even_page_header_footer use_first_page_header_footer width width_type"),
    batch_update_presentation: closed(batch("requests"), "presentation_id requests createSlide createShape insertText deleteText replaceAllText updateTextStyle updateParagraphStyle updatePageElementTransform objectId slideLayoutReference predefinedLayout insertionIndex text containsText matchCase replaceText shapeType elementProperties pageObjectId pageObjectIds size width height magnitude unit transform scaleX scaleY shearX shearY translateX translateY applyMode textRange type startIndex endIndex style bold italic underline fontSize fontFamily fields alignment cellLocation rowIndex columnIndex"),
    batch_update_form: closed(batch("requests"), "form_id requests createItem updateItem moveItem updateFormInfo updateSettings item title description info questionItem question required choiceQuestion options value type textQuestion paragraph scaleQuestion low high lowLabel highLabel dateQuestion timeQuestion location index newIndex originalLocation updateMask settings quizSettings isQuiz pageBreakItem textItem questionGroupItem questions rowQuestion grid columns shuffle"),
    manage_gmail_label: closed(byAction("write", "never", { create: "write", update: "write" }, "never"), "action name label_id label_list_visibility message_list_visibility background_color text_color clear_color"),
    manage_doc_tab: closed(editOrDelete, "document_id action title index tab_id parent_tab_id markdown_text replace_existing"),
    manage_sheet_tab: closed(editOrDelete, "spreadsheet_id action sheet_name sheet_id new_sheet_name new_title index source_sheet_name insert_sheet_index new_name new_index"),
    manage_named_range: closed(editOrDelete, "spreadsheet_id action name range_name named_range_id new_name new_range"),
    manage_conditional_formatting: closed(editOrDelete, "spreadsheet_id action range_name condition_type condition_values background_color text_color rule_index gradient_points sheet_name type value color"),
    manage_document_comment: comment,
    manage_presentation_comment: comment,
    manage_spreadsheet_comment: comment,
  },
};

const linear = {
  read: names("ReadCodingSessionTrace ViewImage SuggestCustomerProperties SuggestCustomerRequestProperties SuggestDocumentProperties SuggestIconProperties SuggestInitiativeProperties SuggestIssueProperties SuggestProjectProperties"),
  write: names(`
    CreateAttachmentFromUpload CreateCustomer CreateCustomerRequest CreateDocument CreateDocumentTemplate CreateFile CreateInitiative CreateInitiativeLabel
    CreateInitiativeView CreateIssueLabel CreateIssueTemplate CreateIssueView CreateProjectLabel CreateProjectMilestone CreateProjectTemplate CreateProjectView
    CreateTeamResource CreateWorkspaceResource DeleteDocument DeleteInitiative DeleteIssue DeleteProject 
    PinDocument PrepareFileUpload RestoreDocument RestoreInitiative RestoreInitiativeLabel RestoreIssue RestoreIssueLabel RestoreProject RestoreProjectLabel RetireInitiativeLabel
    RetireIssueLabel RetireProjectLabel SetReminder UpdateAttachment UpdateCustomer UpdateCustomerRequest UpdateCycle UpdateDocument UpdateDocumentTemplate
    UpdateInboxNotification UpdateInitiative UpdateInitiativeLabel UpdateInitiativeView UpdateIssueLabel UpdateIssueTemplate UpdateIssueView UpdateProject
    UpdateProjectLabel UpdateProjectMilestone UpdateProjectTemplate UpdateProjectView UpdatePullRequestReviewFinding UpdateTeamResource 
    UpdateWorkspaceResource UpsertInitiativeUpdateDraft UpsertProjectUpdateDraft`),
  send: names(`
    CreateInitiativeUpdate CreateProject CreateProjectSlackChannel CreateProjectUpdate EditComment EditPullRequestComment PostComment ResolveComment ShareDocument SubmitPullRequestReview
    SubmitToolFeedback UpdateInitiativeUpdate UpdateProjectUpdate UpdatePullRequest`),
  // A text that instructs an automation or an agent of the tracker changes what runs without anybody looking: offered to nobody.
  never: names(`
    CreateUserSkill SaveReviewCriterion UpdateRiskAssessment UpdateUserSkill
    AddTeamMember BulkAddTeamMember CreateAutomation CreateTeam DeleteAttachment DeleteAutomation DeleteComment DeleteCustomer DeleteCustomerRequest DeleteDocumentTemplate DeleteInitiativeLabel DeleteIssueLabel DeleteProjectLabel
    DeleteInitiativeUpdate DeleteInitiativeUpdateDraft DeleteInitiativeView DeleteIssueView DeleteProjectMilestone DeleteProjectUpdate DeleteProjectUpdateDraft DeleteProjectView
    DeletePullRequestComment DeleteReviewCriterion DeleteTeamResource DeleteUserSkill DeleteWorkspaceResource EditAutomation EnablePullRequestAutoMerge MergeInitiativeLabels
    MergeIssueLabels MergeProjectLabels MergePullRequest PromptCodingSession RemoveTeamMember RerunPullRequestReview RetryPullRequestCheck RunAutomation StopCodingSession
    UpdateAutomation UpdateTeam UpdateTeamMemberRole`),
  calls: {},
};
/* The keys of an issue, a project, a document and their like. Whom it names, and where else it is posted, are not among them. */
const LINEAR_KEYS = "attachedTo attachment blockedByLocalIds body children color content createdAt customer customerRequest cycle date dateTime defaultValue description displayOptions document domains dueDate duration emoji encoding endsWith estimate externalIds facet field filter findingId folder groupType grouping health icon id ids important index indexes initialIssues initiative initiativeId initiatives isArchived isBlockedBy isBlocking isDuplicateOf isDuplicatedBy isGroup isRead isRelatedTo issue issueRelations issues key keyDocument label labelGroup labels layout localId milestone milestoneIndex milestones mimeType name next nextTo notification options ordering orderingDirection parent parentDocument parentInitiative path paths personal pinId placeholder placement points position priority project projectId projectMilestone projectRelations rejected relationships required resolution revenue section showCompletedIssues showSubIssues showTriageIssues size slaBreachDate slaType snoozedUntil snoozedUntilAt startDate startsWith state status subGrouping subtitle summary targetDate team teamId teams templateDescription tier title type unrelatedTo updatedAt value values";
for (const tool of linear.write) if (/^(Create|Update|Upsert)/.test(tool)) linear.calls[tool] = closed(written, LINEAR_KEYS);
for (const tool of ["CreateIssue", "UpdateIssue", "BulkUpdateIssue"]) linear.calls[tool] = closed(issue, `${LINEAR_KEYS} issues ids`);

const slack = {
  read: names("slack_list_user_channels"),
  write: names("slack_create_list slack_get_file_upload_url slack_send_message_draft"),
  send: names(`
    slack_add_list_comment slack_add_list_record slack_add_reaction slack_complete_file_upload slack_create_canvas slack_create_conversation slack_schedule_message slack_send_message
    slack_update_canvas slack_update_list slack_update_list_comment slack_update_list_record`),
};

/* The keys of a ticket. A comment, whom it names and whom it is assigned to are not among them. */
const JIRA_KEYS = "actionSource assignToBacklog board cloudId contentFormat description historyMetadata id issueIdOrKey issueType key labels name parent priority projectKey rankAfterIssue rankBeforeIssue rankCustomFieldId responseContentFormat summary targetStatus transition";

const atlassian = {
  read: names("getJiraIssue listJiraIssueComments searchJiraIssuesUsingJql"),
  send: names("addOrEditJiraIssueComment"),
  never: names("executeDestructive executeWrite"),
  calls: {
    createJiraIssue: closed(written, JIRA_KEYS),
    editJiraIssue: closed(written, JIRA_KEYS),
    transitionJiraIssue: closed(written, JIRA_KEYS),
  },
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

/** A text that says nothing: what replaces a content with it empties it. */
const blank = (value) => typeof value === "string" && value.replace(/[\s\u200B-\u200D\uFEFF]/g, "") === "";
const filled = (value) => typeof value === "string" && !blank(value);
const present = (value) => value !== undefined && value !== null;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether `test` holds of `value` or of anything within it, a structure written out as text included. */
const within = (value, test) => {
  if (typeof value === "string" && WRITTEN_OUT.test(value)) {
    try {
      return within(JSON.parse(value), test);
    } catch {
      return true;
    }
  }
  return test(value) || (value !== null && typeof value === "object" && Object.values(value).some((inner) => within(inner, test)));
};

/** A Gmail label change that trashes, marks as spam or takes out of the inbox, or brings back from the trash or spam. */
const movesMail = (args) => /TRASH|SPAM/i.test(JSON.stringify([args.add_label_ids ?? null, args.remove_label_ids ?? null])) || /INBOX/i.test(JSON.stringify(args.remove_label_ids ?? null));

/* The operations of a batch that take nothing away. One that replaces a text does when the new one, under `replaces`, says nothing. */
const DOC_KEEPS = new Set(
  names(`
    create_bullet_list create_header_footer create_named_range find_replace format_text insert_doc_tab insert_image insert_page_break insert_section_break insert_table
    insert_table_column insert_table_row insert_text merge_table_cells pin_table_header_rows replace_named_range_content replace_text unmerge_table_cells update_doc_tab
    update_document_style update_paragraph_style update_section_style update_table_cell_style update_table_column_properties update_table_row_style`),
);
const DOC_REPLACES = { find_replace: "replace_text", replace_named_range_content: "text", replace_text: "text" };
const SLIDE_KEEPS = new Set(names("createShape createSlide insertText replaceAllText updatePageElementTransform updateParagraphStyle updateTextStyle"));
/* An update of a form's item or settings clears whatever its mask names and it does not give: which, the call does not say surely. */
const FORM_KEEPS = new Set(names("createItem moveItem"));

/** Whether every one of `list` passes `keeps`; a list that is not one cannot be judged. */
const all = (list, keeps) => Array.isArray(list) && list.every((each) => object(each) && keeps(each));
const docKeeps = (operation) => DOC_KEEPS.has(operation.type) && (!Object.hasOwn(DOC_REPLACES, operation.type) || filled(operation[DOC_REPLACES[operation.type]]));
const slideKeeps = (request) => Object.keys(request).every((key) => SLIDE_KEEPS.has(key)) && (!("replaceAllText" in request) || filled(request.replaceAllText?.replaceText));

/** The visibilities that show an event to nobody who does not already see the calendar. */
const QUIET_EVENT = ["", "default", "private", "confidential"];

google.beyond = {
  batch_modify_gmail_message_labels: movesMail,
  modify_gmail_message_labels: movesMail,
  manage_event: (args) => !absentOr(args.visibility, QUIET_EVENT),
  resize_sheet_dimensions: (args) => given(args.delete_rows) || given(args.delete_row_range) || given(args.delete_columns),
  // An empty text written into a cell empties it; a cell left out of a row (`null`) is left as it was.
  modify_sheet_values: (args) => given(args.clear_values) || within(rows(args.values), blank),
  // The trash, both ways, and content replaced by none: a rich text document can say nothing in many bytes.
  update_drive_file: (args) => present(args.trashed) || ["content", "description", "name", "mime_type"].some((key) => blank(args[key])) || /^\s*\{\\rtf/.test(text(args.content)),
  find_and_replace_doc: (args) => !filled(args.replace_text),
  // With an end the text replaces what the range held.
  modify_doc_text: (args) => blank(args.text) && present(args.end_index),
  update_doc_headers_footers: (args) => !filled(args.content),
  batch_update_doc: (args) => !all(args.operations, docKeeps),
  batch_update_presentation: (args) => !all(args.requests, slideKeeps),
  batch_update_form: (args) => !all(args.requests, (request) => Object.keys(request).every((key) => FORM_KEEPS.has(key))),
};

/* A retired label is an archived one. */
linear.unprepared = names(`
  DeleteDocument DeleteInitiative DeleteIssue DeleteProject RestoreDocument RestoreInitiative RestoreInitiativeLabel RestoreIssue RestoreIssueLabel RestoreProject
  RestoreProjectLabel RetireInitiativeLabel RetireIssueLabel RetireProjectLabel`);

/** A value that says nothing: on something that exists, giving it one of these clears what it had. */
const nothing = (value) => value === null || blank(value) || (typeof value === "object" && value !== null && Object.keys(value).length === 0);

/**
 * One part of a Linear call that takes something away: a removal from a list, an unpinned document, a relation cut, an archive
 * either way, and a change of a text that is a patch (what it takes out cannot be told) or a replacement by nothing.
 */
const takesAway = (part) =>
  object(part) && ("isArchived" in part || "unrelatedTo" in part || part.keyDocument === false || part.type === "remove" || part.type === "patch" || (part.type === "replace" && !filled(part.value)));

/* A view is its maker's own under a `User`; under a team or the workspace it is shared. */
const ownView = (parent) => text(parent?.type).toLowerCase() === "user";
/* A document moved, or made at the top of the workspace, is shown to other people or taken from them. */
const MOVES_DOCUMENT = ["personal", "workspace", "parent", "parentDocument"];

const linearBeyond = (tool) => (args) => {
  if (within(args, takesAway)) return true;
  if (/^(Update|Upsert|BulkUpdate)/.test(tool) && within(args, nothing)) return true;
  if (/^Create\w*View$/.test(tool)) return !ownView(args.parent);
  if (/^Update\w*View$/.test(tool)) return present(args.parent) && !ownView(args.parent);
  if (tool === "CreateDocument") return given(args.workspace);
  return tool === "UpdateDocument" && MOVES_DOCUMENT.some((key) => present(args[key]));
};
linear.beyond = Object.fromEntries(Object.keys(linear.calls).map((tool) => [tool, linearBeyond(tool)]));

// A ticket's fields are cleared by giving them nothing.
atlassian.beyond = { editJiraIssue: (args) => within(args, nothing) };

whatsapp.unprepared = ["LabelRemoveFromChat"];

/**
 * The arguments of the tools judged on their arguments that a write is never made with, by connector, as their schemas list them
 * today: a call naming one is sent. The other names of those schemas are on each tool's list; the recorded arguments beside this file keep
 * them all, and a test fails on a name that is on neither.
 */
export const SEND_ARGUMENTS = Object.freeze({
  "google-workspace": names("attachments base64_content base64_sha256 conference_data conference_id conference_passcode conference_provider conference_uri copy_requires_writer_permission decline_message fileUrl file_url guests_can_invite_others guests_can_modify guests_can_see_other_guests image_uri link_url properties response rsvp_comment writers_can_share"),
  linear: names("assetUrl assignee attachmentUrl fields formFieldValues formFields lead leadTeam links members owner releases resource sharedWith shouldSyncSlackThread shouldUnsyncSlackThread subscribers synced template threadCommentId url workspace"),
  atlassian: names("assignToSprint assignee fields inlineFileCollection inlineFileId inlineFileName query sprint update"),
});

/** Offered to nobody whatever the tool: an agent to hand a card to, a file of the server's machine. */
export const NEVER_ARGUMENTS = names("delegate file_path workspace_path");

/** The tools that write or move a tracker's card: a delegated card's words steer a run on the person's machine, and where Vera takes ready cards one can start it. */
export const CARD_WRITES = new Set(names("CreateIssue UpdateIssue BulkUpdateIssue createJiraIssue editJiraIssue transitionJiraIssue RestoreIssue RestoreProject"));

/** Google's tools that only make a new file: a file they name is a source. */
const NEW_FILE = new Set(names("copy_drive_file export_doc_to_pdf create_doc create_spreadsheet create_presentation create_form create_drive_file import_to_google_doc import_to_google_sheets import_to_google_slides"));
export const makesGoogleFile = (tool) => NEW_FILE.has(tool);
/** The existing Google files a call changes: whoever a file is shared with reads what is written into it. */
export const changedGoogleFiles = (tool, args) =>
  NEW_FILE.has(tool) || args === null || typeof args !== "object"
    ? []
    : ["document_id", "spreadsheet_id", "presentation_id", "form_id", "file_id"].flatMap((key) => (given(args[key]) ? [String(args[key])] : []));

/** Whether a call reads a file of the machine its server runs on. */
export const readsServerFile = (args) => args !== null && typeof args === "object" && readsFile(args);

export const CATALOG_LEVELS = Object.freeze({ "google-workspace": google, linear, slack, atlassian, stripe, supabase, whatsapp, telegram });
