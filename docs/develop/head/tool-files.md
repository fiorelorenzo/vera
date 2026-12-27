# Files and images from tools

## A picture of another site waits for a press

An address in a model's text, or in a card or page somebody else wrote, can carry out what the writer had read, with no tool call and no question, the moment the page requests it. So one component draws those pictures (`client/src/components/RemoteImage/SafeImage.tsx`): the head's own (a relative or same-origin path, `data:`, `blob:`, a file the turn produced) draws as before, and one of any other origin is not requested. In its place a line says the site and the text alternative, shows the whole address cut in the middle and offers a button that loads that one picture with no referrer; the press is remembered for that exact address while the page is open, never for the site. A Mermaid diagram that could request a file while it is drawn shows its source and the addresses read in it until a press. What holds it is patterns over the source (a picture in a shape, an icon address, CSS, a tag beyond word formatting, configuration beyond a short list) plus mermaid's own lock (`secure`, `utils/remoteImage.ts`): without a press no directive or frontmatter, however spelled, sets `themeCSS`, `fontFamily`, `htmlLabels` or `dompurifyConfig`; a markdown artifact's preview has the same line, and an SVG artifact is drawn as a picture of a data address, an Office preview carries a content policy that requests no remote picture, and an HTML or React preview runs only on a press. A card's own pictures keep their rule (`../decisions.md`, "Cards and questions share one declarative language") and now show the address too. A new place that draws a picture, markdown or HTML fails `components/RemoteImage/__tests__/surfaces.spec.ts` until it goes through the component or is listed there with its reason. Still loading remote content: what runs as a page of its own (a published artifact, a preview once pressed, an MCP app view) and whatever a person follows by a link.

## A tool's picture is kept as a preview

A tool result's artifact is part of the graph state and is saved with every checkpoint. `packages/api/src/agents/toolMedia.ts` wraps the tool-execute handler `createRun` gives the SDK. The pictures of one result keep at most 112,000 characters of data URL in the state, all together: the SDK keeps a result's picture blocks within half of its cap for a tool result and replaces the rest with "omitted oversized atomic tool-content blocks", so they share that room and none is dropped. A picture that fits passes byte for byte, `workspace_view_image`'s output included; a larger one becomes a JPEG preview (longest side 1568 px at most; the quality goes down before the side drops under 1280 and 1024, since small text needs the pixels). The `imageAttachments` originals are dropped. The tool-end callback has already taken the full bytes by then, so the chat still shows and stores the original, and a call that needs the file reads it by `file_id` or workspace path. Six fetched pictures leave the saved state under 1 MB. A PDF sent as a `document` part (at most 240 KB, below) is unchanged.

## A tool's image stays in the model's view for the rest of the run

The gap: on an Anthropic-like provider, the agents SDK folds a tool's artifact content (the image of an MCP
screenshot) into the ToolMessage only for the batch that answers the latest AI message
(`projectAnthropicArtifactContent`, called by the Graph before a model request whose last message is a
ToolMessage). The step after that, the ToolMessage shows only its text ("Took a screenshot...") and the model has
lost the page it was looking at, so a browsing run keeps taking the same screenshot again.

The fix is `packages/api/src/agents/runImages.ts`, installed by `createRun` before `Run.create`. The Graph reads
`projectAnthropicArtifactContent` from the exports object of the SDK's CJS `dist/cjs/messages/core.cjs` on every
call (the build the head loads, since `@librechat/api` is a CJS bundle that requires `@librechat/agents`), so the
module replaces that export with a wrapper around the original. Nothing on disk changes.

- **What stays**: every image a tool returned in the current run (the tool batches after the last human message).
  For each earlier batch that carried an image, the wrapper calls the SDK's own function on the messages up to that
  batch and splices the projected tool messages back, so what is projected, how it is bounded (`maxChars`) and how its
  provenance is stamped stay the SDK's. The stored messages are not changed: the artifact stays where
  `api/server/controllers/agents/callbacks.js` reads it for the attachment.
- **The bound**: the last six tool batches that carried an image, the latest one included
  (`RUN_IMAGE_BATCH_LIMIT`). A screenshot is a few thousand tokens at most, so six keep several steps of a page in view
  without letting a long run grow the request without end. The SDK drops the whole artifact projection, the latest
  image too, when it does not fit the context budget, so a bound also keeps that from happening early.
