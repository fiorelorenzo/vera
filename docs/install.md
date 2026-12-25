# Installing and operating Vera

A fresh server needs Docker and nothing else. One command asks for the domain, sets up TLS (a proxy with a public certificate, a proxy with its own authority, or a Cloudflare tunnel), builds the head, creates the first admin and starts every service of the product as a container. What is left is done from the head's Settings area ([servers/settings.md](servers/settings.md)).

```sh
# on the server, as a user who may use Docker
ANTHROPIC_API_KEY=sk-ant-... ./deploy/install/install.sh --registry ghcr.io/<owner> --release <version> \
    --domain vera.example.com --admin-email you@example.com
```

Runbooks for a particular place, step by step, each saying what has been tried there: [an AWS EC2 host](install-aws.md), [an Azure VM](install-azure.md) and [a server of your own](install-own-server.md) (an internal certificate authority, a proxy of yours, no registry, local models).

`deploy/install/install.sh` is the only part that runs on the host. It gets the product images (pulled from a registry, or built from a checkout), gives the install root to the user the services run as (uid 1000) and starts the installer, `veractl install`, in a container of its own with the Docker socket and the root mounted at the paths they have on the host. Run it from a clone of this repository or from wherever you downloaded it.

## What you need

- A Linux machine with a Docker engine (the socket at `/var/run/docker.sock`, the engine on this machine; a `DOCKER_HOST` is refused) and a user that may use it. Docker Compose does not have to be installed: the installer's image carries the plugin.
- Memory: 4 GB is enough for the head, its database and the services of the `minimal` preset. A browser and a sandbox run each want about 2 GB more while they run. Memory (Hindsight, in `standard` and `full`) holds up to 3 GB of RAM for its own database and embedding model (about 1 GB of it after a start), so a machine that runs it wants 8 GB.
- For `acme` (the default): the name in `--domain` resolves to this machine and ports 80 and 443 reach it from the internet. For `internal`: a name your clients resolve and a CA file you install on them. For `tunnel`: a Cloudflare tunnel token, and no inbound port at all.
- The product images, from one of three places:
  - **a registry** (`--registry <prefix>` or `VERA_REGISTRY`), either a published release (`--release <version>`) or the `vera-services` image by tag (`--version`, default `latest`) with the head's base image named by `--head-image`;
  - **a checkout** (`--source <dir>`): the installer builds `vera-services` from it, and the head's base image comes from `node deploy/fork/base-image.mjs`, which builds it from `apps/librechat`;
  - **the machine itself**: with neither a registry nor `--source`, the images must already be on the machine (`docker load`, for [a host with no internet](#a-host-with-no-internet)).
- A model: an Anthropic API key, and optionally the address of an endpoint that speaks the Anthropic Messages API in front of it; or Amazon Bedrock with the host's instance role; or an OpenAI-compatible endpoint (`--provider`, below). Other providers, and each person's own Claude or ChatGPT plan, are added from Settings afterwards ([Model access](#model-access)).

**Preflight.** Before it pulls or builds anything the installer reports the host and warns, never refuses: the architecture the engine reports (the images are published for amd64 and arm64), its memory against the features the install will run (about 4 GiB for the head, its database and `minimal`, 8 with memory, 2 more for a browser and 2 for sandbox runs, so 12 for `full`; a host that reports at least 90% of that is the size meant), the disk free under `--root` (5 GiB to start) and where Docker keeps its images and volumes (about 14 GiB for `minimal`, 21 with memory, 27 for `full`, from the images' sizes at a release plus a margin; `install.sh` reads that one on the host), and whether the registry, each model endpoint of the tenant and `huggingface.co` (the embedding model, with memory) answer. A host that reports less, or that cannot reach one of them, gets a line starting `preflight warning:` naming what depends on it, and the same lines come again in the summary the installer ends with. The estimates are guidance, not measured limits: a trial on a smaller host is a choice the installer leaves to you.

**Firewall.** Only 80 and 443 have to be open to the outside, and only for `acme` and `internal`. No other port is published: every service listens on `127.0.0.1` (the Compose project shares the machine's network namespace, which is how they find each other), and the one container that binds a wide address is the proxy. A host firewall such as `ufw` needs no rule for the install: its default drops every packet a container sends to an address of the host, so no service relies on one. What a container reaches is a directory of Unix sockets, which a firewall never sees (`<root>/run/sockets/`), and Hindsight's model relay, a neighbour on its own bridge. `veractl doctor` proves each of those paths from inside a container. A bridge container can reach whatever the host's bridge gateway routes to, a cloud provider's metadata address included; where that matters, block it at the host firewall (`iptables -I DOCKER-USER -d 169.254.169.254 -j DROP`: the rule sees what a bridge container forwards, not the services on the host's network, the head included, so an instance role the head uses stays its own) or require IMDSv2 and set the instance's metadata hop limit to 1. With memory on, `veractl doctor` asks from inside Hindsight's container, which is on a bridge (`metadata address from a bridge container`). It passes when nothing answers (the firewall line, or no metadata service at all) and when the address refuses a request with no token (401) and gives no token either (IMDSv2 with a hop limit of 1); otherwise it warns with this line.

## The command

The installer asks for what the command line left out. Everything it asks it also takes as an option, and `--yes` makes it never ask.

| Option | Meaning | Default |
| --- | --- | --- |
| `--domain` | the hostname the head is served on | asked |
| `--ingress` | `acme`, `internal`, `tunnel`, `private` or `none` | `acme` |
| `--listen-address` | the address to listen on: one private one with `private`; with `acme` optional, one address or an IPv4 and an IPv6 (repeatable) ([below](#listening-on-named-addresses)) | `acme`: every address |
| `--listen-port`, `--trusted-proxy` | with `--ingress private`: the port on that address, and the load balancer's ranges (repeatable) | port 80 |
| `--acme-email` | contact of the certificate account | none |
| `--apps-host` | the second name MCP Apps views are served from; with `private` or `none`, passing it says you serve it ([below](#the-name-mcp-apps-are-served-from)) | `apps.<domain>` |
| `--tunnel-token-file` | file with the Cloudflare tunnel token (`tunnel`) | `$TUNNEL_TOKEN` |
| `--anthropic-api-key-file` | file with the API key | `$ANTHROPIC_API_KEY` |
| `--anthropic-base-url` | an Anthropic-compatible endpoint in front of the key (a proxy, a test double); it becomes the provider's `baseURL` | none |
| `--provider` | what the models run on: `anthropic`, `bedrock` or `openai-compatible` (others are added from Settings, [Model access](#model-access)) | `anthropic` |
| `--region`, `--residency` | with `--provider bedrock`: the region called, with the host's instance role; `eu` keeps prompts in the EU (the models are then `eu.` inference profiles) | none |
| `--base-url`, `--model-api-key-file` | with `--provider openai-compatible`: the endpoint's address, and its key (any text if it asks for none) | `$MODEL_API_KEY` |
| `--max-context-tokens`, `--max-output-tokens` | what the models take and write at most | 200000 and 32000; 128000 and 16000 on `openai-compatible` |
| `--features` | `minimal`, `standard` or `full` (below) | `standard` |
| `--no-memory` | the chosen preset with memory off: no Hindsight and no memory gate | |
| `--browser-host` | a host the chat voice's browser may reach (repeatable; `full`) | none |
| `--admin-email`, `--admin-name` | the first admin | asked |
| `--admin-password-file` | file with the admin's password | `$VERA_ADMIN_PASSWORD`, else generated and printed once |
| `--auth` | `email` (people get a link from an administrator) or `oidc` (company sign-in, [sign-in.md](sign-in.md)) | `email` |
| `--oidc-provider`, `--oidc-issuer`, `--oidc-tenant-id` | with `--auth oidc`: `google`, `entra` or `generic`; a generic provider's https address; the Microsoft Entra directory id | none |
| `--allowed-domain` | with `--auth oidc`: an email domain whose accounts may sign in (repeatable, at least one; the first admin's domain must be one) | none |
| `--oidc-client-id-file`, `--oidc-client-secret-file` | with `--auth oidc`: the OAuth client made at the provider | `$OIDC_CLIENT_ID`, `$OIDC_CLIENT_SECRET`, else left to Settings |
| `--oidc-label` | with `--auth oidc`: the sign-in button's text | "Sign in with Google" and the like, in the head's language |
| `--chat-model`, `--titles-model` | the model ids the head offers (what the provider serves); the second is for titles and memory | `claude-opus-5`, `claude-sonnet-5`; on another provider `--chat-model` is required and the second is the same model |
| `--id`, `--persona`, `--locale` | tenant id, Vera's name, the head's language | `vera`, `Vera`, `en-US` |
| `--head-image` | the head's base image | `$VERA_HEAD_IMAGE` |
| `--root` | where the machine keeps its files | `/srv/vera` |
| `--skip-up` | write and render everything, start nothing (a later run without it starts everything and makes the first admin) | |
| `--dry-run` | print the steps, change nothing | |

The options of `install.sh` itself go first: `--root`, `--registry`, `--version`, `--release`, `--source`, `--head-image`. The first option it does not know starts the installer's arguments.

**Starting on Bedrock or on a compatible endpoint.** Before anything is written the installer asks each of the two models for an answer; a wrong region, address, key or model id stops it with a sentence. With memory on, the address has to be one a container on a bridge reaches (not `127.0.0.1`), and on Bedrock the second model has to be an Anthropic one.

**A secret is never an argument.** A file that holds one is read by uid 1000 inside the installer's container: a 0600 file of an operator with another uid cannot be read, so give it to that uid (`sudo chown 1000 <file>`) or pass the value in the environment. A folder a key file is made in (`--new-key-file`) has to be writable by uid 1000 too (`sudo install -d -o 1000 -g 1000 <dir>`). The model key, the tunnel token, the admin's password and the OAuth client's id and secret come from a file, from the environment (passed to the installer by name, so the value is on no command line) or from a prompt that does not echo. No flag takes one.

The presets are a starting point for the Settings area:

| Preset | Runs beside the head |
| --- | --- |
| `minimal` | web search and page reading |
| `standard` | the question channel (`escalation`), push to the phone, pages, artifacts, watches, notices of scheduled chats, the Settings area, the installation's self-check, and memory: Hindsight with each person's archive and the group's |
| `full` | `standard` plus the browser (a Chrome in a container, allowed to reach only the hosts you list), the browser panel, the budget guard and the workspace (a file area per person, a folder per voice) |

Skills (the learning loop pushes to a git repository of your own) are left to Settings in every preset.

### What the installer does, in order

1. Makes the directories under the root and copies into `<root>/product` the parts of the product the Compose project mounts from the host: the compose file, the browser guard and the product skills.
2. Writes `install.env` (the image names, the Docker group; absolute paths only), then runs the preflight above and logs what it found.
3. Writes the tenant: `tenant.yaml`, prompts, legal stubs and a mark, from the answers, as a git repository of its own (the Settings area commits every change to it). **The legal pages say nothing about your data practices: replace them before other people use the head.**
4. Makes every credential: the head's keys, a bearer for every service, the Web Push key pair, the browser containers' master secret. They are 0600 files in a 0700 directory, never overwritten and never printed. A credential you did not provide (the model key, say) is a marker the head renders with and the installer reports.
5. Builds the head's image: the tenant's brand stamped on the base image (`deploy/overlay/build.mjs`, [overlay.md](overlay.md)).
6. Builds, or pulls, the browser image when the tenant has a browser.
7. Renders and starts the head and its database alone.
8. Creates the first admin with the head's own `create-user` script (the password on stdin) and proves it signs in as an `ADMIN` through the HTTP API a browser uses. The admin's id becomes the user the services post to. With `--auth oidc` there is no password admin: the installer makes the syncs' own account instead and the owner signs in through the provider, then `veractl auth bind-owner` binds them ([sign-in.md](sign-in.md)).
9. With memory: starts Hindsight and the memory gate, waits for Hindsight's first start (minutes: it migrates its database and downloads its embedding model, 118 MB from huggingface.co, once, into its volume, unless `--embedding-model` brought it ([A host with no internet](#a-host-with-no-internet))) and makes the installation's two archives.
10. Runs `veractl up`: render again, `docker compose up -d` for every service the features enable, agent sync, restart the head, the head's roles converged onto the tenant file (`sync-roles.mjs --write`, which an update runs too, through its next head: step 7 of "Updating"), `doctor`. It fails if `doctor` does. The door (`head-switch`) is brought up by itself, as a render from Settings does too: made when missing, never recreated unless its own configuration changed. Compose also recreates a container whose recorded image digest differs from the one the Compose that runs now computes, and the Settings service runs the services image's Compose, not the host's that made the door; that recreate would stop 3080 and the Settings guard refuses it.

It is idempotent. A second run keeps the tenant, every credential and the admin, and brings the project to what `tenant.yaml` says. It builds the head again when `--head-image` names another base than the one the head was built on, and fills in a credential left as a marker once it is given a value. If the first admin already exists, the run says so and leaves the account as it is. To move to a new product version use `install.sh update` ([Updating](#updating-rolling-back-and-the-version)), which keeps the head answering.

### Where things are

```
/srv/vera/
  product/              the files the Compose project mounts from the host (replaced at each install)
  admin/                HOME of the installer and the Settings service: the administrator's side
    .config/vera/
      install.env       the box's install settings (images by digest, the Docker group)
      tenants/          a git repository; tenants/<id>/ is the tenant (tenant.yaml, prompts, brand)
      credentials/<id>/ every credential, 0600
      vault.key, vault-keys/, identity/, audit/, librechat-vapid.json   keys
    .local/state/vera/<id>/   what `render` writes: librechat.yaml, secrets.env, compose.env, image, caddy/,
                              svc/<service>/ (each service's own copy of its credentials), update/, data/ (the head's data)
  home/                 HOME of every other service: working state only
    .local/state/       run records, the gate store, handoffs, receipts
  run/sockets/          the directories of Unix sockets between services and sandbox runs
```

The head's uploads, pictures and avatars are on the host (`data/uploads`, `data/images`); what keeping them in an S3 bucket does, measured, is in [docs/servers/file-storage.md](servers/file-storage.md).

Everything stateful is in the root and in the engine's volumes. `veractl backup` writes all of it as one encrypted file; copying two directories is not a backup (it leaves out the volumes, the database's consistency and the meaning of the vault key). The volumes `openwa-data` and `telegram-data` hold WhatsApp and Telegram logins (a backup carries them, copied while their containers run, when the tenant hosts those servers), and `data/gws-accounts/` holds Google sign-ins: keep any copy of them as private as a credential.

### Changing the tenant file by hand

Most of it is changed from Settings. For what Settings does not offer, edit the file and run the installer again (without `--skip-up`): it keeps the tenant and brings the installation to what the file says. On an installation that is running, **name the release that runs now** (`--release` or `--version` and `--head-image`, as `./deploy/install/install.sh version` says), never the older one of the first install: the installer refuses an older version, which would put old images back over data a newer release has migrated, and points at `rollback`. Take a [backup](#backup-and-restore) first. On the host, for the default `--root` and `--id`:

```sh
sudo -u '#1000' env HOME=/tmp "${EDITOR:-vi}" /srv/vera/admin/.config/vera/tenants/vera/tenant.yaml
sudo -u '#1000' env HOME=/tmp git -C /srv/vera/admin/.config/vera/tenants -c user.name=operator -c user.email=operator@example.com commit -am "tenant: edited by hand"
```

The commit puts the change in the history Settings shows. A credential the file names is a file under `/srv/vera/admin/.config/vera/credentials/vera/`, owned by uid 1000, mode 0600.

## Installing a published release

A release is a version and a set of images pinned by digest (an older manifest that also names `vera-worker`, the coding agents' image, still parses; no release made now builds, pulls or attests it; its manifest still carries a `worker` label, a placeholder holding the services digest, so installations that require the label can read it): the head (`vera-librechat`), `vera-services`, `vera-browser`, the two a Vera Code run executes in on a paired machine (`vera-runner` and `vera-runner-chrome`, which only those machines pull; docs/servers/run-container.md), and the two images sandbox runs execute in: `vera-sandbox` (Python 3 with uv, pandas, numpy, requests, openpyxl, matplotlib, xlsxwriter, xlrd, python-docx, pillow, pypdf and pdfplumber; Node 26 with npm and pnpm; a compiler toolchain, git, curl, jq, sqlite3, pandoc, ffmpeg, poppler and fonts, with the pip, uv and npm caches under the person's home) and `vera-sandbox-chrome` (the same with headless Chrome). `<registry>/vera-release:<version>` is a small image of labels that names each image by digest (`com.vera.release.version`, `.head`, `.services`, `.worker`, `.browser`, `.sandbox`, `.sandbox-chrome`, and optionally `.from`). `sandbox.chrome: true` in the tenant file selects the Chrome variant, which an update then pulls; `sandbox.image` replaces the release's image with an administrator's own. `veractl doctor` has a `sandbox-image` row that names the image that runs. It exists only once its images do.

```sh
./deploy/install/install.sh --registry ghcr.io/<owner> --release 1.4.0 --domain vera.example.com --admin-email you@example.com
```

`install.sh` reads the labels with `docker inspect`, pulls each image by digest and refuses one that is not pinned by digest. The installation then records the version it runs, which is what `update` starts from. An installation made without `--release` (from a checkout, or by tag) has no version: `version` says so, and any release is newer than none.

**Publishing.** `.github/workflows/release.yml` publishes a release when a `v*` tag is pushed. A maintainer approves it (the build jobs run in the `release` environment), then each image is built natively per architecture (amd64 and arm64), merged into one multi-arch index, given build provenance and pushed to `ghcr.io/<owner>/vera-*` with the workflow's own `GITHUB_TOKEN`. The release manifest image and a GitHub Release come last. A manual run with `dry_run: true` builds both architectures without pushing. Every release is multi-arch (amd64 and arm64), and the install proof runs on either: `gh workflow run nightly.yml -f lanes=install -f release=<version> -f arch=arm64` installs the published release from the registry on a native arm64 runner (`arch=both` runs both) and runs doctor, sign-in and a chat turn. A published version is never moved: the workflow refuses a version that already exists. The manifest is built by `node deploy/install/release.mjs publish --registry <prefix> --version <v> --head <image> --services <image> [--browser <image>] [--sandbox <image>] [--sandbox-chrome <image>] [--from <version>]`, which pushes each image, reads its digest from the registry's own answer and pushes the manifest last. If you run your own fork, its releases are published to your own registry the same way.

**A private registry** needs a pull token on the server. Create a personal access token (classic) with the `read:packages` scope and no other (a fine-grained token cannot read GitHub Packages), and give `install.sh` two variables, never arguments:

```sh
VERA_REGISTRY_USER=<github login> VERA_REGISTRY_TOKEN="$(cat ~/pull-token)" \
  ./deploy/install/install.sh --registry ghcr.io/<owner> --release 1.4.0 --domain vera.example.com --admin-email you@example.com
```

`install.sh` logs in with the token on stdin into a temporary Docker config directory, hands that directory read-only to the installer so it can pull the head and browser images too, and removes it when it ends; nothing is written to your own `~/.docker`. The installer keeps the pair as the credential `registry-login` (0600, readable only by the installer and the Settings service) so that `veractl update` and the Settings area can pull the next release without being given it again. A token that expires stops the next update at its pull, before anything runs: give a new one to `install.sh update` and it replaces the old.

## A host with no internet

The host needs the images and, with memory, one file set nothing else can bring it: Hindsight's embedding model, which it otherwise downloads from huggingface.co on its first start.

1. On a machine with internet, save the images of the release (`docker save`) and download the model's files:

   ```sh
   rev=614241f622f53c4eeff9890bdc4f31cfecc418b3
   for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json sentencepiece.bpe.model onnx/model_qint8_avx512_vnni.onnx; do
     curl -fL --create-dirs -o "e5/$f" "https://huggingface.co/intfloat/multilingual-e5-small/resolve/$rev/$f"
   done
   ```

2. Carry both to the host and `docker load` the images. The compose file names Caddy and Hindsight by tag and digest: save each **by its tag** (`docker tag <name>@sha256:... <name>:<tag>` first when you pulled it by digest), and load it into Docker's containerd image store (the default of a new Docker 29 engine), which is what keeps the digest across `docker load`. Besides `vera-services` and the head's base you need the images `compose.yml` names for what you turn on (MongoDB, Caddy, Hindsight) and `vera-browser` for a browser. Sandbox runs (`--features full`) need the sandbox image under `vera-sandbox:<the tag of vera-services>` (`docker tag <the release's vera-sandbox>@sha256:... vera-sandbox:<tag>`); the installer stops before writing anything, naming the head, browser or sandbox image that is not loaded and, on a host that reaches no internet, MongoDB's, Caddy's, Hindsight's or the search engine's.
3. Install with no registry and name the directory: `./install.sh --embedding-model ./e5 ...`.

The installer checks every file against the checksum the release pins and stops before writing anything if one is missing or different. It copies them into Hindsight's volume and renders `HF_HUB_OFFLINE`, so Hindsight reads them and asks no network. The model is the one a connected installation downloads, so a backup moves between the two with nothing re-embedded. A restore keeps the volume's model. A release that moves the embedding model cannot fetch the new one here: its update stops at the re-embed, and the running release stays.

With the images loaded and no internet, the installer writes the web search server with no healthcheck, which would read a public page.

The models that answer the chat and write memories are still called over the network: give the installation an endpoint it can reach (`--anthropic-base-url`, or a provider added in Settings).
### A client's own registry, such as ECR

A client that pulls only from its own registry gets a copy of each release, with every image at the digest that was published:

```sh
node deploy/install/release.mjs mirror --registry ghcr.io/<owner> --to <account>.dkr.ecr.<region>.amazonaws.com/vera --version 1.4.0
```

It runs from a checkout on a machine with `docker` logged in to both registries, copies registry to registry (`docker buildx imagetools`), checks that each copy has the release's digest, and publishes `vera-release:1.4.0` naming the copies. ECR makes no repository on a push: create `<path>/vera-release`, `<path>/librechat`, `<path>/vera-services`, `<path>/vera-browser`, `<path>/vera-sandbox`, `<path>/vera-sandbox-chrome` and, when the release names them, `<path>/vera-runner`, `<path>/vera-runner-chrome` and `<path>/vera-worker` first.

An ECR token lasts 12 hours, so on an ECR registry `update`, `version --check` and Settings ask for a new one at each pull, with the EC2 instance role of the host (IMDSv2, `ecr:GetAuthorizationToken` and the read actions `ecr:BatchGetImage`, `ecr:GetDownloadUrlForLayer`, `ecr:ListImages` on those repositories). Nothing is configured: the registry's address says it is ECR. The first install still logs in with a token, since `install.sh` pulls before any of the product is on the host:

```sh
VERA_REGISTRY_USER=AWS VERA_REGISTRY_TOKEN="$(aws ecr get-login-password --region <region>)" \
  ./deploy/install/install.sh --registry <account>.dkr.ecr.<region>.amazonaws.com/vera --release 1.4.0 ...
```

An installation made before this release runs its first update with the old code and the stored, ended token: give that one update `VERA_REGISTRY_USER=AWS` and a fresh `VERA_REGISTRY_TOKEN`. A login given in the environment still wins over the role, and a host with no role keeps to the login it was given. Other registries keep the stored login: no credential helper is run.

## Public access

| `deploy.ingress.kind` | What runs | What you do |
| --- | --- | --- |
| `acme` | `proxy` (Caddy) asks Let's Encrypt for `domain` and `apps.<domain>` | point both names at the machine; open 80 and 443 |
| `internal` | `proxy` signs a certificate with its own authority | install its CA on the clients: `docker cp vera-proxy:/data/caddy/pki/authorities/local/root.crt .` |
| `tunnel` | `tunnel` (cloudflared) dials out | create the tunnel and give the installer its token; see below |
| `private` | `proxy` answers plain HTTP on one private address | put a load balancer with the certificate in front; see below |
| `none` | nothing | the head is on `127.0.0.1:3080`; bring your own proxy |

Behind a load balancer, such as an ALB with an ACM certificate. It is for a balancer, or another reverse proxy of yours, that holds the certificate, not for people's devices to reach directly: list its addresses and nobody else's, since whoever is in a listed range can claim any client address.

```yaml
deploy:
  ingress:
    kind: private
    address: 10.0.1.5            # this machine's private address; never a public one, never 0.0.0.0
    port: 80                     # optional
    trustedProxies: [10.0.0.0/24, 10.0.2.0/24]   # the balancer's subnets, and nobody else's
```

The proxy listens on that address and port only; everything else of the installation stays on loopback. It answers the listed ranges (and the machine itself, which `doctor` asks from) and refuses anyone else with 403, takes the client's address from their `X-Forwarded-For` and no one else's, and keeps the security headers and the upload ceiling. The balancer must answer on `https://<domain>` and forward to that port; `/health` is its health check. The hop from the balancer to the machine is not encrypted: keep it inside the private network, and limit the security group to the balancer.

A `tunnel` runs one of two ways, and the tenant file names one:

```yaml
deploy:
  ingress:
    kind: tunnel
    tunnelTokenRef: TUNNEL_TOKEN          # remotely managed: the routes are set in Cloudflare's dashboard
```

```yaml
deploy:
  ingress:
    kind: tunnel
    tunnelCredentialsRef: TUNNEL_CREDENTIALS   # locally managed: the file `cloudflared tunnel create` wrote
    tunnelId: 2f6c1d0e-8b3a-4c57-9e41-0a7d5b6c3f18
credentials:
  TUNNEL_CREDENTIALS: cloudflared-tunnel.json
```

For a remotely managed tunnel, create the tunnel and a public hostname pointing at `http://127.0.0.1:3080`. For a locally managed one, put the credentials file at `<clients dir>/<tenant>/cloudflared-tunnel.json` (0600); `veractl render` writes the routing table itself, `<state>/tunnel/config.yml`, with one rule per hostname of the tenant (`domain`, then `domainAliases`) to the head and a 404 for any other name. The credentials are in `tunnel.env`, not in that file, and a credentials file that is not this tunnel's stops the render. A second connector for the same tunnel id shares traffic with the first, so stop an older one before this one starts.

Whichever the kind, the head is told one client address, the one the proxy in front saw, so its limits on sign-ins and messages and its bans count per client. A proxy of your own (`none`) has to add the client's address at the end of `X-Forwarded-For`. Cloudflare's proxy in front of the project's own proxy or of a balancer, without the tunnel, needs Cloudflare's address ranges listed as trusted there, or everyone behind one of its edges shares the limits.

The proxy sets security headers, an upload ceiling and long timeouts for a streamed answer, and the authorization server's fixed paths for a tenant with an `oauth-user` server (`src/install/caddy.mjs`).

### What the proxy answers

With `acme` and `internal`, port 80 redirects the installation's own names (`domain` and the Apps name) to HTTPS and closes the connection for anything else, the machine's bare address included. On 443 the proxy holds certificates for those names alone, so a handshake that asks for another name, or names none, fails. TLS 1.2 or later is required, which is Caddy's default and not a setting. The certificate authority's HTTP challenge is answered as always.

### Listening on named addresses

The proxy listens on every address of the machine. Where something else already holds port 80 or 443 on one of them (a VPN's own listener, say), that fails: name the addresses the proxy is reached at, and it binds those alone.

```yaml
deploy:
  ingress:
    kind: acme
    address: [203.0.113.5, "2001:db8::5"]   # one address, or one IPv4 and one IPv6, of this machine's interfaces
```

They are addresses of the machine's own interfaces: behind a provider's one-to-one NAT that is the private address, not the public one. Every address `domain` resolves to has to reach one of them.

### Trying a certificate authority first

While DNS and ports are still being set up, `acmeCa` asks another ACME directory, so that failed attempts do not count against Let's Encrypt's rate limits:

```yaml
deploy:
  ingress:
    kind: acme
    acmeCa: https://acme-staging-v02.api.letsencrypt.org/directory
```

Browsers do not trust a staging certificate, and `doctor` warns instead of failing while the proxy serves one. Remove the line and run `veractl up` for the real certificate.

### The name MCP Apps are served from

A view of an MCP App runs in a frame of another origin than the head's, so the installation has a second name, `apps.<domain>` (`deploy.ingress.appsHost` names another). It answers one page, `/api/mcp/sandbox`, with no cookie in either direction, and 404 for everything else. Only the head may frame it. When Apps are on, the head draws MCP App resources and opens each person's own connection to every MCP server on first use, instead of the one shared connection per server.

| Access kind | Who serves the name | What you do | Apps are on |
| --- | --- | --- | --- |
| `acme` | the proxy, with its own certificate | add the DNS record for `apps.<domain>`, as for `domain` | yes |
| `internal` | the proxy, signed by the same authority as `domain` | make the name resolve on the clients | yes |
| `private` | your balancer, forwarding to the proxy, which answers that `Host` already | add the name and its certificate to the balancer, then set `appsHost` | once `appsHost` is set |
| `none` | your proxy | serve that name over HTTPS, forward `/api/mcp/sandbox` of it and nothing else to the head, pass no `Cookie` or `Set-Cookie`, then set `appsHost` | once `appsHost` is set |
| `tunnel` | nobody | nothing | no |

A missing DNS record on `acme` costs only the Apps: the proxy gets the head's certificate and serves it as before, and keeps asking for the second one. `doctor`'s `apps` row asks for the page and warns, never fails, when the name is not served or answers something else.

## Model access

The head and the services reach models the way `models.providers` says ([tenants.md](tenants.md#models)). From the services' side every kind but `vertex` is reached directly: the services that call a model (the skills loop, research) and the memory cleanup read the same credential file the head does (and with a `baseURL` on an `anthropic` provider they call that address), a plan goes through the subscription proxy, and a `bedrock` provider is called on the Converse API, signed (Signature Version 4, no AWS library) with the short-lived credentials the secrets broker keeps for the provider's `aws` credential (no service holds the long key), or with the host's instance role when it names none.

## Memory: Hindsight inside the installation

`features.memory` starts two containers of the project together: `memory-gate`, the gate every agent reaches memory through ([servers/hindsight.md](servers/hindsight.md)), and `hindsight`.

- **The service.** The full Hindsight image (its own Postgres, and a small multilingual ONNX embedding model, `intfloat/multilingual-e5-small` int8, that it downloads once into its volume, or takes from local files ([A host with no internet](#a-host-with-no-internet)); no cross-encoder, `rrf` ranking), so the only calls it makes outside are the memory model and that one download; pinned by tag and digest in `compose.yml`. Its data, database and the downloaded model included, is the named volume `vera_hindsight-data`; `veractl backup` carries it, a copy of the credentials alone does not. It publishes no port: it sits on its own bridge (`vera-memory`, `172.30.6.0/24`) at `172.30.6.10`.
- **Its model.** Hindsight extracts what a retain keeps with a model: the tenant's memory model, `models.routing.memoryAgent`, paid with that provider's key (`anthropic`, `openai`, `google` or `openai-compatible`). `veractl render` opens the key from the vault and writes it, with Hindsight's own key, to `<state>/hindsight.env` (0600). A `vertex` memory model is refused by the render, since Hindsight cannot sign its requests, and memory then needs a model on another provider. A key still to be given in Settings does not stop Hindsight from starting: a retain says why it failed.
- **A plan as its model.** A memory model on a `subscription` provider needs `features.subscriptionProxy`. The proxy answers on the host's loopback, which Hindsight's bridge does not have, so Hindsight calls a model relay instead: the memory gate listens on a Unix socket, `<root>/run/sockets/memory/model-relay.sock`, and a small container, `hindsight-relay`, on Hindsight's bridge at `172.30.6.12` forwards port 8334 to it. The group's archive is paid by the account given to the memory role in Settings, Models and accounts ("Memory (group archive)"), and with none given a retain there fails and says so; a person's own archive is paid by their accounts, and waits while they have none.
- **Bedrock as its model.** A memory model on a `bedrock` provider (an Anthropic one: an id such as `eu.anthropic.claude-haiku-4-5-20251001-v1:0`) goes through the same relay, so memory on a Bedrock-only installation keeps its text with AWS. Hindsight still speaks Anthropic Messages, to `172.30.6.12:8334` with its own key, and the memory gate signs each call for Bedrock (InvokeModel) with the short-lived credentials the secrets broker keeps for the provider's `aws` credential, or with the instance role when the provider names none (`docs/tenants.md`, "models.providers"). `hindsight.env` holds no AWS variable and Hindsight's container is given none of the broker's files: the gate's container is the one that reads them. Changing the memory model onto Bedrock needs `veractl up` (the gate starts its relay from the memory model and its provider, and only a change of those restarts it).
- **The archives.** Before the rest of the stack comes up, the installer waits for Hindsight, then creates the owner's archive (`<id>-owner`) and the group's (`<id>-team`) with Memory Defense on in redaction mode. Another person's archive, `<id>-owner-<user key>`, is made on their first write. Re-running the installer changes none of this.
- **What a sandbox run has.** A run of `workspace_run` has no network interface. The directory `<root>/run/sockets/sandbox/` (the install makes it beside `<root>/run/sockets/memory/`, uid 1000, mode 0755, sockets 0660) holds the egress service's control socket (`control.sock`, which the workspace service asks for a person's socket) and one directory per person, `u-<id>/`, with that person's proxy socket in it (0700 and 0600); the run is bound its own person's directory read-only, and its image's entry pipes `127.0.0.1:3128` in the container to the socket. The proxy resolves names itself, reaches public addresses only, refuses the installation's own services, keeps a log and a request limit for each person and adds the keys a person's sandbox holds with `inject` (`docs/servers/workspace.md`, "Network"). It is on wherever `features.workspace` is, and `doctor` expects its container.
- **What a voice has.** The `chat` voice mounts `hindsight` (the person's archive) and `team-memory` (the group's, every write behind an approval card) and keeps their read tools and the three that write.
- **A person's own tools.** Each person connects their machines on the Connections page (Machines); the agents there (omp, Claude Code or Codex), on this machine or any other, then read and write that person's archive through the head's machine relay (`/api/machines/remote/memory`) or, on this machine, the gate at `127.0.0.1:8333`, the gate's rules included. `memory.loopbackPorts: { api, ui }` (off by default) publishes Hindsight's API and UI on the host's `127.0.0.1` for a tool that cannot be pointed at the gate; it is never on another interface.

## Browsers

With the `full` preset (or `features.browser` and a `containerBrowser` block) the chat voice has a Chrome in a hardened container of its own: its own profile volume and bearer, an internal network with no route out, and an egress sidecar that lets it reach only the hosts in `containerBrowser.voices.chat.egress`. The list is empty until you give it hosts (`--browser-host`, or Settings): **a browser that may reach nothing is the safe default, not a bug.**

The browser has a display. A person takes its screen from the head ("Take control") and signs in by hand, the same way for every browser ([servers/browser-container.md](servers/browser-container.md)). A cookie export imported in Settings is the other way to a signed-in page. A profile made in Settings (Browsers) is a Chrome of its own with its own volume, and reaches only the hosts `containerBrowser.created.egress` lists.

## Backup and restore

One command writes everything an installation holds as one encrypted file, and one command puts it back on a fresh installation:

A backup is refused while an update runs and an update while a backup does, and a restore refuses a backup whose Hindsight memory was embedded with another model than the release configures: restore a backup taken before a release changed the model under the release it was taken under, then update (`docs/servers/hindsight.md`, "Embeddings and ranking").

```sh
# on the machine, as a user who may use Docker (the same wrapper as the installer)
./deploy/install/install.sh backup --out /mnt/offsite --new-key-file ~/keys/vera.key     # the first time: makes the key
./deploy/install/install.sh backup --out /mnt/offsite --key-file ~/keys/vera.key
VERA_BACKUP_PASSPHRASE=... ./deploy/install/install.sh backup --out /mnt/offsite         # a passphrase instead of a key file

# on the new machine, after `install.sh --id <the same tenant id> --skip-up ...`
./deploy/install/install.sh restore /mnt/offsite/vera-<id>-20261101T030000Z.asbk --key-file ~/keys/vera.key
```

`install.sh backup` and `restore` run `veractl backup` and `veractl restore` in the installer's container with the root, the Docker socket, the secret file and the directory named by the flags mounted (the key file read-only, `--out` read-write: made for uid 1000 when it does not exist, otherwise it has to be writable by that user). The script's own options (`--root`, `--registry`, `--version`) go before the word `backup` or `restore`, and name the same images the installation runs.

**The secret is yours, never the copy's.** A copy is encrypted with AES-256-GCM under a key from a passphrase (scrypt) or from a key file of 32 random bytes (`--new-key-file` makes one and refuses to replace an existing file). Nothing about the secret is written next to the copy: a key file in the directory a copy goes to, or in the directory that holds the installation's own keys, is refused. A passphrase is never an argument: `--passphrase-file`, `VERA_BACKUP_PASSPHRASE`, or a prompt that does not echo. **Without the secret a copy cannot be opened and nothing can recover it**; keep it on a machine that is not this one.

**What a copy holds:**

| Part | What it is |
| --- | --- |
| the head's database | every conversation, message, account (with its password hash), agent, stored connector token and preference, by `mongodump` run inside the database's container while the head runs |
| the head's files | uploads and images (not those kept in a bucket, `storage.files`: the bucket is the operator's to protect), Google Workspace tokens, the hosted accounts' sign-ins, the subscription proxy's accounts |
| Hindsight | its memory, by `pg_dump` run inside Hindsight's container against its own Postgres while it runs (the embedding model it downloaded is not in the copy: a restored Hindsight downloads it again). Only when its container has stopped or was never started is its volume copied as files instead, which is consistent because nothing writes to it (the state is checked again just before the read, and a Hindsight that started meanwhile stops the copy); a container that is restarting or paused stops the copy with a message to try again |
| keys and credentials | the vault key and retired keys, the identity and audit keys, the push key pair, every credential file of the tenant (and the ones it takes from another directory by `path:`) |
| the tenant | its directory and its git history (the Settings area's history and undo), and the Settings state: the audit trail, the jobs, the record of browser profiles |
| browser profiles | every profile volume of the tenant's browsers, made ones included, cookies and logins with them, copied as they are |
| the workspace | every person's files, trash included (only with `features.workspace`) |
| the rest | saved artifacts, the skills working copy, push subscriptions, the agent id map, the escalation gate store the services' working state (watches, pages, scheduled-chat notices) and every project's pages |

**A bucket as the destination.** `--out s3://<bucket>/<prefix>` (and the same text in the Settings area's Backup folder) uploads the copy to a bucket, on AWS or any S3-compatible store, as a signed multipart upload: what leaves the machine is the encrypted archive, never the key, and a copy that fails halfway is never listed as one. The bucket is reached with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, else the keys of the tenant's `storage.files.credentials`, else the host's instance role (`s3:PutObject`, `GetObject`, `ListBucket`, `DeleteObject`, `AbortMultipartUpload`); The region is the one the address names (`s3://<bucket>/<prefix>?region=eu-central-1`, quoted in a shell, and written the same way in the Settings folder), else `AWS_REGION`, else that of `storage.files`, else `us-east-1`; `AWS_ENDPOINT_URL_S3` names another store. `restore s3://<bucket>/<prefix>/<file>?region=<region>` reads it back; a fresh installation has nothing of the old one, so name the region there too, and give the restore the same `AWS_*` variables (`install.sh` passes them on) or run it on a host with the role. Every part is sent with its checksum, which a bucket with Object Lock asks for. Keep it in another bucket than the files: a copy beside them is lost with them. Copies are written and pruned with the keys or role the installation also uses for its files, so whoever takes over the head could delete them: give the copies' bucket versioning or object lock, and an identity of its own where you can (Settings takes no separate keys yet). Pruning only ever removes this installation's own copies, so two installations can share a prefix. A restore checks the files' bucket at the store the copy names, whatever `AWS_ENDPOINT_URL_S3` says for reading the copy.

```sh
AWS_ENDPOINT_URL_S3=https://minio.example.com AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  ./deploy/install/install.sh backup --out s3://vera-copies/prod --key-file ~/keys/vera.key
```

With `storage.files.kind: s3` the uploads and pictures are in the installation's bucket and **not in the copy** (the `images` and `uploads` folders it carries are then nearly empty): protect the bucket with its own versioning or replication ([servers/file-storage.md](servers/file-storage.md)). The copy records which bucket that is, and a restore says what it must still hold and refuses, before anything changes, when the bucket does not answer. It does not hold the images (the product's: `install.sh` gets them), the search index (the head rebuilds it), caches, a made profile's Chrome cache, or the update history. Nor does it hold what the coding work of earlier releases left on disk (the run records and worktrees in `home/.local/state/agent-pickup`, the clones in `home/projects`, the sealed GitHub App records in `settings/github`): a copy made before this was dropped carries the first and the last, and a restore of it reads past them. `install.sh coding-data` lists what is left, writes the run records to an archive and removes all three after you confirm. The proxy's certificates are carried, so a restored `acme` ingress does not ask the certificate authority again. [architecture.md](architecture.md#what-a-backup-carries) lists what is lost for good without each part.

**While it runs**, nothing is stopped or restarted: the head, Hindsight, OpenWA, Telegram and every browser profile keep answering, and a running browser profile stays running and a stopped one stays stopped. Each part is read in the way that is as consistent as that allows, and what is not fully consistent is said here:

- **The head's database and Hindsight's** are dumped by their own servers. `pg_dump` is one snapshot of all of Hindsight's schemas; `mongodump` has no snapshot at all here: the database is a standalone `mongod`, which has no oplog for `--oplog` to replay, so each collection is read as it is while the dump goes on, and a collection can reflect writes made during its own read. A conversation written meanwhile can therefore be in one collection and not in another (a message whose conversation is missing, or the reverse). The loss is at most what was written while the dump ran, never a damaged database.
- **Files the head writes** (uploads, images, the workspace, artifacts) are copied while the head runs, so an upload made during the copy can be in the database and not on disk, or the other way round. The credentials, the tenant and the services' state are written whole by their writers (a temporary file and a rename), so a copy never holds half of one.
- **OpenWA's and Telegram's volumes and every browser profile** are plain file copies of a service that is running. A file written at the instant it is read can be torn: Chrome and OpenWA keep SQLite and LevelDB files open (a browser profile's cookies and history, OpenWA's `main.sqlite` and its Chromium profile), Telegram its session file. When tar sees a file change under it, the backup says so by name (a warning in the command's output and in `last.warnings` of the Settings area's Backup state) and still finishes: the copy is whole, but that part is not a snapshot. The risk is that a restored profile or session does not open, and that person signs in or links the device again; the rest of the copy is not affected. A Chromium lock a copy carries (`Singleton*`) does not block the restored profile: OpenWA's entrypoint removes `/app/data/sessions/*/Singleton*` on every start, and the browser container's entrypoint removes its profile's `SingletonLock`, `SingletonCookie` and `SingletonSocket` before it starts Chrome. It cannot be removed without stopping the service, which the copy no longer does: take it when nobody is using the browsers, and check a copy that matters by restoring it on a throwaway installation (`doctor` passes there when the installation came up, but a browser login or a linked device is only proved by using it).

Take a copy when nobody is in the middle of a long answer or an upload: a copy then holds what the head held at that moment, and one taken mid-answer holds the answer up to the last message that was saved.

**Restore** refuses anything but a fresh installation: the tenant id in the copy has to be the installation's (`install.sh --id <id>`), and the installation must hold no conversation, message or uploaded file, no saved artifact, no browser profile made in Settings, and no more than the two accounts the installer makes. `--force` replaces an installation that holds something. In order: the whole file is read first (a wrong passphrase or a damaged copy stops it here with nothing changed); the installation is stopped; the tenant and its history, the keys and the credentials are put back; `veractl render` runs; every directory, the database (its data directory emptied so it starts again with the restored password, then loaded with `mongorestore`), Hindsight (its volume emptied, Hindsight started so that it makes and migrates its own database and, once healthy, that database is emptied (every schema and extension) and `pg_restore` loads the memory into it; the first start downloads its embedding model again) and the volumes are restored; the head's image is built again from the restored brand; `veractl up` starts everything and runs `doctor`. Sign in with the account you had: the accounts are the copy's, not the installer's first admin. `--dry-run` reads the copy and says what it would replace; `--skip-up` stops after the files are in. A copy taken before Hindsight was dumped carries Hindsight's volume as files, and restores as before (its volume is unpacked); a copy that holds a Hindsight dump needs this release or a later one to restore, and a Hindsight of the same image as the one that made it (the copy names it; a restore onto a release that runs another one is refused before anything is stopped, as for the embedding model: install the release the copy was taken under, restore, then update, which migrates the data).

To prepare the target, run `install.sh --id <the copy's tenant id> [--features full, for a copy with browser profiles] --skip-up`: it writes and renders the installation and builds the images, and starts nothing.

**From the Settings area** the owner (`access.owner`, not just an administrator) has a Backup area: "Back up now", the folder the copies go to (any directory of the machine, written through a container that mounts it, which must be writable by uid 1000), a schedule (every day or week at a time, how many copies to keep) and the key the product holds so a scheduled copy needs nobody. The first copy makes that key (`<config home>/backup/<id>.key`, 0600) and shows it once; it is in no copy, a copy is never written where it is, and `restore --key-file` opens every copy made from the area. A restore is a command on the machine, not a button.

## Updating, rolling back and the version

An installation runs a release. An update puts the next release in place while the head keeps answering, and the installation goes back to the one it came from by itself when its own check fails.

```sh
./deploy/install/install.sh version --check   # what runs, what a rollback returns to, the newest release the registry offers
./deploy/install/install.sh update            # the newest release (or --to <version>); --dry-run says what it would do
./deploy/install/install.sh rollback          # back to the release the last update replaced
```

The same three are `veractl version`, `veractl update` and `veractl rollback` ([cli.md](cli.md)). In the Settings area, Updates (for `settings.write`) shows the running version, whether a newer one exists and the progress of an update, and has "Update" and "Go back". A release is the one thing an update takes: nothing is ever pulled by a tag that can move. `VERA_REGISTRY` (in `install.env`) says where releases come from.

### What an update changes for accounts that were given to services

The skills learner, project notes, `web_search` and `web_research` now run on the plan or key of the person they are for. A person with no account and no key of their own that can do the job gets no learning and no project notes, and their `web_search` and `web_research` answer with the reason. The holders `service:skills` and `service:research` are retired: they are no longer shown on an account, and an account that was given only to them is now given to nobody until an administrator gives it to people (Settings, Models and accounts). The account given to memory (`service:memory`) is unchanged. On an installation that pays by API key, a member needs a grant to a model that can do the job, or a voice whose own model can.

### What an update changes for memory

A person's own memory is now paid by that person: extraction, consolidation, mental models and the cleanup of their archive run on a model they may use and spend their plan or key, and are held while their plan is above 80% of a window (`docs/servers/hindsight.md`, "Who pays for memory work"). The update recreates Hindsight's container once, to mount the request extension that does this; its data volume and its embedding model are untouched.

- **A plan given to the memory role.** That account now pays only for the group's archive. Each person, the owner included, needs an account of their own (or a key) that can do the job; until they have one their memory waits, and nothing of it is lost: give it to them in Settings, Models and accounts, which names who waits. An account given to the memory role and to nobody else does not pay for anyone's own archive.
- **A key.** Hindsight keeps calling the installation's provider for the group's archive, and the cleanup's merge and contradiction steps on that archive now run on the installation's key too (before, the gate had no key and skipped them), so they cost tokens. A member needs a grant to a model that can do the job (an administrator may use every key), or their memory waits. The `hindsight-relay` service now runs too, and the memory gate is given every provider's key.
- **Memory off.** Nothing changes.

What a person with nothing to pay with sees: what is queued (a retain that does not wait, consolidation) is kept and runs later, but what someone waits on is refused, not queued: a correction, an answer to a contradiction that stores a sentence, `sync_retain` and `reflect` change nothing and the voice says why. Settings lists who waits only among the people the tenant file names (the owner and each role's members): a member only by default who has nothing waits without being listed.

### What an update leaves of the coding work

An update never deletes the run records, worktrees and clones that earlier releases left (the run records are the only account of past assignments, and a deletion cannot be undone). While any of `home/.local/state/agent-pickup`, `home/projects` and `settings/github` exists, the update's log says so in one line, naming the command:

```sh
./deploy/install/install.sh coding-data                 # what is left, with sizes; changes nothing
./deploy/install/install.sh coding-data remove          # asks about an export of the run records, then for the word "delete"
./deploy/install/install.sh coding-data remove --yes    # no questions: exports to the default place, then deletes
```

Nothing removes them by itself, and a deletion without a person present is only ever the one that passed `--yes`. [cli.md](cli.md#coding-data) has the options.

### How an update keeps the head answering

Everything reaches the head at `127.0.0.1:3080`: the services, the proxy or the tunnel, a proxy of your own. 3080 is the **door**, `head-switch`, a Caddy pinned like the proxy, and the head itself listens on 3081. An update starts the release's head as a second container, `vera-librechat-next`, on 3082 beside the running one, and moves the door between them by reloading Caddy: a request already in flight finishes on the head that took it, and the next one goes to the other. In order (`src/install/update/plan.mjs`, `run.mjs`):

1. The release is read and refused if it is not newer, or if it reaches past a release that removes what an earlier one added (`from`). Its images are pulled by digest.
2. What the update changes is copied aside, to `<state>/update/previous/`: `install.env`, the head's image files and the product's files.
3. The product's files, `install.env` and the head image (the tenant's brand on the release's base) are put in place, the release's migrations that only add run, and everything is rendered again by the release's own code. A service whose image migrates its own data on start (OpenWA's `main.sqlite`, Hindsight's Postgres schema) is **copied aside first** when the release moves it to another image: it is stopped and its volume copied to `<volume>.pre-update` before the new image first starts. The service is down for the copy and the disk must hold the volume twice. A copy that cannot be made stops the update here. The same step holds when a release changes the **embedding model** Hindsight is rendered with and not its image: the vectors in the database belong to one model, and a server on another would answer every recall with the wrong memories without failing. Hindsight is stopped (after a check that the disk has twice the volume and a gigabyte free), its volume copied aside, every vector re-embedded in a container of the same image on the volume (`hindsight-admin reembed`, `src/install/update/reembed.mjs`), and only then do the services start, Hindsight on the new settings over vectors that match them. Memory is down for all of it (minutes: about 120 memories a second measured, so roughly 10 minutes for 70,000, in a container held to 3 GB), while the head keeps answering and a memory call fails and says so. The disk check is the first thing an update does, before any file is changed, so a refusal leaves the installation untouched. A re-embed that fails, or an update that is killed, keeps or puts back the copy like any other failed update (a run again does not copy the half-rewritten volume over it), and a rollback across one is refused like one across an image move. `veractl render` and `up` by hand refuse to configure a model other than the one the stamp (`hindsight-embedding.json`) names.
4. A volume of the project that exists **without the labels compose puts on a volume it makes** (`com.docker.compose.project`, `com.docker.compose.volume`) is made again with them (`src/install/update/volume-labels.mjs`). Compose labels what it creates, and the Settings service's Docker guard judges every verb on a volume by that label, so a volume made by hand (the WhatsApp and Telegram logins carried over at the cutover with `docker volume create` and a copy) made every `docker compose up` through Settings, a feature switch among them, fail with `volume vera_openwa-data was not made by this harness`; the engine cannot add a label to a volume that exists. For each such volume, in order: the containers that mount it stop; its files are copied to `<volume>.unlabelled` (labelled `com.vera.volume-backup`) and compared with it, file by file (type, mode, owner, size, checksum); only then are the containers removed (compose makes them again in the next step), the volume is removed, made again under the same name with the two labels, and the copy is put back and compared again. The volume is removed only after its copy was verified, and each phase is written to `<state>/update/volume-labels.json` before it is done, so an updater that dies anywhere, or a later run of the same update, finishes from where it was. Before anything is stopped the step checks that the disk has room for the copies (the volumes' size plus a tenth) and stops the update if it has not. A copy that cannot be made or does not match stops the update with the volume untouched. A run that finds an earlier run's copy compares it with the volume before removing anything: if the services ran on the volume since (so it holds newer data than the copy), the old copy is replaced by a new one made from the volume as it is, and a copy that has gone missing stops the step with the volume left alone. Whatever mounts a volume, a paused or restarting container included, is stopped before the copy goes back over it. The service is down for the copies and the disk must hold the volume twice more. The copy stays until the update stays (a failed update leaves it; the next run that stays removes it). A volume that has the labels, or does not exist yet, is not touched; a container of another project that mounts the volume stops the update before anything changes. A rollback never does this, and it is refused (nothing changed) while an update stopped in the middle of putting a volume back: `veractl update` finishes that first.
5. The services are replaced: a changed one is recreated, an unchanged one is left alone. Not the heads and not the door. The update waits, up to the health deadline (180 s), until every replaced service with a healthcheck is healthy.
6. Browsers are brought up on the release's browser image, one profile after another: every profile that is not whole on that image is started on it and waited for until Chrome answers. The deadline is the health deadline times how loaded the machine is, up to four times. A running browser is stopped first (its volumes stay); one a person holds the screen of is left as it is. A failure here is a failed update.
7. The next head starts beside the running one and must answer its page and its configuration. The agents (voices and their tools) are synced through it, then the head's roles are converged onto the tenant file (`sync-roles.mjs --write`), so a permission a release adds (such as `sharing`) is on with the update itself. A failed role sync fails the update before the door moves.
8. The door moves to it, and `veractl doctor` runs against the installation as it now is (again, after a pause, if a just-replaced service was still settling). **A failed check is a failed update**: the door goes back to the head that never stopped, the next head is removed, the files and services of the release it came from are put back, and the data is exactly as it was (a service copied aside in step 3, or a volume made again in step 4, is stopped and its volume put back from the copy before the older image is started). The update says `rolled-back`.
9. Only then is the head that was running let go. The update first asks it to end the long-lived connections every open page holds (inbox, browser panel, a task's log); each page opens them again on the head the door sends it to now, and the person notices nothing. A chat answer being written is not one of them: the update waits until no connection is established to it (a streaming answer finishes there; the cap is `--drain`, 600 s by default), then makes its container again from the release's image.
10. The door moves back to it and the next head goes.
11. Upgrading from a release that still ran coding agents: what it left of their services is removed (`src/install/update/retire-agents.mjs`): `dispatch`, `reap`, `docker-guard-agents` and `agents-probe` (compose does not remove a container its file no longer names), the networks `vera-agents` and `vera-agent-runs`, and the sockets left in the agents' socket directory. If `dispatch` is still there and a run is working, the update waits for it, up to 30 minutes, and then removes the services with it; the run's records and worktrees stay on disk. An installation that has none, and every update after the first, removes nothing. A rollback does not run this step.

### What cannot be run twice, and what an update does instead

| Part | Why it cannot be doubled | What an update does |
| --- | --- | --- |
| The head's scheduler | two heads would fire the same scheduled chat | the next head runs with `SCHEDULES_DISABLED=true` for the minutes it answers beside the other; creating or editing a schedule meanwhile is refused, and a schedule that fell due fires when the replaced head starts |
| The head's streams | a generation's state is in the memory of the process that runs it | the head that started an answer stays until its connections end (`--drain`); an answer longer than the cap is cut with the head |
| A browser profile's Chrome | one Chrome holds a profile's directory | the `browsers` step above brings each profile onto the new image, stopping a running one first |
| A screen handoff that is open | a WebSocket from the page through the head to the browser's display | the handoff itself lives in the escalation service and the browser container; the page reconnects through the new head with a new single-use ticket |
| The database, Hindsight, OpenWA, telegram-mcp | one data directory, or one login a second client unlinks | not replaced unless the release changes their image (or Hindsight's embedding model), and then in place: the head cannot reach its database for the seconds its container takes, and a memory call fails and says so |
| The door | it is what keeps the head answering | never replaced by an update; a release that moves its pin is applied by the next `veractl up` |

The first update of an installation made before the door existed puts the door up: the next head is proved beside the head that answers on 3080, then the head stops to give up the port and the door starts on it. That is the one gap an update has, about a second, once. A rollback to a release that predates the door says so and asks for `--allow-downtime`.

### Migrations only add

The release that runs now keeps working on whatever an update leaves, so a migration only **adds** (a column, a collection, an index, a file beside the old one) and is written to be run twice (`src/install/update/migrations.mjs`). The step that removes what an earlier release added is a later migration, in a release whose manifest says `from` that earlier release: `update` refuses to reach it from before. A rollback never migrates.

### Rolling back

`veractl rollback` is an update to the release the last update replaced, done the same way (the same door, the same check), so the head keeps answering. The release it leaves becomes the one a second rollback returns to. Its images are on the machine: an update removes the images of the release two back, never the previous one's.

A rollback never restores a service's data, because what OpenWA and Hindsight kept since the update would be lost with it. So a rollback across a release that moved the image of one of them, or Hindsight's embedding model (`reembedded` in `release.json`), is **refused before anything is pulled or changed**, and says which release it cannot go back past and what moved: the newer image migrated the service's data when it started, and the older one does not read it. The way back is a backup taken before that update, or an update to a newer release.

### From Settings

An update replaces the services the Settings service runs in, so it does not run there. The service asks its Docker guard for one container of the installation's services image, named `vera-update-<16 hex>`, that runs `veractl update --from-settings` (or `rollback`) against the installation's root and outlives everything it restarts. The page follows the file it writes (`<state>/update/status.json`), never a connection, so the few seconds the Settings service itself restarts in are a quiet "Reconnecting". The guard accepts only the exact shape `src/install/update/helper.mjs` defines.

### Where it keeps its state

`<state>/update/` holds `release.json` (what runs: version, images, the head image, since when, and `pending` when something was not replaced), `previous/` (what a rollback restores), `status.json` (progress and a heartbeat; one with no heartbeat for three minutes is a dead updater and is shown as failed), `update.log`, `plan.json`, `migrations.json`, `data-copies.json` (the volumes copied aside while an update runs), `hindsight-embedding.json` (the embedding model the vectors in Hindsight's volume belong to: what decides whether an update re-embeds them, and what every render checks), `volume-labels.json` (the volumes made again to carry the compose labels, and how far each got) and `newest.json` (the last look at the registry). `<state>/head-switch/` is the door's configuration (`active` names the head it forwards to). A release is read over the registry's HTTP API with no daemon, which is how the Settings area looks for a newer one every six hours without being able to pull.

## Pins

Everything the product installs or pulls from outside this repository is pinned to an exact version and to the checksum or digest of what that version is, so a build fails on bytes that are not the ones that were read, and a moved tag changes nothing. `deploy/pins/manifest.json` is the one list, and a test (`deploy/pins/manifest.test.mjs`) fails when a file pins a digest or a Dockerfile `ARG` that no tool of the manifest records.

| Pinned | Where | Pinned to |
| --- | --- | --- |
| the Docker CLI, Compose and Buildx plugins | `deploy/install/Dockerfile` (services image) | version and the sha256 of the download, per architecture |
| pnpm | `package.json`, `deploy/install/Dockerfile` | version and the registry's integrity value, held to the 9 line |
| the base images, Caddy, the Docker-in-Docker image of the proofs | `Dockerfile`s, `compose.yml`, `src/install/render-compose.mjs`, `src/install/service-spec.mjs`, `tools/proofs/isolation-image.mjs` | the tag, and the digest of its manifest list |
| cloudflared, Hindsight, OpenWA, the Google Workspace server, the subscription proxy | `compose.yml` and the constants beside it (`src/install/render-compose.mjs`, `src/tenant/hosted-servers.mjs`, `src/providers/subscription-proxy.mjs`, `src/services/memory-gate/hindsight-compose.mjs`) | version and digest of the manifest list |
| telegram-mcp | `compose.yml`, `src/tenant/hosted-servers.mjs` | version and the commit of its tag (upstream publishes no image; Compose builds from the commit) |
| MongoDB, Meilisearch | `compose.yml` | version alone, held to the 8.0 line and the 1.35 patches |
| Chrome (Chrome for Testing) | `deploy/browser-container/Dockerfile` | version and the sha256 of the archive; the browser image's tag names it |
| chrome-devtools-mcp | `deploy/browser-container` | exact version; the lockfile pins the tree |
| the model double (`@copilotkit/aimock`) | `package.json`, `pnpm-lock.yaml` | exact version |
| gitleaks | `.github/workflows/ci.yml` | version and the sha256 of the tarball |
| omp, the harness of a delegated run | `runner/omp-pin.json`, `deploy/runner/Dockerfile` | version and the sha256 of each platform's binary, from the release's signed checksum list |

Not in the manifest: the Debian packages of the base images, the actions a workflow `uses`, the dependency tree of `apps/librechat` (its own lockfile) and `apps/librechat` itself, and the Node version of `.nvmrc`. LibreChat comes in by merge with history, never by replacing a value ([fork.md](fork.md)).

**The manifest.** One entry per tool; nothing in the code names one. `sites` are the places it is pinned: a file and a regular expression whose named groups (`version`, `digest`, `sha256`, `commit`, ...) are the values, read and rewritten at every place they occur. `source` says where the newest release is found (a GitHub release or tag, npm, a listing page, a JSON document, Docker Hub's tags, or a floating tag whose digest is the pin), `hashes` the downloads whose sha256 is computed (or, with `checksums`, the names looked up in the release's checksum list once `openssl` has verified its signature as the expected signer's), `image` the registry image whose manifest digest is read; `versionPattern` holds a tool to a line, `post` regenerates a lockfile, `scope` is the Conventional Commits scope of the pull request and `notes` what a reviewer has to do that CI does not. To pin something new, add its entry (`deploy/pins/manifest.mjs` documents every field). A pattern that matches nothing, or two places that disagree about a value, fail loudly.

**Bumping.** Pins are bumped by hand, never on a schedule. When a release is being prepared, run:

```sh
node deploy/pins/bump.mjs --dry-run                           # what is behind; touches nothing
node deploy/pins/bump.mjs --tool <id> --card <card id>        # one pull request per tool, with the local `gh` login
```

`--card` is required outside a dry run (the pull request's last line names it) and `--tool` is repeatable. For each tool it reads the pin on `main`, asks the origin for the newest release and, when that is newer (for a floating tag: when the digest moved), opens one pull request, `chore(<scope>): bump <tool> to <version>`, on the branch `bump/<tool>-<version>`, with the pin, its checksum or digest and its regenerated lockfile in one commit. The body follows the pull request template, says old to new with a link to the changes, says where each value came from, lists the other places that still say the old version and carries the tool's `notes`. Merge it, then release: CI runs on it like on any change, and nothing here updates a running installation.

- A tool whose release is not published yet is skipped until a later run. A release older than the pin is no move.
- An open pull request of the tool is reused: its branch is rebuilt on `main` and force-pushed, never a second one. A branch to which a person added a commit is left exactly as it is.
- A pull request closed without merging for exactly one version is a decision: that version is not proposed again.
- A tool that fails (an origin that cannot be reached, a pattern that no longer matches) makes the command exit non-zero and names it; the others are still done.
- Some bumps are held to a line on purpose: pnpm to 9, MongoDB to 8.0, Meilisearch to 1.35 (a new line is an upgrade with a dump or a backup, by hand).

**A stdio package is a pin of the installation.** A tenant's `stdio` server that runs a package from a registry (`npx -y mcp-discord@1.5.4`) must name an exact version, or the tenant file does not load. It is a pin of this installation, not of the product, so it is not in the manifest and `bump.mjs` does not move it: the tenant file is the one place that names the version. To bump it, change the version in the server's `transport.args` and build the head image again, because the image carries the package:

```sh
node deploy/overlay/build.mjs --tenant <id>      # fetches the pinned `npx` packages into the head's image
node src/cli/bin/veractl.mjs up --tenant <id>
```

`veractl update` does the same build as part of its step 3, so a bump made between two releases reaches the head with the release.

## Operating it

```sh
cd /srv/vera/admin/.local/state/vera/<id>
docker compose -f /srv/vera/product/deploy/compose/compose.yml --project-directory . --env-file compose.env ps
docker logs vera-escalation
docker exec -it vera-librechat sh        # the head
```

`veractl doctor --tenant <id>` proves the stack works: every enabled service is a running container, every header-auth server answers a real `tools/call`, the head answers through the proxy for the tenant's own name. The installer runs it last and fails if it fails. Changing a setting from the head runs `veractl apply`, the same render, sync and `up` the installer uses. To remove an installation: `docker compose ... down -v`, then delete the root.

### The installation tells you when a part stops working

With `features.selfMonitor` on (`standard` and `full` turn it on; Settings, Features, "Tell me when something stops working"), the `self-monitor` service runs `veractl self-monitor` once a minute. Each pass asks what `veractl doctor` asks on this profile, with the same functions: every container the features enable is running and not unhealthy, the way in answers, and, every five minutes, every header-key server that declares a `healthcheck` answers a real `tools/call`, which is how a connector whose key expired is seen. On a compose installation it also reads the health of `hindsight-relay` and `memory-gate`.

What the owner is told, and when:

- **A break** that has lasted five minutes. Settings shows it after two failed checks; the phone waits. One part is named as a person calls it, with what does not work without it ("Pages is not working", "Published pages do not open."); the command and the technical reason stay in Settings.
- **Several at once** are one notification that names them. A part that breaks later replaces it and keeps the ones still down.
- **A change to the installation** is no break: an update, a rollback, `veractl up` or `apply`, a restore and a Settings job each say they are working (a file with a heartbeat under `<state>/maintenance/`), nothing is told meanwhile, and a failure counts from when the change ended. One that died stops beating after two minutes, and one that has run for three hours counts as stuck, so neither keeps the check quiet.
- **A recovery** pushes nothing: the notification is taken down once every part it named has passed twice.
- **A flap** never reaches the phone: one failed pass is nothing and recovery needs two.
- **A push that reached no device** is not marked as told and is tried again on the next pass. A tenant with no `access.ownerUserId` is told nothing.

The push does not go through the chat, because the head is one of the things that may be down. It opens `/settings?area=features`, where the panel at the top of the Features area shows the last result. The tenant loader refuses `features.selfMonitor` off the compose profile.

### The services

One Compose service per service of the product, behind a Compose profile of the same name, so the tenant's features decide what runs.

| Service | What it is |
| --- | --- |
| `api`, `mongodb` | the head and its database (always) |
| `head-switch` | the door at `127.0.0.1:3080`; forwards to the head on 3081, or to the next head while an update is checked |
| `proxy` or `tunnel` | the ingress (`caddy`, `cloudflared`) |
| `escalation` | an agent's question, a gate, a handoff, the push to the phone |
| `browser-broker`, `docker-guard`, `browser-live` | starts a Chrome container per voice and the only Docker it may call; the live reader behind the head's browser panel |
| `websearch` | page reading, and a search for a voice whose model cannot search the web itself |
| `skills`, `watch`, `pages`, `routine-notify`, `artifacts` | the learning loop, URL and price watches, saved documents, notices of scheduled chats, the artifacts service |
| `projects` | the pages of each project (`features.projects`, `docs/servers/projects.md`) |
| `workspace`, `docker-guard-sandbox` | every person's files and the code a voice runs on them, and the only Docker that service may call: one container of the sandbox image per run (`docs/servers/workspace.md`) |
| `sandbox-egress` | the way out of a run: one proxy per person on a Unix socket, public addresses only, which adds the keys a person's sandbox holds to the requests to their hosts; it listens on no port (`docs/servers/workspace.md`, "Network") |
| `settings`, `docker-guard-settings`, `secrets-broker` | the Settings area's apply path and the only Docker it may call; the one reader of a machine key's value |
| `memory-gate`, `hindsight`, `hindsight-relay`, `memory-map` | the memory gate, Hindsight behind it, the model relay for a plan, and the layout of the memory map |
| `budget-guard` | the scheduled reading of every limit window (it never stops anything) |
| `self-monitor`, `docker-guard-monitor` | the installation's own check and the read-only Docker it asks which containers run |
| `activator`, `docker-guard-lazy` | the address of every request-only service (`websearch`, `pages`, `artifacts`, `browser-live`, `workspace` with `sandbox-egress` and `docker-guard-sandbox`): it starts one on its first request and stops it after an idle period, and the only Docker it may call (below) |
| `subscription-proxy` | each person's own Claude and ChatGPT plan, served to the head with no API key (`features.subscriptionProxy`, off by default) |
| `gws`, `gws-accounts`, `openwa`, `telegram-mcp`, `telegram-gate`, `telegram-login` | the servers the install hosts: Google Workspace, WhatsApp and Telegram (below) |
| `meilisearch` | search over conversation history (`features.meilisearch`) |

What a service runs, and with which environment, is `src/install/service-spec.mjs`, computed from the tenant with the same function the services read it with; a test fails when it and `deploy/compose/compose.yml` disagree. Every service is confined the same way: uid 1000, a read-only root filesystem with a tmpfs `/tmp`, no Linux capability, no privilege gain, the credentials and the tenant mounted read-only. [architecture.md](architecture.md#what-each-service-can-reach) draws the boundaries.

### Services that start on their first request

Seven containers only answer requests, so they are stopped while nobody uses them and started by the `activator` when the first request comes (`docs/architecture.md`, "Request-only services start on their first request"): `websearch`, `pages`, `artifacts`, `browser-live`, and the workspace with `sandbox-egress` and `docker-guard-sandbox`. Their clients do not change: each address (`127.0.0.1:8320`, `8325`, `8327`, `8326`, `8330` unless the tenant file says otherwise) is the activator's, which starts the container, waits until it takes connections and joins the client to it. The first request after an idle period waits for the start: measured in a throwaway Docker proof with a group of three containers (two dependencies, one with a 30 s healthcheck interval), 2.0 to 2.3 s, and 6.1 s on an engine that does not honour a healthcheck's `start_interval`, where the dependency's health is waited for at most five seconds. The head's MCP client allows 30 s for a connection and `doctor` 10 s for a probe. The workspace's way out has `start_interval: 1s` for this reason.

- **How long they idle**: `VERA_LAZY_IDLE_MINUTES` in `install.env` (whole minutes, 15 by default; `0` never stops one, the same as before). It reaches the activator at the next `veractl up`.
- **After `up` or an update** every one of them runs, since `docker compose up -d` starts every service of the project; the activator stops each one when its idle period has passed.
- **`docker stats` and `docker ps`** show the idle ones as absent or exited: that is the design. `veractl doctor` and the installation's check read the activator's status (`GET http://127.0.0.1:8340/status`: `stopped`, `starting`, `running` or `failed` with a reason for each) and count a stopped service as healthy when it says `stopped`. A service whose last start failed, or an activator that does not answer, is a failure (`vera-pages: fail (container is exited: it did not start on its last request (...))`). `doctor`'s server checks ask the servers the tenant file names first, so the ones with a healthcheck are started by `doctor` itself.
- **A rollback** to a release from before the activator removes the activator and its guard before that release's services start, which listen on the addresses the activator held.

### Servers the install hosts

A tenant's server is an address the head calls (`transport.url`) or a command it runs (`stdio`). On a box that is only Docker, neither may belong to the machine underneath, so every server kind has an in-install form:

| A server that is | In the install | Where it lives |
| --- | --- | --- |
| one Google account | `hosted: { kind: google-workspace, clientFile: <file> }`; the url keeps its port | `gws-accounts`, one process per account, stores in `data/gws-accounts/<server name>/` |
| a database MCP server | the same command under `/app/mcp/node_modules/...` | the head's image: the overlay build installs it from `deploy/overlay/mcp/package-lock.json` |
| `npx -y <package>` | the package at an exact version, which the tenant file requires | the head's image: the overlay build fetches each pinned package once (`deploy/overlay/mcp/warm-npx.mjs`) |
| a browser mount through the browser guard | the same command; the guard is in the head's image | the head's image |
| WhatsApp | `hosted: { kind: openwa, account }` and an `owner` on each person's server | `openwa`, each person's login in the volume `openwa-data` |
| Telegram | `hosted: { kind: telegram, account, apiIdFile, apiHashFile }` and an `owner` | `telegram-mcp` and `telegram-gate`, each person's login in its own directory of `telegram-data` |

A `hosted` server turns its container's Compose profile on at render, and `veractl render` writes the files that container reads under the state directory. Every file a hosted server names is a name under the credential root, never a path. Nothing here is on by default.

Each person links their own WhatsApp or Telegram from the Connections page, not in a terminal: WhatsApp with a QR code the head shows, Telegram with the phone number, the code Telegram sends and the two-step password if the account has one. The first Telegram account needs the API id and hash of the installation's own Telegram application (my.telegram.org/apps; the product ships none), which an administrator enters once. A Google account is added in Settings, Connectors, Add a connector ([servers/gws.md](servers/gws.md)).

**`veractl doctor` fails an install whose server names the box**: `install-server <name>: fail (...)` for a `streamable-http` url or a `stdio` command that names a loopback port nothing of the project serves, an address of the machine's own network, a path of the home or any path outside the head's image. A vendor's own address (`https://mcp.linear.app`) is not judged.

## Known limits

- The services share one home: a compromised `watch` can read what the others keep in that home, and each service holds the credentials it uses.
- Services run in the machine's network namespace and listen on loopback, so the network does not keep a service from the database: Mongo's own password does, and only the head and the services that read conversations hold it.
- The Settings service holds the administrator's home, so it can change the tenant, the credentials and the project; it reaches Docker only through its guard.
- Hindsight's first start takes minutes and its memory use is large; a machine below 8 GB should use `--no-memory` or the `minimal` preset.
