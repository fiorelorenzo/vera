# Add a computer or a server

One command, on the computer itself. It opens no port: the runner connects to the server. Until there are releases, build the program first with `cargo build --release -p vera-runner` and copy `target/release/vera-runner` where you like.

```sh
vera-runner join https://vera.example.com
```

It downloads the one omp the product runs into a folder of its own, shows a code, and waits for its person to type it in Vera on a device where they are signed in. Then it installs itself as a service of that user, not of the system: a launchd agent on macOS, a `systemd --user` unit on Linux (it asks to stay when you are signed out, and says how an administrator grants it when the system refuses). Where there is no systemd it refuses; `--no-service` connects without one, and `vera-runner work` runs it. Windows is not supported yet. On Linux commands are isolated with `bubblewrap`; where it is missing, or Ubuntu's AppArmor stops it, the runner says so and what to do, and asks before each command.

Type the code in the app, in Settings, Devices. The app shows what the computer says about itself and asks before it lets it in.

Agents work in a new folder, `~/Vera`, and in no other of your files. `vera-runner folders work <folder>` moves where they work, `folders add <folder>` lets them read one more, `folders remove <folder>` takes one back at once: work that used it is cut and goes on without it. No folder of the system, of programs or of their settings is given (the dot folders of your home, `Library`, `bin` and `Applications` among them; the cloud drives under `Library` and the disks under `/run/media` are given), nor one holding something your computer starts by itself. A folder agents read must hold no socket or pipe, and so must the one they work in unless it is a git repository, which they work on through a copy. Joining another server starts again from `~/Vera`. `status`, `stop`, `start` and `install` look after the service (what it says is in `journalctl --user -u vera-runner` on Linux, and in `log/runner.log` of its data folder on macOS); `remove` takes away the service, the runner's data, its token and its record on the server, and leaves your folders. A computer removed in Vera stops by itself. Until the account service gives models, `join --model <provider/model>` and `--models <models.yml>` name them.

## Updates of the runner

A server says which runner it wants with `VERA_RUNNER_VERSION` and `VERA_RUNNER_DOWNLOADS`. A runner moves only to a newer version, at a moment when no agent is working, after trying it: one that does not reach the server within a minute is left and the old one goes on. The one before is kept until the new one has run for an hour with work done, and comes back if the new one crashes three times before it has stayed connected a few minutes. A folder or a models file that is not there is waited for, not a crash. The releases are at `<VERA_RUNNER_DOWNLOADS>/app-v<version>/`, each `vera-runner-<linux|darwin>-<x64|arm64>` with a `.minisig` of [minisign](https://jedisct1.github.io/minisign/) beside it whose trusted comment is `app-v<version> <file name>`:

```sh
minisign -S -H -s runner.key -m vera-runner-linux-x64 -t "app-v0.2.0 vera-runner-linux-x64"
```

A released runner is built with `VERA_RUNNER_VERSION` and with the public key in `VERA_RUNNER_PUBLIC_KEY`, and does not build with the key alone; one built without a key never updates itself. The address of the releases carries no query, and is on the server's own machine only when the server is.

A server sets the variables for this as listed in [run a server](run-a-server.md).