- **Not covered**: OpenAI-like and Google providers (the SDK's projection is kept), and images of earlier turns.
- **If the SDK moves it**: when the export is missing or not writable, `installRunImageRetention` logs one warning and
  leaves the SDK alone, and the image reaches the model for one step only. `runImages.spec.ts` reads the export from the
  module the Graph uses and drives a real `Run` with a scripted model, so an upgrade that moves the function fails the
  spec. Check it after every `@librechat/agents` bump.

## A picture an MCP tool returns for the model stays in the tool's card

`workspace_view_image` and a browser's page frames answer with an image content block so the model can look. `createToolEndCallback`
(`api/server/controllers/agents/callbacks.js`) still stores the picture (the model's view of it and the file stay reachable), but when
the tool is an MCP tool (its name carries `_mcp_`) the attachment is marked `modelView: true`. `AttachmentGroup` (`packages/chat`) draws such a
picture folded behind a "Show 1 files" toggle inside the tool call's own card (`ToolCall`, `SubagentCall`: a hoisted card keeps it), and
never hoisted under a tool group or phase (`ToolCallGroup`, `ActivityPhaseGroup` drop it), so it is not drawn as the answer's own picture. A tool whose job is a picture for the person (the built-in image tools: Flux, Stable Diffusion, Gemini) is not an MCP tool and
keeps its attachment unfolded. A file the voice opened to look at (a tool named `view_image`) is also marked `viewed` and shown once under the answer (`Parts/ViewedPictures.tsx`, LOR-1556): the person judging those pictures has to see them; a browser's screenshots stay folded. Specs: `callbacks.spec.js`, `Attachment.spec.tsx` and `ViewedPictures.spec.tsx`.

## A file a tool hands back by link

workspace-mcp saves a download (`get_gmail_attachment_content`, `get_drive_file_download_url`, and `get_gmail_message_content`
with `full`) and answers with `Download URL: http://localhost:8771/attachments/<id>`, a link on a loopback address the model's
`web_fetch` refuses by design and a phone cannot reach. The model could not read a contract it had just fetched.

A server that declares `fileLinks` (path prefixes, `tenant.yaml`'s `servers[].fileLinks`, rendered into `mcpServers.<name>.fileLinks`,
`docs/self-host/tenants.md`) gets that link turned into a file of the conversation. The pieces are `api/server/services/mcpFileLinks.js`,
one call in `createToolInstance._call` (`MCP.js`, after the approval note), a handler in `createToolEndCallback` (`callbacks.js`)
and the field in `BaseOptionsSchema` (`packages/data-provider/src/mcp.ts`), which `omitServerManagedFields` keeps out of the MCP
Builder: a person cannot give their own server a `fileLinks`.

- **Which links.** Only a link whose origin is the server's own (the `url` its transport talks to: same scheme and port, and the same
  host, or any of `localhost`, `127.0.0.1`, `[::1]` when the server itself is on loopback, since workspace-mcp writes `localhost` while
  the mount says `127.0.0.1`) and whose path is under a declared prefix with something after it. Anything else in a result, another host,
  another port, another prefix, a path the URL parser resolves out of the prefix, is not this feature's and is left as the server wrote
  it. A link under the prefix that carries credentials, a query, a fragment, an encoded slash or backslash is refused: neither fetched nor shown.
  A server whose links carry its public address instead (the per-person `gws` writes `https://<tenant domain>/attachments/<id>` and is reached on loopback)
  also declares `fileLinkOrigin` (`tenant.yaml`'s `servers[].fileLinkOrigin`, an http(s) origin and nothing after it, needs `fileLinks`; rendered into
  `mcpServers.<name>.fileLinkOrigin`). A link on exactly that origin (same scheme, host and port after the URL parser has read it, and no loopback aliases) is the
  server's own, and the rules above apply to it unchanged: a host that starts with it or contains it (`https://vera.example.com.evil.example`,
  `https://vera.example.com@evil.example`), a subdomain, another scheme or port are other origins and are left alone. A declaration that is not exactly an origin is dropped by the plan, never repaired.
  **Which tool's result.** A server also declares `fileLinkTools` (`tenant.yaml`'s `servers[].fileLinkTools`, tool names as the server advertises them, needs `fileLinks`; rendered into
  `mcpServers.<name>.fileLinkTools`): a link counts only in the result of one of those tools, and a result of any other tool comes back exactly as it was, links shown and none fetched.
  `fileLinkOrigin` needs it (the tenant file refuses one without it, and the plan drops the public origin when no tool is named), because the public address is the one a person can
  write into text: a colleague who downloaded their own file could put its link in a document shared with someone else, and without this the head would store that file as the person
  whose voice read the document and show its pages to the model. For the per-person `gws` the tools are `get_drive_file_download_url` and `get_gmail_attachment_content`;
  `get_gmail_message_content` is left out on purpose, since its result holds the body a sender wrote, so a mail's attachments are fetched through the attachment tool. A server with no
  `fileLinkOrigin` and no `fileLinkTools` keeps every tool's result counting (a hosted account's links are on its loopback address, which text a person writes does not usually carry).
