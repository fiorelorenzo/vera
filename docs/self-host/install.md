# Installing Vera

A fresh server needs Docker and nothing else. One command asks for the domain, sets up TLS (a proxy with a public certificate, a proxy with its own authority, or plain HTTP behind a load balancer), builds the head, creates the first admin and starts every service of the product as a container. What is left is done from the head's Settings area ([servers/settings.md](../develop/servers/settings.md)).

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
- For `acme` (the default): the name in `--domain` resolves to this machine and ports 80 and 443 reach it from the internet. For `internal`: a name your clients resolve and a CA file you install on them.
- The product images, from one of three places:
  - **a registry** (`--registry <prefix>` or `VERA_REGISTRY`), either a published release (`--release <version>`) or the `vera-services` image by tag (`--version`, default `latest`) with the head's base image named by `--head-image`;
  - **a checkout** (`--source <dir>`): the installer builds `vera-services` from it, and the head's base image comes from `node deploy/fork/base-image.mjs`, which builds it from `apps/librechat`;
  - **the machine itself**: with neither a registry nor `--source`, the images must already be on the machine (`docker load`, for [a host with no internet](#a-host-with-no-internet)).
- A model: an Anthropic API key, and optionally the address of an endpoint that speaks the Anthropic Messages API in front of it; or Amazon Bedrock with the host's instance role; or an OpenAI-compatible endpoint (`--provider`, below). Other providers, and each person's own Claude or ChatGPT plan, are added from Settings afterwards ([Model access](#model-access)).

**Preflight.** Before it pulls or builds anything the installer reports the host and warns, never refuses: the architecture the engine reports (the images are published for amd64 and arm64), its version where browsers run (Docker 28 is the first that can keep this host off a browser's network), its memory against the features the install will run (about 4 GiB for the head, its database and `minimal`, 8 with memory, 2 more for a browser and 2 for sandbox runs, so 12 for `full`; a host that reports at least 90% of that is the size meant), the disk free under `--root` (5 GiB to start) and where Docker keeps its images and volumes (about 14 GiB for `minimal`, 21 with memory, 27 for `full`, from the images' sizes at a release plus a margin; `install.sh` reads that one on the host), and whether the registry, each model endpoint of the tenant and `huggingface.co` (the embedding model, with memory) answer. A host that reports less, or that cannot reach one of them, gets a line starting `preflight warning:` naming what depends on it, and the same lines come again in the summary the installer ends with. The estimates are guidance, not measured limits: a trial on a smaller host is a choice the installer leaves to you.

**Firewall.** Only 80 and 443 have to be open to the outside, and only for `acme` and `internal`. No other port is published: every service listens on `127.0.0.1` (the Compose project shares the machine's network namespace, which is how they find each other), and the one container that binds a wide address is the proxy. A host firewall such as `ufw` needs no rule for the install: its default drops every packet a container sends to an address of the host, so no service relies on one. What a container reaches is a directory of Unix sockets, which a firewall never sees (`<root>/run/sockets/`), and Hindsight's model relay, a neighbour on its own bridge. `veractl doctor` proves each of those paths from inside a container. A bridge container can reach whatever the host's bridge gateway routes to, a cloud provider's metadata address included; where that matters, block it at the host firewall (`iptables -I DOCKER-USER -d 169.254.169.254 -j DROP`: the rule sees what a bridge container forwards, not the services on the host's network, the head included, so an instance role the head uses stays its own) or require IMDSv2 and set the instance's metadata hop limit to 1. With memory on, `veractl doctor` asks from inside Hindsight's container, which is on a bridge (`metadata address from a bridge container`). It passes when nothing answers (the firewall line, or no metadata service at all) and when the address refuses a request with no token (401) and gives no token either (IMDSv2 with a hop limit of 1); otherwise it warns with this line.

## The command

From a clone of this repository, building the images on the machine:

```sh
git clone -b legacy https://github.com/letsrebase/vera vera && cd vera

# the head's base image, built from apps/librechat (several minutes the first time)
node deploy/fork/base-image.mjs

# the installer builds the other images from this checkout and starts everything;
# use the tag the previous command printed, vera-librechat:<tag>
ANTHROPIC_API_KEY=sk-ant-... ./deploy/install/install.sh --source . \
    --head-image vera-librechat:<tag> \
    --domain vera.example.com --admin-email you@example.com
```

When it ends the head answers on your domain. Sign in, and finish the setup from Settings.


The installer asks for what the command line left out. Everything it asks it also takes as an option, and `--yes` makes it never ask.

| Option | Meaning | Default |
| --- | --- | --- |
| `--domain` | the hostname the head is served on | asked |
| `--ingress` | `acme`, `internal`, `private` or `none` | `acme` |
| `--listen-address` | the address to listen on: one private one with `private`; with `acme` optional, one address or an IPv4 and an IPv6 (repeatable) ([below](#listening-on-named-addresses)) | `acme`: every address |
| `--listen-port`, `--trusted-proxy` | with `--ingress private`: the port on that address, and the load balancer's ranges (repeatable) | port 80 |
| `--acme-email` | contact of the certificate account | none |
| `--apps-host` | the second name MCP Apps views are served from; with `private` or `none`, passing it says you serve it ([below](#the-name-mcp-apps-are-served-from)) | `apps.<domain>` |
| `--anthropic-api-key-file` | file with the API key | `$ANTHROPIC_API_KEY` |
| `--anthropic-base-url` | an Anthropic-compatible endpoint in front of the key (a proxy, a test double); it becomes the provider's `baseURL` | none |
| `--provider` | what the models run on: `anthropic`, `bedrock` or `openai-compatible` (others are added from Settings, [Model access](#model-access)) | `anthropic` |
| `--region`, `--residency` | with `--provider bedrock`: the region called, with the host's instance role; `eu` keeps prompts in the EU (the models are then `eu.` inference profiles) | none |
| `--base-url`, `--model-api-key-file` | with `--provider openai-compatible`: the endpoint's address, and its key (any text if it asks for none) | `$MODEL_API_KEY` |
| `--max-context-tokens`, `--max-output-tokens` | what the models take and write at most | 200000 and 32000; 128000 and 16000 on `openai-compatible` |
| `--features` | `minimal`, `standard` or `full` (below) | `standard` |
| `--no-memory` | the chosen preset with memory off: no Hindsight and no memory gate | |
| `--browser-host` | a host Vera's browser may reach (repeatable; `full`) | none |
| `--admin-email`, `--admin-name` | the first admin | asked |
| `--admin-password-file` | file with the admin's password | `$VERA_ADMIN_PASSWORD`, else generated and printed once |
| `--auth` | `email` (people get a link from an administrator) or `oidc` (company sign-in, [sign-in.md](../administer/sign-in.md)) | `email` |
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

**A secret is never an argument.** A file that holds one is read by uid 1000 inside the installer's container: a 0600 file of an operator with another uid cannot be read, so give it to that uid (`sudo chown 1000 <file>`) or pass the value in the environment. A folder a key file is made in (`--new-key-file`) has to be writable by uid 1000 too (`sudo install -d -o 1000 -g 1000 <dir>`). The model key, the admin's password and the OAuth client's id and secret come from a file, from the environment (passed to the installer by name, so the value is on no command line) or from a prompt that does not echo. No flag takes one.

The presets are a starting point for the Settings area:

| Preset | Runs beside the head |
| --- | --- |
| `minimal` | web search and page reading |
| `standard` | the question channel (`escalation`), push to the phone, pages, artifacts, watches, notices of scheduled chats, the Settings area, the installation's self-check, and memory: Hindsight with each person's archive and the group's |
| `full` | `standard` plus the browser (a Chrome in a container, allowed to reach only the hosts you list), the browser panel, the budget guard and the workspace (a file area per person, a folder per agent) |

Skills (the learning loop pushes to a git repository of your own) are left to Settings in every preset.

### What the installer does, in order

1. Makes the directories under the root and copies into `<root>/product` the parts of the product the Compose project mounts from the host: the compose file, the browser guard and the product skills.
2. Writes `install.env` (the image names, the Docker group; absolute paths only), then runs the preflight above and logs what it found.
3. Writes the tenant: `tenant.yaml`, prompts, legal stubs and a mark, from the answers, as a git repository of its own (the Settings area commits every change to it). **The legal pages say nothing about your data practices: replace them before other people use the head.**
4. Makes every credential: the head's keys, a bearer for every service, the Web Push key pair, the browser containers' master secret. They are 0600 files in a 0700 directory, never overwritten and never printed. A credential you did not provide (the model key, say) is a marker the head renders with and the installer reports.
5. Builds the head's image: the tenant's brand stamped on the base image (`deploy/overlay/build.mjs`, [overlay.md](../develop/overlay.md)).
6. Builds, or pulls, the browser image when the tenant has a browser.
7. Renders and starts the head and its database alone.
8. Creates the first admin with the head's own `create-user` script (the password on stdin) and proves it signs in as an `ADMIN` through the HTTP API a browser uses. The admin's id becomes the user the services post to. With `--auth oidc` there is no password admin: the installer makes the syncs' own account instead and the owner signs in through the provider, then `veractl auth bind-owner` binds them ([sign-in.md](../administer/sign-in.md)).
9. With memory: starts Hindsight and the memory gate, waits for Hindsight's first start (minutes: it migrates its database and downloads its embedding model, 118 MB from huggingface.co, once, into its volume, unless `--embedding-model` brought it ([A host with no internet](#a-host-with-no-internet))) and makes the installation's two archives.
10. Runs `veractl up`: render again, `docker compose up -d` for every service the features enable, agent sync, restart the head, the head's roles converged onto the tenant file (`sync-roles.mjs --write`, which an update runs too, through its next head: step 7 of "Updating"), `doctor`. It fails if `doctor` does. The door (`head-switch`) is brought up by itself, as a render from Settings does too: made when missing, never recreated unless its own configuration changed. Compose also recreates a container whose recorded image digest differs from the one the Compose that runs now computes, and the Settings service runs the services image's Compose, not the host's that made the door; that recreate would stop 3080 and the Settings guard refuses it.

It is idempotent. A second run keeps the tenant, every credential and the admin, and brings the project to what `tenant.yaml` says. It builds the head again when `--head-image` names another base than the one the head was built on, and fills in a credential left as a marker once it is given a value. If the first admin already exists, the run says so and leaves the account as it is. To move to a new product version use `install.sh update` ([Updating](../operate/running.md#updating-rolling-back-and-the-version)), which keeps the head answering.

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

The head's uploads, pictures and avatars are on the host (`data/uploads`, `data/images`); what keeping them in an S3 bucket does, measured, is in [docs/develop/servers/file-storage.md](../develop/servers/file-storage.md).

Everything stateful is in the root and in the engine's volumes. `veractl backup` writes all of it as one encrypted file; copying two directories is not a backup (it leaves out the volumes, the database's consistency and the meaning of the vault key). The volumes `openwa-data` and `telegram-data` hold WhatsApp and Telegram logins (a backup carries them, copied while their containers run, when the tenant hosts those servers), and `data/gws-accounts/` holds Google sign-ins: keep any copy of them as private as a credential.

### Changing the tenant file by hand

Most of it is changed from Settings. For what Settings does not offer, edit the file and run the installer again (without `--skip-up`): it keeps the tenant and brings the installation to what the file says. On an installation that is running, **name the release that runs now** (`--release` or `--version` and `--head-image`, as `./deploy/install/install.sh version` says), never the older one of the first install: the installer refuses an older version, which would put old images back over data a newer release has migrated, and points at `rollback`. Take a [backup](../operate/running.md#backup-and-restore) first. On the host, for the default `--root` and `--id`:

```sh
sudo -u '#1000' env HOME=/tmp "${EDITOR:-vi}" /srv/vera/admin/.config/vera/tenants/vera/tenant.yaml
sudo -u '#1000' env HOME=/tmp git -C /srv/vera/admin/.config/vera/tenants -c user.name=operator -c user.email=operator@example.com commit -am "tenant: edited by hand"
```

The commit puts the change in the history Settings shows. A credential the file names is a file under `/srv/vera/admin/.config/vera/credentials/vera/`, owned by uid 1000, mode 0600.

## Installing a published release

A release is a version and a set of images pinned by digest (an older manifest that also names `vera-worker`, the coding agents' image, still parses; no release made now builds, pulls or attests it; its manifest still carries a `worker` label, a placeholder holding the services digest, so installations that require the label can read it): the head (`vera-librechat`), `vera-services`, `vera-browser`, the two a Vera Code run executes in on a paired machine (`vera-runner` and `vera-runner-chrome`, which only those machines pull; docs/develop/servers/run-container.md), the desktop's image (`vera-desktop`, pulled only where `features.desktop` is on), and the two images sandbox runs execute in: `vera-sandbox` (Python 3 with uv, pandas, numpy, requests, openpyxl, matplotlib, xlsxwriter, xlrd, python-docx, pillow, pypdf and pdfplumber; Node 26 with npm and pnpm; a compiler toolchain, git, curl, jq, sqlite3, pandoc, ffmpeg, poppler and fonts, with the pip, uv and npm caches under the person's home) and `vera-sandbox-chrome` (the same with headless Chrome). `<registry>/vera-release:<version>` is a small image of labels that names each image by digest (`com.vera.release.version`, `.head`, `.services`, `.worker`, `.browser`, `.sandbox`, `.sandbox-chrome`, and optionally `.from`). `sandbox.chrome: true` in the tenant file selects the Chrome variant, which an update then pulls; `sandbox.image` replaces the release's image with an administrator's own. `veractl doctor` has a `sandbox-image` row that names the image that runs. It exists only once its images do.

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

It runs from a checkout on a machine with `docker` logged in to both registries, copies registry to registry (`docker buildx imagetools`), checks that each copy has the release's digest, and publishes `vera-release:1.4.0` naming the copies. ECR makes no repository on a push: create `<path>/vera-release`, `<path>/librechat`, `<path>/vera-services`, `<path>/vera-browser`, `<path>/vera-sandbox`, `<path>/vera-sandbox-chrome`, `<path>/vera-desktop` and, when the release names them, `<path>/vera-runner`, `<path>/vera-runner-chrome` and `<path>/vera-worker` first.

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

The Cloudflare tunnel is no longer an access kind. A tenant file that still names it (`kind: tunnel`, `tunnelTokenRef`, `tunnelCredentialsRef`, `tunnelId`) does not load, and `update` refuses to start on it with nothing changed. On the release that runs now, change `deploy.ingress` to `acme` (or one of the kinds above), delete those fields, run that release's installer again, then update. That release leaves the tunnel's container running, so it is a second door until the new one is in place: the update (after its check) and a re-run of the new installer remove the container, `tunnel.env` and `tunnel/` from the state directory, and `doctor` warns while the container is there. The tunnel itself and its token are yours to delete at Cloudflare. A backup made on the tunnel is restored onto the release it was taken under, changed there, then updated.

Whichever the kind, the head is told one client address, the one the proxy in front saw, so its limits on sign-ins and messages and its bans count per client. A proxy of your own (`none`) has to add the client's address at the end of `X-Forwarded-For`. Cloudflare's proxy in front of the project's own proxy or of a balancer needs Cloudflare's address ranges listed as trusted there, or everyone behind one of its edges shares the limits.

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

A missing DNS record on `acme` costs only the Apps: the proxy gets the head's certificate and serves it as before, and keeps asking for the second one. `doctor`'s `apps` row asks for the page and warns, never fails, when the name is not served or answers something else.

## Model access

The head and the services reach models the way `models.providers` says ([tenants.md](tenants.md#models)). From the services' side every kind but `vertex` is reached directly: the services that call a model (the skills loop, research) and the memory cleanup read the same credential file the head does (and with a `baseURL` on an `anthropic` provider they call that address), a plan goes through the subscription proxy, and a `bedrock` provider is called on the Converse API, signed (Signature Version 4, no AWS library) with the short-lived credentials the secrets broker keeps for the provider's `aws` credential (no service holds the long key), or with the host's instance role when it names none.

## Memory: Hindsight inside the installation

`features.memory` starts two containers of the project together: `memory-gate`, the gate every agent reaches memory through ([servers/hindsight.md](../develop/servers/hindsight.md)), and `hindsight`.

- **The service.** The full Hindsight image (its own Postgres, and a small multilingual ONNX embedding model, `intfloat/multilingual-e5-small` int8, that it downloads once into its volume, or takes from local files ([A host with no internet](#a-host-with-no-internet)); no cross-encoder, `rrf` ranking), so the only calls it makes outside are the memory model and that one download; pinned by tag and digest in `compose.yml`. Its data, database and the downloaded model included, is the named volume `vera_hindsight-data`; `veractl backup` carries it, a copy of the credentials alone does not. It publishes no port: it sits on its own bridge (`vera-memory`, `172.30.6.0/24`) at `172.30.6.10`.
- **Its model.** Hindsight extracts what a retain keeps with a model: the tenant's memory model, `models.routing.memoryAgent`, paid with that provider's key (`anthropic`, `openai`, `google` or `openai-compatible`). `veractl render` opens the key from the vault and writes it, with Hindsight's own key, to `<state>/hindsight.env` (0600). A `vertex` memory model is refused by the render, since Hindsight cannot sign its requests, and memory then needs a model on another provider. A key still to be given in Settings does not stop Hindsight from starting: a retain says why it failed.
- **A plan as its model.** A memory model on a `subscription` provider needs `features.subscriptionProxy`. The proxy answers on the host's loopback, which Hindsight's bridge does not have, so Hindsight calls a model relay instead: the memory gate listens on a Unix socket, `<root>/run/sockets/memory/model-relay.sock`, and a small container, `hindsight-relay`, on Hindsight's bridge at `172.30.6.12` forwards port 8334 to it. The group's archive is paid by the account given to the memory role in Settings, Models and accounts ("Memory (group archive)"), and with none given a retain there fails and says so; a person's own archive is paid by their accounts, and waits while they have none.
- **Bedrock as its model.** A memory model on a `bedrock` provider (an Anthropic one: an id such as `eu.anthropic.claude-haiku-4-5-20251001-v1:0`) goes through the same relay, so memory on a Bedrock-only installation keeps its text with AWS. Hindsight still speaks Anthropic Messages, to `172.30.6.12:8334` with its own key, and the memory gate signs each call for Bedrock (InvokeModel) with the short-lived credentials the secrets broker keeps for the provider's `aws` credential, or with the instance role when the provider names none (`docs/self-host/tenants.md`, "`models`"). `hindsight.env` holds no AWS variable and Hindsight's container is given none of the broker's files: the gate's container is the one that reads them. Changing the memory model onto Bedrock needs `veractl up` (the gate starts its relay from the memory model and its provider, and only a change of those restarts it).
- **The archives.** Before the rest of the stack comes up, the installer waits for Hindsight, then creates the owner's archive (`<id>-owner`) and the group's (`<id>-team`) with Memory Defense on in redaction mode. Another person's archive, `<id>-owner-<user key>`, is made on their first write. Re-running the installer changes none of this.
- **What a sandbox run has.** A run of `workspace_run` has no network interface. The directory `<root>/run/sockets/sandbox/` (the install makes it beside `<root>/run/sockets/memory/`, uid 1000, mode 0755, sockets 0660) holds the egress service's control socket (`control.sock`, which the workspace service asks for a person's socket) and one directory per person, `u-<id>/`, with that person's proxy socket in it (0700 and 0600); the run is bound its own person's directory read-only, and its image's entry pipes `127.0.0.1:3128` in the container to the socket. The proxy resolves names itself, reaches public addresses only, refuses the installation's own services, keeps a log and a request limit for each person and adds the keys a person's sandbox holds with `inject` (`docs/develop/servers/workspace.md`, "Network"). It is on wherever `features.workspace` is, and `doctor` expects its container.
- **What Vera has.** The first agent (id `chat` in a new installation) mounts `hindsight` (the person's archive) and `team-memory` (the group's, every write behind an approval card) and keeps their read tools and the three that write.
- **A person's own tools.** Each person connects their machines on the Connections page (Machines); the agents there (omp, Claude Code or Codex), on this machine or any other, then read and write that person's archive through the head's machine relay (`/api/machines/remote/memory`) or, on this machine, the gate at `127.0.0.1:8333`, the gate's rules included. `memory.loopbackPorts: { api, ui }` (off by default) publishes Hindsight's API and UI on the host's `127.0.0.1` for a tool that cannot be pointed at the gate; it is never on another interface.

## Browsers

With the `full` preset (or `features.browser` and a `containerBrowser` block) Vera has a Chrome in a hardened container of its own: its own profile volume and bearer, an internal network with no route out, and an egress sidecar that lets it reach only the hosts in `containerBrowser.voices.chat.egress`. The list is empty until you give it hosts (`--browser-host`, or Settings): **a browser that may reach nothing is the safe default, not a bug.**

The browser has a display. A person takes its screen from the head ("Take control") and signs in by hand, the same way for every browser ([servers/browser-container.md](../develop/servers/browser-container.md)). A cookie export imported in Settings is the other way to a signed-in page. A profile made in Settings (Browsers) is a Chrome of its own with its own volume, and reaches only the hosts `containerBrowser.created.egress` lists.

## Known limits

- The services share one home: a compromised `watch` can read what the others keep in that home, and each service holds the credentials it uses.
- Services run in the machine's network namespace and listen on loopback, so the network does not keep a service from the database: Mongo's own password does, and only the head and the services that read conversations hold it.
- The Settings service holds the administrator's home, so it can change the tenant, the credentials and the project; it reaches Docker only through its guard.
- Hindsight's first start takes minutes and its memory use is large; a machine below 8 GB should use `--no-memory` or the `minimal` preset.
