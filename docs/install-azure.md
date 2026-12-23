# Runbook: Vera on an Azure VM

One arm64 (Ampere) VM, models on Azure OpenAI, people's files in Blob Storage reached with the VM's Managed Identity. [install.md](install.md) explains every option used here; [install-aws.md](install-aws.md) is the same job on AWS.

## What has been proven, and what has not

**Nothing on this page has been run on Azure.**

Proven elsewhere:

- A published release installs from a registry onto a Docker host that holds no image, passes `doctor`, signs the administrator in and answers a chat turn, on amd64 and arm64 (`deploy/install/registry-proof.sh` in Docker-in-Docker on CI runners, release 1.0.0-rc.30, 19 December 2026), with a test double as the model.
- Files in Blob Storage, with public access off, against Azurite, a local double ([servers/file-storage.md](servers/file-storage.md#azure-blob)).
- The tenant block below loads, and memory resolves to the Azure OpenAI address.

Not proven: an Azure VM, a network security group, Managed Identity, a real storage account, a chat or memory call on Azure OpenAI, Azure Container Registry, and a restore onto a second VM.

## Ports, credentials and names

| What | Value |
| --- | --- |
| Inbound | TCP 80 and 443 from anywhere (`acme`); UDP 443 optional (HTTP/3); TCP 22 from your own address only |
| Outbound | TCP 443 (registry, Azure OpenAI, Blob Storage, Let's Encrypt, `huggingface.co` once when memory is on, web push) |
| Azure OpenAI | an API key in a credential file of the tenant (step 4) |
| Blob Storage | no key: the VM's Managed Identity with the role **Storage Blob Data Contributor** |
| Registry | a login in `VERA_REGISTRY_USER` and `VERA_REGISTRY_TOKEN` when it is private |
| DNS | an `A` record of your domain at the VM's static public IP, before the install |

## 1. Size

The estimates of the installer's preflight, not measurements (the table in [install-aws.md](install-aws.md#1-choose-the-size)): 4 GiB of memory for `minimal`, 8 for `standard`, 12 for `full`, with 14, 21 and 27 GiB free for Docker and 5 under `/srv/vera`. CPU is not estimated. Ampere sizes: [Dpsv5](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/dpsv5-series) `Standard_D2ps_v5` (8 GiB), `Standard_D4ps_v5` (16 GiB); burstable [Bpsv2](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/bpsv2-series) `Standard_B2pls_v2` (4 GiB), `Standard_B2ps_v2` (8 GiB). Ask for a 128 GiB disk, a margin chosen here.

## 2. VM and network

1. Make the VM with a system-assigned identity and a static address:

   ```sh
   az group create -n vera -l <region>
   az network nsg create -g vera -n vera-nsg
   az network nsg rule create -g vera --nsg-name vera-nsg -n web --priority 100 --access Allow --protocol Tcp --destination-port-ranges 80 443
   az network nsg rule create -g vera --nsg-name vera-nsg -n ssh --priority 110 --access Allow --protocol Tcp --destination-port-ranges 22 --source-address-prefixes <your address>
   az vm create -g vera -n vera-host --size Standard_D4ps_v5 --image <arm64 Linux image URN> --os-disk-size-gb 128 \
     --nsg vera-nsg --public-ip-sku Standard --public-ip-address-allocation static --assign-identity --generate-ssh-keys
   ```

   Managed disks are [encrypted at rest by default](https://learn.microsoft.com/en-us/azure/virtual-machines/disk-encryption-overview). The security group's [default rules](https://learn.microsoft.com/en-us/azure/virtual-network/network-security-groups-overview) deny every other inbound port from the internet.
2. Install Docker ([Debian's steps](https://docs.docker.com/engine/install/debian/)) and `git`, add your user to the `docker` group, then:

   ```sh
   git clone https://github.com/fiorelorenzo/vera.git && cd vera && git checkout v<version>
   sudo iptables -I DOCKER-USER -d 169.254.169.254 -j DROP
   ```

   The rule keeps the identity from containers on a bridge; the head and the services use the host's network and keep it. It does not survive a reboot by itself: add it to the host's firewall persistence.

## 3. Storage and registry

1. Make a storage account (`acmeverafiles`), and give the VM's identity the [role](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/storage):

   ```sh
   az role assignment create --assignee "$(az vm show -g vera -n vera-host --query identity.principalId -o tsv)" \
     --role "Storage Blob Data Contributor" --scope "$(az storage account show -g vera -n acmeverafiles --query id -o tsv)"
   ```

   Turn on soft delete for blobs: `veractl backup` does not carry what is in the container.
2. Images: pull from the registry the release is published to, or copy it into your Azure Container Registry from a checkout on a machine logged in to both:

   ```sh
   node deploy/install/release.mjs mirror --registry ghcr.io/<owner> --to <name>.azurecr.io/vera --version <version>
   ```

   Vera asks Azure for no registry token: it keeps the login you give the first install. Use a [repository-scoped token](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-token-based-repository-permissions) with `content/read` and `metadata/read` on the `vera/` repositories and an expiry you will renew:

   ```sh
   export VERA_REGISTRY_USER=<token name>
   export VERA_REGISTRY_TOKEN=<token password>
   ```

## 4. Install on Azure OpenAI

1. In your Azure OpenAI resource, deploy a chat model and a small model. Vera uses the **deployment names** as model ids, at `https://<resource>.openai.azure.com/openai/v1` ([the v1 API](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle)).
2. Write the tenant, start nothing:

   ```sh
   ./deploy/install/install.sh --registry <prefix> --release <version> \
     --domain vera.example.com --admin-email you@example.com --features standard --skip-up
   ```

3. Put the key in a credential file (you are asked for it, nothing is echoed):

   ```sh
   read -rs KEY; printf '%s' "$KEY" | sudo install -o 1000 -g 1000 -m 600 /dev/stdin /srv/vera/admin/.config/vera/credentials/vera/azure-openai.secret; unset KEY
   ```

4. Edit the tenant ([install.md](install.md#changing-the-tenant-file-by-hand)). Replace `models`, set the voice's `model`, add one line under `credentials` and add `storage`:

   ```yaml
   models:
     providers:
       - id: claude                 # the id the file already uses
         kind: openai-compatible
         baseURL: https://<resource>.openai.azure.com/openai/v1
         credential: AZURE_OPENAI_KEY
         label: Azure OpenAI
         models:
           - { id: chat-deployment, label: Chat }
           - { id: small-deployment, label: Small }
     routing: { chat: claude/chat-deployment, memoryAgent: claude/small-deployment }
     titles: { language: conversation }
     services:
       titles: { model: claude/small-deployment }
     defaults: { maxContextTokens: 128000, maxOutputTokens: 16000 }   # your deployment's limits

   voices:
     - id: chat
       model: claude/chat-deployment
       # every other line of the voice stays

   credentials:
     AZURE_OPENAI_KEY: azure-openai.secret
     # every other line stays

   storage:
     files: { kind: azure-blob, account: acmeverafiles, container: files }
   ```

   There is no web search by the model: leave `services.research` out. Company sign-in with Microsoft Entra ID: [sign-in.md](sign-in.md).
5. Start it: the command of step 2 again, without `--skip-up`. It ends with `doctor`, whose `file-storage` row tests the identity's role.
6. Open `https://vera.example.com`, sign in, send a message and upload a file.

## 5. Backup and a second host

A backup goes to a directory or to an S3-compatible store, **not to Blob Storage**. Write it to a directory, then copy it off the VM, for example with [AzCopy](https://learn.microsoft.com/en-us/azure/storage/common/storage-use-azcopy-v10) into another storage account. Keep the key file somewhere else.

```sh
sudo install -d -o 1000 -g 1000 /mnt/backups
./deploy/install/install.sh backup --out /mnt/backups --new-key-file ~/keys/vera.key
azcopy login --identity      # the VM's identity needs Storage Blob Data Contributor on that account too
azcopy copy /mnt/backups "https://<account>.blob.core.windows.net/<container>" --recursive
```

Snapshots of the disk ([az snapshot](https://learn.microsoft.com/en-us/azure/virtual-machines/snapshot-copy-managed-disk)) are a second net, only crash-consistent on a running VM: `az snapshot create -g vera -n vera-disk --source <disk id>`.

To restore: make a second VM by sections 2 and 3 (its identity needs the same role), stop the old one, copy the archive and the key file over, then:

```sh
./deploy/install/install.sh --registry <prefix> --release <version> --id vera --domain vera.example.com --admin-email you@example.com --skip-up
./deploy/install/install.sh restore /mnt/backups/<file>.asbk --key-file ~/keys/vera.key
```

Move the public IP or the `A` record, sign in and open an old conversation and file.
