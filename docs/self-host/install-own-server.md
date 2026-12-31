# Runbook: Vera on a server of your own

For a machine that is not in a public cloud: names that resolve only inside the network, an existing reverse proxy, no registry, or models that run on your own hardware. Take the sections you need; [install.md](install.md) explains every option.

## What has been proven, and what has not

Proven:

- A published release installs from a registry onto a Docker host that holds no image, passes `doctor`, signs the administrator in and answers a chat turn, on amd64 and arm64 (`deploy/install/registry-proof.sh` in Docker-in-Docker on CI runners, release 1.0.0-rc.30, 19 December 2026), with a test double as the model.
- `internal` and `none` tenants load and `veractl doctor` has a check of its own for each way in; the installer run against a double of an OpenAI-compatible endpoint asks each model and writes a tenant that loads (tests).

Not proven: any of this on a physical server, the CA installed on a client device, a reverse proxy of another kind in front, an install from `docker load`ed images with no internet, and a local model.

## Base

- Linux with a Docker engine on the machine, amd64 or arm64; a user in the `docker` group.
- Memory and disk, installer estimates and not measurements: 4 GiB for `minimal`, 8 for `standard`, 12 for `full`; 14, 21 and 27 GiB free for Docker and 5 under `/srv/vera` ([install.md](install.md#what-you-need)). A local model is on top of this.
- Full-disk encryption is the operating system's job: turn it on before the install if the data needs it.
- A clone of this repository at the release you install: `git clone -b legacy https://github.com/letsrebase/vera.git && cd vera && git checkout v<version>`.

| Ingress | Inbound ports | DNS | Certificate |
| --- | --- | --- | --- |
| `internal` | TCP 80, 443 from your clients | a name your clients resolve to this server | the proxy's own authority; you install it on clients |
| `none` | none from outside | your proxy's name | your proxy's |
| `acme` | TCP 80, 443 from the internet | public `A` records for the domain and `apps.<domain>` | Let's Encrypt |

## A name only inside the network: `internal`

1. Point an internal DNS name (`vera.example.com` below) at the server, and `apps.vera.example.com` too (MCP Apps, [install.md](install.md#the-name-mcp-apps-are-served-from)).
2. Install:

   ```sh
   ./deploy/install/install.sh --registry <prefix> --release <version> --ingress internal \
     --domain vera.example.com --admin-email you@example.com
   ```

3. Copy the authority's certificate out, and note its fingerprint:

   ```sh
   docker cp vera-proxy:/data/caddy/pki/authorities/local/root.crt ./vera-root.crt
   openssl x509 -in vera-root.crt -noout -fingerprint -sha256 -enddate
   ```

4. Send `vera-root.crt` to each client by a channel you trust (device management where you have it) and install it. Compare the fingerprint.

   | Client | How |
   | --- | --- |
   | Debian, Ubuntu | `sudo cp vera-root.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates` |
   | Fedora, RHEL | `sudo cp vera-root.crt /etc/pki/ca-trust/source/anchors/ && sudo update-ca-trust` |
   | macOS | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain vera-root.crt` |
   | Windows (administrator) | `certutil -addstore -f Root vera-root.crt` |
   | iOS | install the profile, then turn it on under Settings, General, About, Certificate Trust Settings |

   Firefox and Android keep their own rules for added authorities; try one device of each kind your people use before you hand out the address.
5. The authority's key is in the `proxy-data` volume, which `veractl backup` carries: a restored host presents the same authority.

## Behind a proxy of your own: `none`

The head listens on `127.0.0.1:3080` and nothing else is started in front of it, so your proxy runs on the same machine. (A proxy or balancer on another machine is `--ingress private`, [install.md](install.md#public-access).)

1. Configure the proxy for `vera.example.com`, forwarding to `http://127.0.0.1:3080`, with what the product's own proxy does (`src/install/caddy.mjs`):
   - add the client's address at the **end** of `X-Forwarded-For`;
   - pass WebSockets, and do not buffer responses (answers are streamed);
   - read and write timeouts of one hour;
   - request bodies of at least 20 MB;
   - the headers `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN` (not `DENY`: pages are shown in a frame of the same origin).
2. With a Google account hosted by the installation, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/authorize`, `/token`, `/register`, `/consent`, `/oauth2callback` and `/attachments/` go to `127.0.0.1:8780` instead.
3. Install with `--ingress none`, the rest as above.
4. `doctor` asks `127.0.0.1:3080` only, not your proxy: open `https://vera.example.com`, sign in and send a message.

## No registry: `docker load`

Do this on a connected machine of the **same architecture** as the server, with a clone at the same release.

1. Pull the release's images and give them the names the server will use:

   ```sh
   V=<version>; R=ghcr.io/<owner>
   docker pull "$R/vera-release:$V"
   label() { docker image inspect --format "{{ index .Config.Labels \"com.vera.release.$1\" }}" "$R/vera-release:$V"; }
   for p in services head browser sandbox; do docker pull "$(label $p)"; done
   docker tag "$(label services)" "vera-services:$V"
   docker tag "$(label head)" "vera-librechat-base:$V"
   BROWSER=$(sed -n 's/^const BROWSER_IMAGE = "\(.*\)";$/\1/p' src/install/install.mjs)
   docker tag "$(label browser)" "$BROWSER"
   docker tag "$(label sandbox)" "vera-sandbox:$V"
   ```

2. Pull the database, the proxy and memory, pinned in the compose file, and keep their tags:

   ```sh
   F=deploy/compose/compose.yml
   MONGO=$(grep -m1 -o 'mongo:[0-9.]*$' $F)
   CADDY=$(grep -m1 -o 'caddy:[^}]*@sha256:[0-9a-f]*' $F)
   HINDSIGHT=$(grep -m1 -o 'ghcr.io/vectorize-io/hindsight:[^ ]*' $F)
   for i in "$MONGO" "$CADDY" "$HINDSIGHT"; do docker pull "$i"; done
   for i in "$CADDY" "$HINDSIGHT"; do docker tag "${i%%:*}@${i#*@}" "${i%@*}"; done
   ```

3. Save, and download memory's embedding model ([install.md](install.md#a-host-with-no-internet), step 1, into `./e5`):

   ```sh
   docker save -o vera-images.tar "vera-services:$V" "vera-librechat-base:$V" "$BROWSER" "vera-sandbox:$V" "$MONGO" "${CADDY%@*}" "${HINDSIGHT%@*}"
   ```

   With `--features standard`, leave the browser and the sandbox out; with `minimal`, Hindsight and `e5` too. A tenant with search over conversation history also needs the Meilisearch image of the compose file.
4. Carry the file, the clone and `e5` to the server. Its Docker should use the [containerd image store](https://docs.docker.com/engine/storage/containerd/), which keeps digests across a load.
5. On the server, with `V` set to the same version, no registry and no `--release`:

   ```sh
   docker load -i vera-images.tar
   ./deploy/install/install.sh --version "$V" --head-image "vera-librechat-base:$V" \
     --ingress internal --domain vera.example.com --admin-email you@example.com --embedding-model ./e5
   ```

   The installer names any image that is missing and stops before writing anything.
6. An installation made this way records no release, and `update` needs a registry it can read. To update later, give the server one inside the network (copy releases into it with `node deploy/install/release.mjs mirror`), or load the new images and run the command of step 5 with the new version after a backup.

## Models on your own hardware: `openai-compatible`

Run a server that speaks the OpenAI API (vLLM, Ollama and the like) with models that can call tools. Vera's quality and speed with a local model have not been tried.

1. Give it an address that both the head (on the host's network) and memory's container (on a bridge) can reach: a private address of another machine, or of this one. `127.0.0.1` does not work for memory. On the same machine, a host firewall that drops traffic from containers must allow `172.30.6.0/24` to that port. Prompts travel unencrypted over `http`.
2. Add the provider to your install command, with the key in `MODEL_API_KEY` (any text if the server asks for none):

   ```sh
   MODEL_API_KEY=local ./deploy/install/install.sh --registry <prefix> --release <version> --ingress internal \
     --domain vera.example.com --admin-email you@example.com \
     --provider openai-compatible --base-url http://10.0.0.20:8000/v1 \
     --chat-model my-model --titles-model my-small-model \
     --max-context-tokens 32000 --max-output-tokens 8000        # what your server serves
   ```

   It asks both models for an answer before it writes anything. Then sign in and send a message.

Vera asks the server for each streamed answer's token counts (`stream_options`), for the usage ledger. A server that refuses the field
keeps working: the turn is sent again without it, the server is not asked again until the head restarts, and its turns are written
with zero tokens, meaning unknown.

## Backup and a second server

```sh
sudo install -d -o 1000 -g 1000 /mnt/offsite
./deploy/install/install.sh backup --out /mnt/offsite --new-key-file ~/keys/vera.key
```

Keep the key file off this server. The key file is written and read by uid 1000 inside the installer: if `id -u` says another, make its folder first with `sudo install -d -o 1000 -g 1000 ~/keys`. On a second one, install the same release with the same `--id` and `--skip-up`, then `./deploy/install/install.sh restore /mnt/offsite/<file>.asbk --key-file ~/keys/vera.key` ([install.md](../operate/running.md#backup-and-restore)).
