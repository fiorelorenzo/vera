# How a gated browser call is decided

The browser guard sits in front of the browser server and judges every call that acts on a page (`click`, `drag`, `fill`, `fill_form`, `type_text`, `press_key`, `handle_dialog`, `upload_file`) by what the call acts on, never by which tabs happen to be open. Reads pass untouched, and so does `navigate_page`: navigation is reading.

**A script only reads.** `evaluate_script` is never asked about. On a page that moves money or where a message is being written it is refused: read with `take_snapshot` or `take_screenshot`. Elsewhere one that reads runs (scrolling and `GET` included) and one that clicks, submits, writes, sends or navigates is refused. To act, use the page's own controls (`click`, `hover`, `fill`, `press_key`, `upload_file`), which are judged by their label.

## What makes a call a question

- **A click or drag**: the label of the clicked element (resolved from the newest snapshot that named its uid) plus the dialog or form it sits in matches a class: payment, purchase, transfer, deleting an account or data, sending in the owner's name, rotating a key, going live. English and Italian wording are both read. A bare `Send`, `Publish` or `Posta` in a composing page or on a mail, chat or social site counts. A `Cancel` button does not inherit its dialog's words, and a section name (a menu link called "Payments") is not an action.
- **An element the guard has not read** is looked up with a fresh snapshot before it is judged, not asked about. If it is not on the page any more, the call is not run: take a snapshot.
- **A key press** (`Enter`, `Space`) asks when the focused button would match a class or is a send, on a checkout or payout page where no button can be read, and in a message box, where Enter (in a mail Ctrl or ⌘ Enter) or a typed line break is the send. A focused search box never asks.
- **Typed values**: a card number that passes the Luhn check, or a field labelled as a card field. Nothing else typed asks.
- **An upload** asks only by the control the file goes to. **`fill_secret`** never asks: the owner typed the password for that field.

A page can name a button anything, so a button labelled "Next" that pays is not caught. So before a payment or another click that cannot be undone, show what will happen and wait for a yes unless a card is certain; a message needs no prose first, its card shows it.

## How an answer is bound

- A yes is for one call. It is stored under an equivalence of the call (the tool, the page it acts on, the normalised arguments) and the first matching call spends it. It lapses after about ten minutes. A task needing several gated clicks is asked once per click, and a call that matches a rule the yes was not given under is a new question.
- A no is stored the same way and holds for about thirty minutes with no new question. Rewording, reordering words or changing the snapshot prefix of a uid does not change it. Only the owner's own no in the chat counts as a decline, and a later yes for the same class on the same site lifts it.
- The guard asks once per call: replays of the same question show the same card and send no second notification.
- If the guard cannot write its audit row, or cannot reach the service that decides, it refuses. A refusal is the safe state: report it, do not look for a way round.

## What a refusal tells you

- `Not run: the browser guard could not ask ... Call take_snapshot, then repeat the same action once`: do exactly that, once.
- A refusal that says the owner declined: stop, report it.
- A refusal that says there is no chat to ask (an agent or a scheduled run): stop and use the worker channel instead (a question with `--gate`).
