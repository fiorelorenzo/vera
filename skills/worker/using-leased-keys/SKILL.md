---
name: using-leased-keys
description: Use when a command in an assignment needs a token, key or password that is not in the environment, such as pushing or pulling from a host other than the assignment's own repository, calling a cloud or registry API, or running a script that reads a variable or a file.
metadata:
  audience: worker
---

# Using a key the assignment holds a grant on

An assignment is given no key in its environment. The keys its person granted it are leased, one command at a time, by `vera-lease`: it asks the assignment's own channel for a short lease, hands the value to one tool and gives the lease back. Never ask the owner to paste a key, never write one into a file you keep, never put one on a command line.

Start with `vera-lease list`: it names the keys this assignment may use. A key that is not listed is not granted; say so in your report rather than looking for it elsewhere.

| The tool wants | Use |
| --- | --- |
| a variable | `vera-lease env <key> -- <command>` (`linear-vortex` becomes `LINEAR_VORTEX`; `--as NAME` picks the name; a key that is a whole `.env` sets its own lines) |
| a file | `vera-lease file <key> <path> -- <command>`: the file is private to you and removed when the command ends |
| git over https | `git config credential.helper '!vera-lease git-credential --host <host> <key>'`, optionally `--username <user>`; it answers only for that host |
| an AWS profile | `credential_process = vera-lease aws-credential-process <key>` in the profile |
| a registry | `vera-lease docker-login <registry> <key> --username <user>`, then `docker pull` as usual |
| the value in a script | `$(vera-lease get <key>)`; it refuses a terminal, so a value is never left in a transcript |

A key can ask first: `vera-lease` then waits, up to ten minutes, while the person answers in the task panel (allow once, allow for 30 days on that host or repository, or deny). Say which host a command is for with `--host <name>` so a standing yes can be tied to it; git and Docker say it by themselves. A "did not allow" is an answer: report that the key was refused and do not look for it elsewhere or ask again in a loop.

A key that `vera-lease list` says is **added by the egress proxy** for some hosts is not leased to you at all: your requests to those hosts get it from the proxy, so call the API as you would without a key (plain `curl https://<host>/...`, your tool's own client) and never write the key or an `Authorization` header for it. If such a call is refused with "no longer lent", the key was taken from this assignment: stop and report; asking again will not help. A tool that ignores `HTTPS_PROXY` or brings its own certificates cannot reach those hosts, and that is by design: use one that reads them.

The assignment's own repository needs none of this: pushing to it and `gh` already work, and the pull request is opened with the `open_pull_request` tool.

If `vera-lease` says the key was refused, the assignment has ended or its channel is gone: stop, commit what you have and report. If it says the broker does not answer, wait a minute and try once more before reporting. Do not try to read the key some other way.