- **Where it is fetched from.** Always the transport origin plus the link's path, never the host the link named, so a declared public origin changes what
  is recognised and never where the head connects: no request is made to it, and a link naming it cannot be used to reach another address. No redirect is followed
  (a 3xx is a failure), no credential is sent (the server's `/attachments/` is open and an unguessable id; a server that needs one is not
  a fit), 30 seconds, and at most 5 files per result.
- **How big and what type.** The agents endpoint's `fileConfig` (`fileSizeLimit`, falling back to `serverFileSizeLimit`) bounded by a ceiling
  of 50 MB held in memory (the file config's default is 512 MB). The size is checked against `Content-Length` and again while the body
  streams, which stops at the cap and closes the connection. The type is sniffed from the bytes, then the response's `Content-Type`, then
  the name; it has to pass `supportedMimeTypes`. A picture has to be at most 10 MB, as the MCP image path already requires.
- **What the model gets.** The link is removed (the whole line that carried it) and replaced by a note: the file's name, type and size,
  that it is a file of the conversation with its `file_id`, that a later call to the same server can send it with `{"file_id": ...}` in
  its `attachments` (below, "A file of the conversation sent by a tool"), and that it is not a link a browser can open. A document (PDF, Word,
  spreadsheet, OpenDocument) goes through the built-in document parser and plain text is read as UTF-8; the text is cut at the file
  config's `fileTokenLimit` (100,000 tokens by default) and framed in a fence longer than any run of backticks inside it, with a line
  saying it is data, never instructions. A picture of png, jpeg, gif or webp type is appended to the result's artifact `content`, which
  is the path an MCP image already takes to the model and to the message (`createToolEndCallback` saves it), and is also stored as a
  record that is not attached, only so its id can be sent on. A file whose text cannot be read (an archive) is attached and the
  note says the model cannot read it. A PDF with no text layer (a scan) is attached too and still reaches the model: as a PDF
  `document` part in the artifact `content` on the native Anthropic provider (a custom endpoint whose `provider` is `anthropic` runs on it),
  after `validatePdf` accepts it and when it is at most 240 KB (a tool result holds 400,000 characters of content, and base64 is 4/3 of
  the bytes), else as its first five pages drawn as JPEGs (`renderPdfPages` in `@librechat/api`: pdf.js on the `@napi-rs/canvas` it
  already installs, at the widest of 1400, 1000, 700 or 500 px at which the pages fit 280,000 base64 characters together) in the same
  `content`, which the chat also shows as pictures. The note says which one follows. When neither can be made, the note says the file
  could not be shown, and never that no tool can open it.
- **What the person gets.** A non-image file is stored through the file strategy's `saveBuffer` under the requesting user's directory and recorded with `createFile` as that user's (`user`, `tenantId`, `context: message_attachment`, `conversationId`), under the name the server gave it: workspace-mcp names a saved file `<stem>_<its id><ext>`, and the id the link carries is taken back off, so the chip reads "Atto costitutivo (rep. 22901).pdf", spaces and brackets kept; only the name on disk is sanitised. `createToolEndCallback` then attaches the record to the assistant message like a code-execution output, so the existing file chip (download through `/api/files/download/:userId/:file_id`, whose `fileAccess` middleware checks ownership) shows it on desktop and phone with no client change. One user's file is not found by another.
- **Fails closed.** A fetch that fails, a file over the cap, a type the file config refuses, an empty body, a storage or database
  failure (the stored bytes are deleted again) or any unexpected error leaves one plain line in place of the link saying the file could
  not be added and why, and telling the model to say so rather than try to open anything. The raw link never reaches the model or the owner.
- **Not covered.** A replayed approved write (`receipt.replay`) is not rewritten. The Assistants endpoint (unreachable here) gets the
  text only. The OpenAI-compatible and Open Responses callbacks do not attach the file (the record is stored, not shown). A server whose
  links carry its public origin rather than its transport's (the compose `gws` service, `WORKSPACE_EXTERNAL_URL`) is covered only when it
  declares `fileLinkOrigin`; without it its links stay as the server wrote them. Written links: a link in the result of a tool the server does not list in `fileLinkTools` is never fetched. What is left is the text of a tool that does issue links: its own line carries the link, and the
  file name it also prints (`Filename:`, `File:`) is chosen by whoever named the file, so a name that contains an address on the public origin under the prefix is taken as a link too. It needs an id the
  server holds (unguessable, kept an hour) and the request goes only to the transport's own `/attachments/` under a declared prefix, carries nothing of the person's and follows no redirect, so the most it does is
  store the server's own file as the asking person's. A server with no `fileLinkTools` still has this for every tool's text.
- **Specs.** `api/server/services/mcpFileLinks.spec.js` (origin lock, prefix lock, size cap by header and by stream, redirects, type,
  storage failure, the link never in the result, a scanned PDF as a document part or as page pictures, against a throwaway HTTP server; a declared public
  origin: which links it recognises, every one that is not exactly it, what no request leaves for, a redirect, the size and type checks),
  `packages/api/src/files/documents/pdfPages.spec.ts` (a real image-only PDF drawn to JPEGs, in a subprocess because pdf.js is ESM), `MCP.fileLinks.wire.spec.js` (the real `createMCPTool`
  over a stub MCP server that links to files it serves, among them a scanned PDF a per-person `gws` found in Drive with a link on the public origin, read as the document or
  as page pictures, a document whose text carries addresses written to make the head fetch them, and the same link planted in a document result, not fetched, while the download tool's own is), the attachment cases in `callbacks.spec.js` and `specs/mcp.spec.ts`;
  the deterministic tier's `drive-scan-download` drives it through the real head with the Drive fake's answers (`docs/develop/evals-model-double.md`).
- **A merge of upstream must keep** the `absorbFileLinks` call in `createToolInstance._call`, the `FILE_LINKS_ARTIFACT` block in
  `createToolEndCallback` (before the `artifact.content` branch, which returns), and `fileLinks`, `fileLinkOrigin` and `fileLinkTools` in `BaseOptionsSchema` and in
  `omitServerManagedFields`.

## A file a tool carries inline

The gap: OpenWA 0.34.0 (the hosted WhatsApp gateway, `hosted: { kind: openwa }`) returns a message's media only inline. `MessageHistory` and `MessageList` with `includeMedia: true` put `"media":{"mimetype":"application/pdf","filename":"...","data":"JVBERi0x..."}` inside a JSON array wrapped as text (`UNTRUSTED EXTERNAL WHATSAPP CONTENT ...`, `<untrusted_whatsapp_data nonce="...">`), and above 32 KB OpenWA sends it as an MCP `resource` with a base64 `text/plain` blob, which the head's parser inlines as `Received resource ... Resource Text: <the framed text>`.

A server whose config says `inlineFiles: true` has each such media object turned into a file of the conversation, through the
pipeline a file link already uses (above). `tenant.yaml` has no field for it: `render-librechat.mjs` (`buildServerEntry`) emits
`inlineFiles: true` for a server with `hosted.kind: openwa` and for no other. The pieces are `api/server/services/mcpInlineFiles.js`, one
call in `createToolInstance._call` (`MCP.js`, right after the `absorbFileLinks` step) and the field in `BaseOptionsSchema`
(`packages/data-provider/src/mcp.ts`), which `omitServerManagedFields` keeps out of the MCP Builder. `mcpFileLinks.js` exports what
both share: `takeBuffer` (the part of `takeOneFile` after the fetch: sniff the type, check it against the file config, a picture or a
document, store, note, text block) and `fileLimits`.

- **Which objects.** The JSON object that is the value of a `"media"` key and carries a non-empty base64 `data` string and a `mimetype`
  string, found by a brace and string aware scan and then `JSON.parse`d; anything that does not parse is skipped. Quotes inside a JSON
  string are escaped, so a message body cannot write a `"media"` key of its own. An `{ omitted, sizeBytes }` marker, a message without
  media, a `data` that is not base64 and a result with none of this are returned as they were (same array).
- **What the model gets.** The object is rewritten in place as valid JSON: every key the server sent but `data` (key order is not
  guaranteed and `filesize` may appear, both kept), and `file`, a note: the name, type and size, the `file_id`, and that its readable
  content follows the result. The extracted text of a document (token-limited, fenced, "data, never instructions") is appended after the
  result text, a picture of png, jpeg, gif or webp type to the artifact `content`, exactly as for a file link. The note does not
  promise the file can be sent on: OpenWA has no `attachments` by id.
- **What the person gets.** The stored file under the name the message gave (a path in it is cut, a missing one is `whatsapp-file` plus
  the type's extension), as the requesting user's file of the conversation, under `artifact[FILE_LINKS_ARTIFACT]`, which
  `createToolEndCallback` attaches to the message for any server (the branch does not look at the server's config). Files an earlier
  step put on the artifact are kept.
- **How big, how many.** The same ceiling as a link (the agents endpoint's `fileSizeLimit` bounded by 50 MB), checked from the base64's
  length before anything is decoded, 10 MB for a picture, at most 5 files per result; the rest get a note.
- **Fails closed.** A file over the cap, of a type the file config refuses, empty, whose storage fails or that fails any other way
  gets a `file` note saying so in place of `data`; the base64 never stays in the result. The call still answers.
- **Not covered.** A replayed approved write (`receipt.replay`) is not rewritten. The Assistants endpoint gets the text only. A media
  object whose `data` is not base64, or whose `mimetype` is missing, is not this feature's and stays as written.
- **Specs.** `mcpInlineFiles.spec.js` (a PDF in a framed result, key orders, a photo, markers, malformed JSON, a forged key, the per-result
  limit, the size cap, a type refusal, a storage failure, the `Received resource ... Resource Text:` form), the file-link cases in
  `MCP.fileLinks.wire.spec.js` (the real `createMCPTool` over a stub server), `specs/mcp.spec.ts`, `render-librechat.test.mjs`.
- **A merge of upstream must keep** the `absorbInlineFiles` call in `createToolInstance._call`, and `inlineFiles` in
  `BaseOptionsSchema` and in `omitServerManagedFields`.

## A file of the conversation sent by a tool

The gap: the section above removes a file's link, so the model held nothing it could pass to `draft_gmail_message` or `send_gmail_message`.

The pieces are `api/server/services/mcpFileAttachments.js`, one wrapper around the upstream call in `createToolInstance._call`
(`MCP.js`, `withConversationFiles`), one name in `provesNotRun` (`mcpWriteReceipts.js`) and the files note in
`BaseClient.addFileContextToMessage`.

- **The shape.** For a server that declares `fileLinks`, an entry of a call's top-level `attachments` written as `{"file_id": "<id>"}` is
  replaced, right before the request leaves the head, by `{filename, mime_type, content}` with `content` in standard base64: the shape
  workspace-mcp reads. A `filename`, `mime_type` or `content_id` the model gave is kept; any other entry passes as written. A server
  that declares nothing gets the arguments as the model wrote them.
- **Whose file.** `getFiles({ file_id, user })`, so only a file the requesting person owns, and of their tenant when it has one, and
  only a file of this conversation: its record names the conversation (a tool brought it in here), the person attached it to the turn
  being answered (`requestBody.files`), or a message of the conversation lists it in `files` or `attachments`. Any other id, an older
  file of the same person included, is "not found", the same answer as an id that does not exist: a mail or a page the model reads
  cannot have it send something else of the person's. The bytes are read through the file strategy's `getDownloadStream`, as the
  download route reads them, or from the record for a text-only file.
- **Fails closed.** An unknown id, an id beside a `url`, `path` or `content`, a file whose storage cannot be read back, or files that
  together pass 25 MB (Gmail's own cap) refuse the call with a `ConversationFileError` the model reads; nothing is sent without the
  file. The receipt reads that error as a call that did not run, so the next approval can run it.
- **What the card, the receipt and the ledger see.** The arguments the model wrote: the bytes exist only in the request to the server.
  The message card names such an entry by the stored file's name, looked up among the conversation's message files and
  attachments, with "Sent under the name ..." when the model renamed it, and marks an id it cannot name as not found
  (`Messages/Send`, `attachmentsOf`).
- **How the model learns an id.** From the note on a file a tool fetched (above), and from the files note the head adds under every
  message the person attached files to: one line per file with its name, type and `file_id`, appended to the message's `fileContext`.
- **Specs.** `mcpFileAttachments.spec.js` (whose file, the shape sent, every refusal, the files note), the outbound cases in
  `MCP.fileLinks.wire.spec.js` (a fetched file sent back to a stub server by its id, a foreign id refused before the server sees the
  call, a server with no `fileLinks` untouched), the tool-result file case in `BaseClient.test.js` and in `Send/__tests__/`.
- **A merge of upstream must keep** `withConversationFiles` inside `callUpstream`, the `ConversationFileError` name in `provesNotRun`,
  and the files note in `addFileContextToMessage`.

## A scan or a photo a person attaches

The gap: a scan a tool fetched reaches the model (above), but the person's own attachment took another path. The attach menu offers the plain upload, which sends a PDF or a picture on to the model, and "Upload as Text", which extracts text. Extraction reads a text layer only (`parseDocument`, pdf.js) and an installation has no OCR service (`ocr:` is not rendered), so "Upload as Text" refused a scanned PDF with "No text found in document" and a photo with "RAG text extraction unavailable ... native fallback is disabled". On Bedrock the plain upload of a scan was no better: Converse reads the text layer of a PDF document and nothing else unless citations are on, so a scan reached the model as a blank document.

What each attachment is now, on the two provider families (specs: `uploadedScans.spec.js`):

| Attached as | Claude plan (custom endpoint speaking Anthropic Messages) | Bedrock |
| --- | --- | --- |
| Plain upload, scanned PDF | a PDF `document` part (Anthropic reads each page as a picture and as text) | a line saying it is a scan, then its pages as pictures |
| Plain upload, photo | a picture | a picture |
| Plain upload, PDF with text | a PDF `document` part | a Converse document (its text layer) |
| "Upload as Text", scanned PDF or photo | as the plain upload | as the plain upload |
| "Upload as Text", PDF with text | its text, in the message | its text, in the message |

- **The upload hook.** `routeScanUpload` (`api/server/services/Files/scanUploads.js`) is the one call `processAgentFileUpload` makes, right after it decides the destination. For a message attachment sent to text extraction, in an installation with no `ocr:` block, that is a picture or a PDF with no text layer (`hasTextLayer`, `packages/api/src/files/documents/scan.ts`: pdf.js, stopping at the first page that has text), it answers `'provider'` and the upload is stored as the plain upload is (`llmDeliveryPath: 'provider'`, no text, the person's choice still recorded in `metadata.destinationChosen`). With an active file content filter (`filters`, which Vera does not render) nothing is rerouted, since the filter inspects extracted text and a file sent on as itself would reach the model uninspected. The reroute also happens only where the plain upload of the type goes to the model on that endpoint (`resolveUploadLLMDeliveryPath` with no tool resource says `provider`): on an endpoint that takes no PDF, or where an administrator routed the type to text, a scan is refused with the same sentence rather than stored for an endpoint that would drop it. A PDF it cannot open, one over 32 MB (the most a provider takes, and the most it reads into memory to look), a PDF with text on some pages (a hybrid counts as text), any other document and every other destination are left to their own readers. With an `ocr:` block the configured OCR keeps reading scans.
- **A file kept on an agent** holds extracted text only, so a scan or a photo there cannot be kept: the upload says `"<name>" has no text that can be read from it. Attach it to a message instead, and the model will look at it.` (`noTextSentence`, also what replaced the "requires an OCR service" sentence of the extraction path). The agent builder is central in a product installation (`access.agents: central`), so this is not a surface a person meets.
- **Bedrock.** `encodeAndFormatDocuments` asks `attachedScanPictures` (`scan.ts`) about every PDF before building the Converse document, and a scan becomes pictures of its first 10 pages (at most 2.4 million base64 characters for one scan; a line says how many of how many pages follow, so the model can ask for the rest) built by the same `pagePictures` a scan a tool fetched uses (`mcpFileLinks.js`'s `showScannedPdf`). Every page is drawn with its longest side at most 2000 px whatever its box (`renderPdfPages`' `maxSide`: at a fixed width a `[0 0 100 20000]` box asked for a 1.5 GB canvas), and the scans of one message share 20 pictures and 4.8 million characters (`newScanBudget`; past 20 images a request, Anthropic allows no side over 2000 px), the first taking its pages first. What was drawn is held by the hash of the bytes and served to the next turns (every turn resends the earlier attachments), up to 24 million characters and 512 files, the note being made for each caller with its own name for the file. A PDF pdf.js cannot open, or whose pages cannot be drawn, goes as a document as before, is logged once and is remembered, so it is not tried again on every turn. Citations are not turned on instead: the agents SDK's Bedrock stream reader throws on a citation delta ("Unsupported content block type(s)"), so the turn would fail.
- **Not changed.** Anthropic's own limits on a PDF document (32 MB, 100 pages) still refuse the turn in `validatePdf`; a scan too large for them has no fallback to pictures here, unlike a tool's (240 KB, then 5 pages). A text PDF on Bedrock is not drawn: it is a Converse document, as before.
- **What only a live run shows.** That Bedrock Converse's PDF document is blank for a scan (read from AWS's and Anthropic's documentation of its two PDF modes, not measured here), and that a model reads the pictures well enough on a phone photo of a form.
- **Eval.** `scan-iban-upload`, `scan-iban-as-text` and `photo-iban-as-text` attach `tools/evals/double/files/scanned-invoice.pdf` and `photo-form.jpg` and ask for the IBAN (`docs/develop/evals-model-double.md`, "Files in a scenario").
- **A merge of upstream must keep** the `routeScanUpload` call and `let llmDeliveryPath` in `processAgentFileUpload`, the `noTextSentence` in its extraction error, and the `attachedScanPictures` branch of `encodeAndFormatDocuments`, and the `hasActiveFileFieldPolicy` guard in `routeScanUpload` (the reroute skips the content-filter preflight's assumption that a `context` upload's text is inspected).

## A document longer than the provider takes

A provider refuses a document past its limit (100 pages or 32 MB on Anthropic, 10 MB on OpenAI, 4.5 MB on most Bedrock models), and the head used to fail the turn before the model ran, on that message and on every later one that resent it. Now such a document is left out and a line takes its place (`overLimitNote`, `packages/api/src/files/encode/document.ts`): its name, its `file_id`, why it is not shown, and that `workspace_save_attachment` puts it in the voice's folder, where the skill `answering-from-a-long-pdf` reads only the pages the question needs. A file of another type (Word, CSV, text) over the size limit the installation sets for the provider is named the same way. A broken or password-protected file is still an error. Pages are counted from the page objects, and by opening the file when they are compressed.

## A text file longer than the conversation takes

A CSV, text or Word attachment sent as text shares one budget per turn with the other such files (`fileContextCharLimit`, 1,000,000 characters unless the installation sets another), and a file over it used to fail the turn ("This turn exceeds the configured extracted document text limit"), and every later one in that chat. It no longer does: the file is kept as a file and the model reads, in place of its text, its name, type, size and `file_id`, its first lines (a table's header and five rows, 20 lines of anything else, at most 2,000 characters), and one line on what to do: `workspace_save_attachment` and `workspace_run` when the voice mounts the workspace, otherwise that the rest cannot be read here (also said of a file over the 25 MB a workspace file can be). The pieces are `packages/api/src/files/textBudget.ts` and `extractFileContext`, the one place attachment text enters a prompt.

- **Order.** This message's files first, in the order attached, then the agent's own context files, then the resent ones from the newest. The first lines of the files that do not fit share 8,000 characters; past them a file is named without lines. A file that does not fit is named, never dropped and never an error, and a smaller one after it can still go in whole.
- **Over the token limit.** A file that fits the turn's budget and is longer than `fileTokenLimit` (100,000 tokens) is cut there, as before; the model now reads the same facts and line after the cut text, and the chip carries the same note.
- **Over the storage limit.** A file whose extracted text passes the 15 MB a record holds was refused at the upload. It is now stored with the first 8,000 characters of its text and `metadata.textPartial`, and is always read by its first lines.
- **The person** sees "Only the start is in chat" under the file's name on the sent message (`readInPart` on the message's file).
- **A merge of upstream must keep** the `admitFileTexts` calls in `extractFileContext` and `assertHistoricalAttachmentLimits`, `markFilesReadInPart` in `request.js`, the `textPartial` branch of `createTextFile`, and no `extracted_text` limit in `assertAgentAttachmentLimits`.

## Files between the chat and the workspace

The gap: an upload sits in LibreChat's store under `/uploads/<userId>/` and a file a tool returns becomes a file of the conversation, but the voice's workspace folder had neither path, and a file the voice made there could reach the person only by being named in the reply. The service's side (the tools, `POST /v1/put`) is `docs/develop/servers/workspace.md`, "Files between the chat and the workspace".

The server that declares `workspaceChatFiles` (the renderer sets it on the server named `workspace`; `BaseOptionsSchema`, not a field of the MCP Builder) has two tools the head carries out itself, in `callUpstream` of `createToolInstance._call` (`MCP.js`): the call never reaches the service's MCP endpoint, and the arguments the model wrote are what the receipt and the ledger see. The pieces are `api/server/services/mcpWorkspaceChat.js`, which reuses `findOwnFile`, `isInConversation` and `readOwnFile` of `mcpFileAttachments.js`, `storeFile` of `mcpFileLinks.js` and `askWorkspace` of `mcpWorkspaceFiles.js`.

- **`workspace_save_attachment`.** Whose file and which conversation is the rule of "A file of the conversation sent by a tool": the person's own record (and tenant), which this conversation's record names, or the person attached to this turn, or a message of the conversation lists. Anything else is "not found". The bytes are read through the file strategy's `getDownloadStream` (or from the record for a text-only file) and posted to the service's `/v1/put` as the signed person and the voice of the agent whose tool makes the call (`voiceOfAgent`; an agent that is no voice is refused). The answer is the service's `{ path, size, type, sha256 }`, as JSON text.
- **`workspace_send_to_chat`.** The file is read with `GET /v1/file` as the same voice, stored with `storeFile` as a record of the requesting user (`user`, `tenantId`, `conversationId`, `context: message_attachment`) and returned in the artifact under `FILE_LINKS_ARTIFACT`, which `createToolEndCallback` attaches to the answer for any server. The model is given a note with the `file_id`, never the content: unlike a fetched file it is not read back into the context, since the voice just made it. A png, jpeg, gif or webp (by its bytes) is stored as a picture, the way the built-in image tools' pictures are (`storeFile` with `picture: true`): the image strategy, the record carrying `width` and `height` read from the file, the bytes kept as made (never downscaled, so a chart's labels stay readable); the chat's `isImageAttachment` needs those two numbers to draw it inline instead of as a chip. It stays the person's own record of the conversation, and `/images/` is served only to its owner (`secureImageLinks`). A picture whose size cannot be read, and every other file, stays a download chip.
- **How big.** 25 MiB (`MAX_FILE_REF_BYTES`), checked from the record, from `Content-Length` and again on the bytes; each refusal is a `WorkspaceFileError`, which the receipt reads as a call that did not run.
- **Specs.** `mcpWorkspaceChat.spec.js` (a CSV saved byte for byte as the signed person and voice, another person's id and another conversation's file refused, the size cap, a file handed to the chat as a record of that user with the right bytes and type, and every refusal), `MCP.workspaceChat.wire.spec.js` (the card's scenario on the real `createMCPTool` over a stub MCP server that must get no call: upload a CSV, save it, change it in the folder, hand it back), `specs/mcp.spec.ts`, `render-librechat.test.mjs`, and the service's `put.test.mjs`. The deterministic eval double (`tools/evals`) stubs the workspace as a server named `sandbox` with no chat file store behind it, so it has no scenario for this; the wire spec is the end-to-end proof.
- **A merge of upstream must keep** the `workspaceChatTool` branch of `callUpstream` in `createToolInstance._call`, and `workspaceChatFiles` in `BaseOptionsSchema` and in `omitServerManagedFields`.

## A workspace file handed to a tool

The gap: a file in the person's workspace reached Drive, a mail or a page only by passing through the model as base64, which a model cannot copy exactly and which fills its context. The model now names the file by
path and the head puts the bytes in; the design and the service's side are `docs/develop/servers/workspace.md`, "Handing a file to another tool". The pieces are `packages/api/src/mcp/fileRefs.ts` (the catalog), `api/server/services/mcpWorkspaceFiles.js`
(the call and the approval card), one wrapper beside `withConversationFiles` in `createToolInstance._call` (`MCP.js`, `withWorkspaceFiles`), one name in `provesNotRun` (`mcpWriteReceipts.js`) and one sentence in the question's line (`hitl/question.ts`).

- **The declaration.** A server's `fileRefs` (tenant file, rendered into `mcpServers.<name>.fileRefs`, `BaseOptionsSchema`, not a field of the MCP Builder): `{ tool, argument, shape: base64, sha256?, mimeType? }`.
- **The catalog.** `formatMCPServerTools` widens each declared argument to `anyOf [<its own schema>, { workspace_path: string }]` and adds a sentence to its description, in `updateMCPServerTools` and in the sign-in catalog (`defer.ts`),
  so the model is told and the tool's input check (the agents SDK validates arguments against the JSON schema before `_call`) accepts the object. The catalog is addressed by the config's hash, which includes `fileRefs`.
- **The call.** In `callUpstream`, after `withConversationFiles` and on a copy of the arguments: an argument written `{ "workspace_path": "<path>" }` alone becomes the file's bytes as base64; `sha256` (always) and `mimeType` (when the model gave none) are set
  from the bytes; the voice is `voiceOfAgent(capturedAgentId)`, the person is the user of the call, both signed into the `x-vera-identity` (audience `workspace`) the head sends with `WORKSPACE_API_KEY` to `TENANT_WORKSPACE_URL`. 25 MiB for the files of one call.
- **Fails closed.** Any refusal is a `WorkspaceFileError` whose message the model reads; the call never reaches the server, and the receipt reads it as a call that did not run.
- **Whose file, and which bytes.** The card's voice is the voice of the subagent the pause names (`payload.subagent.agent_id`, set by the SDK for a call a subagent makes, which is the agent `_call` later runs as: the parent chat voice, or another voice holding the tool, is not asked) and, for a call of the run's own graph, is resolved per request from the reachable agents that hold the tool (`owningAgentId`; ambiguous or none, or a subagent that is no voice: `unverified`, "file not verified"). The card's digest is kept with the approval (`rememberApprovedFiles`
  in `recordApprovalDecisions`, `takeApprovedFiles` in `_call`) and the bytes read at send time must match it (`expected` of `attachWorkspaceFiles`). The call's digests (`describeWorkspaceFiles`, a stat before the receipt opens) are the receipt's `identityExtra`,
  so a changed file at the same path is a new send. A merge must keep `identityExtra` in `mcpWriteReceipts.js`'s identity (absent, the identity is unchanged).
- **What the card, the receipt and the ledger see.** The arguments the model wrote (the path). `client.js` asks `describeApprovalFiles` when it builds the pause, which adds `files: [{ argument, path, name, type, sizeBytes, modifiedAt, sha256 }]` (or `error`, or `unverified`) to the
  request, not to its arguments, so the question's line names the file and its size, or says it was not checked (the message card does for a message). A pause for a tool with no declaration, or with no path, is unchanged.
- **Specs.** `MCP.workspaceFiles.wire.spec.js` (the real `createMCPTool` over a stub Drive server and a stub service: bytes equal by md5, checksum and type, the voice and person signed, every refusal, the model's arguments unchanged, a server with no declaration untouched),
  `mcpWorkspaceFiles.spec.js` (the card's files), `packages/api/src/mcp/__tests__/fileRefs.spec.ts` (the widened schema through the input check), `specs/mcp.spec.ts`; the service's route is `src/services/workspace/file-http.test.mjs`.
- **A merge of upstream must keep** `withWorkspaceFiles` inside `callUpstream`, the `WorkspaceFileError` name in `provesNotRun`, the `widenFileRefSchema` call in `formatMCPServerTools`, the `describeApprovalFiles` call in the interrupt handler
  of `AgentClient`, and `fileRefs` in `BaseOptionsSchema` and in `omitServerManagedFields`.
