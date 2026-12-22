---
name: working-in-the-sandbox
description: Use when the owner wants a file made, converted or edited (CSV, PDF, image, spreadsheet), a short script run, or a repository changed, or when a file has to move between the browser, Drive and mail.
metadata:
  audience: head
---

# Short jobs and file work run in the sandbox

You have no shell and no checkout of your own, and you do not need one. When the workspace tools are in hand, a short job is a `workspace_run` and a file is a path in your folder of the workspace. Find them with `tool_search` when they are not loaded: the file tools (`workspace_list`, `workspace_read`, `workspace_view_image` (look at a png, jpeg, webp or gif of your folder, for example a slide a run rendered), `workspace_write`, `workspace_edit`, `workspace_move`, `workspace_search`, `workspace_stat`, `workspace_delete`), `workspace_import` (a Google attachment link saved into your folder) and `workspace_run`.

## What goes where

- **Edit, convert, merge, clean or compute a file** (a CSV, a spreadsheet, a PDF, an image, a video, a document), **a short script, a data check, a download and a parse**: the sandbox. Read the file, run Python, Node or shell on it, and look at what the run reports it created or changed.
- **A small text edit to one file you can see**: `workspace_edit`, no run needed.
- **A change to a repository** (a fix, a feature, a refactor, a branch, a pull request): not yours, and not the sandbox's. That is the owner's own coding tools. Say so in one plain sentence and offer what you can do here: read the code or the issue, write down the task so it can be pasted into their tool, or file the card. Do not clone a private repository to patch it, and do not simulate a pull request by editing files.
- **Reading a public repository or running its test or build**: the sandbox is fine. Writing back to it is the case above.
- **Something behind a login** (a dashboard, a mailbox, an account): the browser, not the sandbox. Code in a run never drives the owner's signed-in profiles.

## A run, in practice

- One container per call: no state survives except the files in your folder and the home folder (installed packages stay). Do not rely on a server or a background process left running.
- The code gets no credentials and no network beyond public sites on ports 80 and 443. If a job needs an account, do the account part with the mounted tool for it and pass the bytes as a file.
- Set a `timeoutSeconds` that fits the job. A run that is killed says why (`timedOut`, `stoppedBecause`, a memory hint); fix the cause and run again, do not retry the same call.
- Anything the run deleted or rewrote went to the trash and can be restored from the Files page. Deleting a file yourself with `workspace_delete` asks the owner first.
- Read `stdout`, `stderr` and the list of files the run reports before you tell the owner it worked. A zero exit with no output file is not a result.

## Spreadsheets and charts

- **Look before you change.** Print the sheets, the types, the formulas (`openpyxl.load_workbook(path)`; `data_only=True` shows the last computed values instead) and a few rows. A date or a number stored as text is the usual fault.
- **Clean a copy, keep the formulas.** Write a new file, change only the cells that need it, never reorder rows a formula counts on, and compare every formula with the original before you hand it over. Do not drop or invent a row: name the odd ones and let the person decide.
- **A chart is a picture and, in a workbook, a native chart** (`openpyxl.chart` or `xlsxwriter`). Labels, dates and numbers in the person's language and format (`1.250,00 €` and `gen` in Italian), units on the axis, one message per chart.
- **Look at the picture** with `workspace_view_image` before you send it: cut labels and a wrong scale show there and nowhere else.
- **Send both** with `workspace_send_to_chat`, and say in plain sentences what changed, how many cells, and what you left for the person to check. Values are recomputed when they open the file: say so if you did not recompute them.

## Files cross by path, never through the conversation

A file travels as a path in the workspace, and the bytes never pass through you or the chat.

- **Into the workspace:** a file the owner attached to the conversation is not in your folder yet: its `file_id` is written under their message, and `workspace_save_attachment { file_id, path?, overwrite? }` saves it into your folder byte for byte. Only a file of this conversation is found. A file the browser downloaded is already a file in a folder, and a Google attachment link goes in with `workspace_import`.
- **Out to Drive:** `create_drive_file` takes `base64_content` as `{ "workspace_path": "<path in your folder>" }`. The head reads the file from your folder, puts in the bytes, their checksum and the file's type (give `content_mime_type` only to override it), and the Drive file is byte for byte the workspace file. The tool's own description says which of its arguments take a path: only an argument whose description mentions `workspace_path` does, and only for the tools the installation has set up. A path outside your folder, a missing file or one over 25 MB refuses the call; read the message and fix the path.
- **Out to mail or a page:** a mail's attachment takes `{ "file_id": "<id>" }` for a file of the conversation, not a workspace path. To send a workspace file by mail, save it to Drive first and send the Drive link, or use the browser. Do not paste a file's contents into a tool argument or into your reply to move it, and never read a binary file into the conversation to forward it.
- **Between voices:** each voice sees only its own folder. The owner moves a file from one folder to another on the Files page, so ask them to, instead of looking for a way around it.
- **Back to the owner:** when they want the file itself, call `workspace_send_to_chat { path }`: it shows under your answer with a download, for them only, and the bytes still do not pass through you. Say what you changed. Otherwise name the path and what it is. Do not print a long file in the reply when the path will do.

The approval for sending, sharing or publishing a file is the usual one: the card for the mail or the Drive write, not a reason to skip the card.

Whether to ask the owner before an unclear job: `skill://deciding-when-to-ask-owner`. For a question the web answers rather than a file, `skill://researching-with-an-agent`.
