# Runbook: Vera on an AWS EC2 host

One arm64 instance, Claude on Amazon Bedrock in the EU, people's files and the backups in S3. [install.md](install.md) explains every option used here; this page is the order to do things in.

## What has been proven, and what has not

**Nothing on this page has been run on AWS.**

Proven elsewhere:

- A published release installs from a registry onto a Docker host that holds no image, passes `doctor`, signs the administrator in and answers a chat turn, on amd64 and arm64 (`deploy/install/registry-proof.sh` in Docker-in-Docker on CI runners, release 1.0.0-rc.30, 19 December 2026). The model was a test double, the ingress and registry were not AWS's.
- The Bedrock client, the ECR token exchange, the S3 backup requests and the `private` proxy configuration have tests against stand-ins.
- The S3 policy for people's files was run against MinIO ([servers/file-storage.md](servers/file-storage.md#the-bucket-and-its-policy)), not against AWS.

Not proven: an EC2 instance, an instance role, IMDSv2 with a hop limit, the IAM policy below as AWS evaluates it, a model call on Bedrock, ECR, a real S3 bucket, an Application Load Balancer, and a restore onto a second host.

## 1. Choose the size

No whole installation's footprint has been measured. These are the estimates the installer's preflight warns by (`src/install/preflight.mjs`; [install.md](install.md#what-you-need)); CPU is not estimated at all.

| `--features` | Memory | Free where Docker keeps images and volumes | Free under `--root` | arm64 instance with that memory |
| --- | --- | --- | --- | --- |
| `minimal` | 4 GiB | 14 GiB | 5 GiB | `t4g.medium` |
| `standard` (default) | 8 GiB | 21 GiB | 5 GiB | `t4g.large`, `m7g.large` |
| `full` | 12 GiB | 27 GiB | 5 GiB | `t4g.xlarge`, `m7g.xlarge` (16 GiB) |

The disk figures are what it takes to start. An update also keeps the previous release's images and may copy a data volume, so the commands below ask for 100 GiB: a margin chosen here, not a measured need. Sizes: [T4g and other general purpose instances](https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html); `t4g` is burstable.

## 2. Network, address and name

1. Security group, inbound, for a host that holds its own certificate (`--ingress acme`):

   | Port | From | Why |
   | --- | --- | --- |
   | TCP 80 | anywhere | certificate challenge and redirect |
   | TCP 443 | anywhere | the head |
   | UDP 443 | anywhere, optional | HTTP/3; without it browsers use TCP |
   | TCP 22 | your own address only | the operator |

   Nothing else: every service listens on loopback.
2. Outbound: TCP 443 (registry, Bedrock, STS, S3, Let's Encrypt, `huggingface.co` once when memory is on, web push services).
3. Give the instance an [Elastic IP](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/elastic-ip-addresses-eip.html) and point an `A` record of your domain (`vera.example.com` below) at it, before the install.

**Behind an Application Load Balancer** instead, with an ACM certificate: the instance takes only TCP 80 from the balancer's security group; the `A` record points at the balancer; the install adds `--ingress private --listen-address <the instance's private IP> --trusted-proxy <each balancer subnet, repeated>`; the target group forwards HTTP to port 80 with health check path `/health`; and raise the balancer's [idle timeout](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html#connection-idle-timeout) (60 seconds by default) so a long answer is not cut, for example to 3600. See [install.md](install.md#public-access). The hop from the balancer to the host is not encrypted. `doctor` checks the proxy on the host, not the balancer: open the domain yourself.

## 3. Storage, model access and the instance role

1. Make two S3 buckets in your EU region: one for people's files (`acme-vera-files`), one for backups (`acme-vera-backups`). On both: Block Public Access, all four on; versioning on, with a lifecycle rule that expires noncurrent versions and aborts incomplete multipart uploads.
2. In the Bedrock console, make sure the account may call the Anthropic models you want ([model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)).
3. For each model, list the inference profile and the model ARNs behind it; they go into the policy:

   ```sh
   aws bedrock get-inference-profile --region eu-central-1 \
     --inference-profile-identifier eu.anthropic.claude-sonnet-4-5-20250929-v1:0 \
     --query '[inferenceProfileArn, models[].modelArn]'
   ```

4. Make an IAM role for EC2 with this policy and an instance profile for it. Replace `ACCOUNT`, the bucket names, the repository path and the two Bedrock lists with step 3's output (one profile ARN per model, and the model's ARN in every destination region, as [geographic cross-region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/geographic-cross-region-inference.html) requires).

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "InferenceProfiles",
         "Effect": "Allow",
         "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
         "Resource": ["arn:aws:bedrock:eu-central-1:ACCOUNT:inference-profile/eu.anthropic.MODEL"]
       },
       {
         "Sid": "ModelsThroughThoseProfiles",
         "Effect": "Allow",
         "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
         "Resource": ["arn:aws:bedrock:EU-REGION::foundation-model/anthropic.MODEL"],
         "Condition": { "ArnLike": { "bedrock:InferenceProfileArn": "arn:aws:bedrock:eu-central-1:ACCOUNT:inference-profile/eu.anthropic.*" } }
       },
       {
         "Sid": "Objects",
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
         "Resource": ["arn:aws:s3:::acme-vera-files/*", "arn:aws:s3:::acme-vera-backups/*"]
       },
       {
         "Sid": "Buckets",
         "Effect": "Allow",
         "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
         "Resource": ["arn:aws:s3:::acme-vera-files", "arn:aws:s3:::acme-vera-backups"]
       },
       {
         "Sid": "RegistryLogin",
         "Effect": "Allow",
         "Action": "ecr:GetAuthorizationToken",
         "Resource": "*"
       },
       {
         "Sid": "RegistryPull",
         "Effect": "Allow",
         "Action": ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:ListImages"],
         "Resource": "arn:aws:ecr:eu-central-1:ACCOUNT:repository/vera/*"
       }
     ]
   }
   ```

   Leave the two `Registry` statements out if the host pulls from another registry. A Bedrock guardrail adds `bedrock:ApplyGuardrail` on its ARN; a bucket encrypted with your own KMS key adds `kms:GenerateDataKey` and `kms:Decrypt` on the key. The role is one for the whole host, so whoever takes over the head can delete backups too: versioning keeps the older versions.

## 4. The instance

1. Turn on [EBS encryption by default](https://docs.aws.amazon.com/ebs/latest/userguide/encryption-by-default.html) for the region:

   ```sh
   aws ec2 enable-ebs-encryption-by-default --region eu-central-1
   ```

2. Launch with IMDSv2 required, a metadata hop limit of 1 and an encrypted volume. Set the hop limit explicitly: [Amazon Linux 2023 sets 2 by default](https://docs.aws.amazon.com/linux/al2023/ug/imdsv2.html), which lets bridge containers reach the role. The device name is the one of Amazon Linux; other images differ.

   ```sh
   aws ec2 run-instances --region eu-central-1 --image-id <Amazon Linux 2023 arm64 AMI> --instance-type m7g.large \
     --subnet-id <subnet> --security-group-ids <group> --iam-instance-profile Name=vera-host \
     --metadata-options HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=1 \
     --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"VolumeSize":100,"VolumeType":"gp3","Encrypted":true}}]'
   ```

   On an instance that exists: `aws ec2 modify-instance-metadata-options --instance-id <id> --http-endpoint enabled --http-tokens required --http-put-response-hop-limit 1` ([IMDS options](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html)).

   Hop limit 1 keeps the role from containers on a bridge. The head and the services use the host's network, so they still read it.
3. On the instance:

   ```sh
   sudo dnf install -y docker git
   sudo systemctl enable --now docker
   sudo usermod -aG docker "$USER"      # then log out and in
   git clone https://github.com/fiorelorenzo/vera.git && cd vera && git checkout v<version>
   ```

4. Also drop what bridge containers send to the metadata address. `doctor` warns (`metadata address from a bridge container`) while Hindsight's container gets any answer there, an unauthorized one included. The rule does not survive a reboot by itself: add it to the host's firewall persistence.

   ```sh
   sudo iptables -I DOCKER-USER -d 169.254.169.254 -j DROP
   ```

## 5. The images

From a public or token registry, `--registry ghcr.io/<owner>` with `VERA_REGISTRY_USER` and `VERA_REGISTRY_TOKEN` when it is private ([install.md](install.md#installing-a-published-release)).

From your own ECR: make the repositories and copy the release once ([install.md](install.md#a-clients-own-registry-such-as-ecr)), then log the first install in:

```sh
export VERA_REGISTRY_USER=AWS
export VERA_REGISTRY_TOKEN="$(aws ecr get-login-password --region eu-central-1)"
```

Later updates get their own token with the instance role.

## 6. Install on Bedrock

The installer starts a tenant on an Anthropic API key. To start on Bedrock, write it first, edit it, then start it.

1. Write the tenant, start nothing. No model key is needed.

   ```sh
   ./deploy/install/install.sh --registry <prefix> --release <version> \
     --domain vera.example.com --admin-email you@example.com --features standard --skip-up
   ```

2. Edit the tenant ([install.md](install.md#changing-the-tenant-file-by-hand) has the commands). Replace `models`, set the voice's `model`, and add `storage`. Keep everything else. Use the model ids step 3.3 listed.

   ```yaml
   models:
     residency: eu
     providers:
       - id: claude
         kind: bedrock
         region: eu-central-1
         label: Claude
         models:
           - { id: eu.anthropic.claude-sonnet-4-5-20250929-v1:0, label: Claude Sonnet }
           - { id: eu.anthropic.claude-haiku-4-5-20251001-v1:0, label: Claude Haiku }
     routing:
       chat: claude/eu.anthropic.claude-sonnet-4-5-20250929-v1:0
       memoryAgent: claude/eu.anthropic.claude-haiku-4-5-20251001-v1:0
     titles: { language: conversation }
     services:
       titles: { model: claude/eu.anthropic.claude-haiku-4-5-20251001-v1:0 }
     defaults: { maxContextTokens: 200000, maxOutputTokens: 32000 }

   voices:
     - id: chat
       model: claude/eu.anthropic.claude-sonnet-4-5-20250929-v1:0
       # every other line of the voice stays

   storage:
     files: { kind: s3, bucket: acme-vera-files, region: eu-central-1 }
   ```

   No `services.research`: no provider here can search, and the `websearch` server still reads pages. A provider with no `credential` uses the instance role.
3. Start it: the command of step 1 again, without `--skip-up`. It creates the administrator, prints the password once and ends with `doctor`.
4. Open `https://vera.example.com`, sign in and send one message. `doctor` does not call the model: this is the test of the Bedrock policy.

## 7. Backups and snapshots

1. First copy, to the bucket. Keep the key file somewhere that is not this host; without it no copy opens.

   ```sh
   AWS_REGION=eu-central-1 ./deploy/install/install.sh backup --out s3://acme-vera-backups/prod --new-key-file ~/keys/vera.key
   ```

2. Schedule it in Settings, Backup, folder `s3://acme-vera-backups/prod`. That makes a key of its own and shows it once: save it too. The schedule reaches the bucket in the region of `storage.files`, so keep both buckets in one region.
3. People's files are in the files bucket, not in the copy: its versioning is their backup.
4. Volume snapshots are a second net, not a replacement: a [snapshot](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-creating-snapshots.html) of a running host is only crash-consistent.

   ```sh
   aws ec2 create-snapshots --region eu-central-1 --instance-specification InstanceId=<id> --description vera
   ```

## 8. Restore onto a second host

1. Make a second instance by sections 4 and 5: same role, same release, its own security group as in section 2.
2. Stop the old host, or its Vera, before the new one starts: two hosts must not run one installation's accounts.
3. Copy the key file to the new host. Write the installation, start nothing (add `--features full` if the copy has browser profiles; `--id` if you gave one):

   ```sh
   ./deploy/install/install.sh --registry <prefix> --release <version> \
     --id vera --domain vera.example.com --admin-email you@example.com --skip-up
   ```

4. Restore. The host has no tenant of its own to read a region from, so name it:

   ```sh
   AWS_REGION=eu-central-1 ./deploy/install/install.sh restore s3://acme-vera-backups/prod/<file>.asbk --key-file ~/keys/vera.key
   ```

5. Move the Elastic IP (`aws ec2 associate-address`) or register the new target behind the balancer.
6. Sign in with an account of the copy, open an old conversation and an old file, send a message.

## Updates

`./deploy/install/install.sh update` ([install.md](install.md#updating-rolling-back-and-the-version)). From ECR, copy the new release with `release.mjs mirror` first.
