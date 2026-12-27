# The runtime interface on Azure Container Apps Sandboxes and on a plain VM

How each function of [the runtime interface](runtime.md) would be done in two other places. Nothing on this page is built or measured.

Azure is [Container Apps Sandboxes](https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-overview) (a microVM for each, driven through its data plane); what its documents do not say is marked. A plain VM is one virtual machine for each runtime, driven through the cloud's API and SSH; a VM that only holds a container engine needs none of this, only the Docker adapters.

| Function | Container Apps Sandboxes | Plain VM |
| -- | -- | -- |
| `create` | create a sandbox from a disk image made of ours, with a size tier, labels and an egress policy | create a VM from a prepared image, with tags and firewall rules |
| `owner` | labels on the sandbox and its volumes | tags on the VM and its disks |
| `limits` | the nearest size tier; no process limit of ours unless the image sets one (not documented) | the VM size, and cgroups inside for the rest |
| `mounts` | no host directory: the adapter writes the files before `start` and reads them back after `wait`, or a Blob volume. The workspace's watch of the disk and its trash read the directory, so they need their own answer | copy over SSH before and after, or a network file share |
| `start`, `wait`, `kill`, `output` | run the command through `exec` and keep its output in a file of the sandbox (`exec` is reported to cut output at 1 MiB, not in its documents); `kill` ends the process or stops the sandbox | a command over SSH, its output to a file; `kill` signals it |
| `attach` | no stream to a process's stdin is documented: the adapter says it cannot, and a card run puts the runner inside the sandbox beside omp instead | SSH gives the three streams |
| `exited` | the sandbox's state, then its log | the service manager's status and journal |
| `suspend`, `resume` | stop and resume, keeping the disk or the disk and the memory (disk only with a data disk) | stop and start; the disk stays, the memory only with hibernation |
| `destroy` | delete the sandbox | delete the VM and its disk |
| `list` | list sandboxes by label; auto-delete as the net behind it | list by tag |
| `disks`, `nameLimit` | a data disk, one sandbox at a time, or a sealed archive in Blob; labels hold the made profile's record | a managed disk with tags |
| `port` | expose the port: an HTTPS address, anonymous or with Entra sign-in, not loopback. The browser's callers build `127.0.0.1` addresses, so the adapter returns an address or keeps a local forward. How long a WebSocket stays open is not documented | a forward over SSH to loopback |
| `call` | the sandbox's port behind Entra sign-in, or a request made through `exec` | a request over an SSH forward to a socket or port of the VM |
| `put`, `read`, `used` | the data plane's file calls, one file each; `used` from the sandbox's own measure | copy over SSH, one file each |
| `outbound` closed | the policy's default set to deny on every create: **without a policy a sandbox reaches everything** | no inbound but SSH, outbound denied by the firewall |
| `outbound` `allow`, `proxy`, `open` | host rules of the policy, no sidecar; the keys our egress proxy adds become its header rules, or the policy sends all traffic to our proxy | our egress proxy on the VM or beside it, as the only allowed destination |
