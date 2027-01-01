# vera-line

Vera from a command line, for whoever develops it and sees no screen, such as a coding agent working over SSH. It is one more device of a person: they let it in by signing in once, find it among their devices and sign it out when they like. It stands on `vera-device` as the app does, with no route and no right of its own.

It is a binary of its own crate, not published, and goes into no release: the app does not bundle it and the runner's releases do not carry it. A separate crate, and not an example of `vera-device`, so that the server's tests can run it as a program.

```sh
cargo build -p vera-line          # target/debug/vera-line
```

## Sign in, once

```sh
vera-line sign-in https://vera.example.com
```

It opens the address in the browser, and prints it for when it cannot. With a server for development on the same machine (`localhost`, started with `VERA_DEVELOPMENT_SIGN_IN=true`, which an install on a Mac gets from `pnpm mac update --development-sign-in` and gives up with `--no-development-sign-in`) that is all: the command waits, the page says that a program asks and not the app, the person signs in, and the page brings the answer back by itself over a loopback port (RFC 8252). The switch is off unless set, since with it any program of that machine can ask the same. With any other server the person signs in there, then copies the address of the button that opens Vera (`com.letsrebase.vera://signin?code=…`, right click or long press) and gives it back within five minutes:

```sh
vera-line sign-in https://vera.example.com --link 'com.letsrebase.vera://signin?code=…'
```

It is listed among their devices as a program called `Agente di sviluppo` (`--name` changes it). It marks the title of each conversation it starts with `[dev]` (`--mark`, or `settings --mark`); a chat has no title, so no mark.

The session is kept in the system's keychain, under "Vera" with `com.letsrebase.vera.line` before the name of each item, never in the app's place. Where there is no keychain to open, as over SSH, it goes in `secrets.json`, a file only its user reads (mode 0600), and once that file is there it is the one used. Settings and the encrypted copy are beside it: `~/Library/Application Support/com.letsrebase.vera.line` on macOS, `~/.local/share/vera-line` on Linux. `VERA_LINE_HOME` names another folder, which then holds everything and touches no keychain. The app may be open on the same machine: the two are two devices.

## Use

Add `--json` to any command.

```sh
vera-line agents                                  # agents, computers, the folders they share
vera-line list                                    # conversations, with what waits for an answer
vera-line new Elia "The catalogue" --mode ask     # prints the id; --folder <shared folder> to work there
vera-line say <id> "Put the prices in the table"     # --after: once the work in hand is done
vera-line chat Elia                               # the id of the chat with an agent, started if there is none
vera-line follow <id>                             # until the turn ends or something waits
vera-line answer <id> <request>                   # shows all a yes would cover
vera-line answer <id> <request> allow             # or deny
vera-line answer <id> <request> --choose Friday   # a question: --choose, --write, or dismiss
vera-line read <id>                               # the last turn; --whole, or --since <number>
vera-line stop <id>
vera-line mode <id> yolo                          # auto, yolo, ask
vera-line settings                                # what new conversations take; --mode, --model, --mark
vera-line sign-out
```

`follow` writes one line for each thing that happened, then `-- done`, `-- waits`, `-- stopped`, or why it gave up. The number that starts a line of work is what `--since` takes. With `--json` each line is `{"message":…}` or `{"work":…}`, as the app holds them, and the last is `{"end":…,"waiting":[…]}`. One `follow` at a time: other commands work beside it.

|Exit|Meaning|
|---|---|
|0|Ended, or done|
|1|Failed: the turn, or the command|
|2|The command was not understood|
|3|Waits for an answer|
|4|No line: to the server, or to a computer that can take the words|
|5|Signed out, or never signed in|

Reading here marks nothing as seen: what the person has not looked at stays new on their devices.
