# A sealed access instead of a whole browser

**Question.** Can a person stay signed in to a site with a small sealed packet, opened in a fresh space of one Chromium for each job, instead of a browser profile kept for ever?

**Answer.** Yes for ten of the eleven ways tried on invented sites. The eleventh, a key that cannot leave the browser, gets a folder of its own, and the check finds that by itself. **Four real sites, two of them heavy, were connected on 1 January with a small packet each.** How long they stay signed in is being measured.

Run on 31 December 2026 with Chromium 156 in a container of its own, 1 GB at most then and 2 GB since 1 January (see below), with a window on a virtual screen.

## The invented sites

For each one: sign in, seal, open in a fresh space, do something there, open again, do it again.

|How the site keeps the person in|The smallest packet that works|Sealed size|
|---|---|---|
|A cookie of the session, or one that lasts|cookies|0.5 KB|
|Cookies with `__Host-` and `__Secure-`|cookies|0.8 KB|
|A partitioned cookie, set by a frame of another domain|cookies|0.6 KB|
|A token in local storage|local storage|0.5 KB|
|A token in IndexedDB|IndexedDB|0.6 KB|
|A service worker that adds the token to every request|IndexedDB and the service worker's registration|0.6 KB|
|A sign-in that remembers the browser|cookies, opened in the same kind of browser|0.5 KB|
|A token renewed at each visit, an old one ends the sign-in|cookies, lent to one job at a time|0.5 KB|
|A sign-in through another domain|cookies of the site **and of the sign-in service**|0.8 KB|
|A key that cannot be taken out of the browser|none: a folder of its own|750 KB|

Connecting a site takes 25 to 55 seconds, most of it starting browsers and opening the page again and again.

## Four real sites

Signed in once by their owner from a phone, on 1 January. Each was then found signed in when opened in a fresh space with its packet alone.

|Site|What is kept|Sealed size|Sign-in service kept|The check took|Most the browser held|
|---|---|---|---|---|---|
|A service for developers|cookies|30 KB|no|72 s|1 GB of 1 GB, then 770 MB|
|A heavy app|cookies and local storage|8 MB|no|169 s|1.05 GB of 2 GB|
|A second heavy site|cookies|11 KB|no|93 s|1.25 GB of 2 GB|
|A fourth site|cookies|9 KB|none used|85 s|830 MB of 1 GB, then 590 MB|

So a sign-in service was used for three and kept in none, and no site needed a folder. The two heavy ones failed once with 1 GB (see Memory) and passed with 2 GB.

Days to come: each packet is opened once a day from this server, and the page shows in or out.

|Day|Developers' service|Heavy app|Second heavy site|Fourth site|
|---|---|---|---|---|
|1 January, connected|in|in|in|in|
|2 January|||||
|3 January|||||
|4 January|||||
|5 January|||||
|8 January, a week|||||

## Scrolling from the phone

The person found that a scroll was smooth and then jumped back to where it began. The page of this trial had lost, in copying it from trial 9, the part that says where the phone scrolled to, so the browser never moved and its answer put the phone back. Put back, and two things trial 9 does not do either are now done: what moves is the box under the finger that scrolls by itself (an app with a bar that stays, a sheet over the page), and nothing moves the page while a finger is on it. A check swipes with a real touch on four invented pages and compares the screen before and after the true pictures arrive. On the same four pages trial 9 handles the plain page and the one that grows, not the inner box or the sheet.

## How it works

- The person signs in on a Chromium with an empty folder in memory. What it holds for that site is captured, the browser is closed and the folder removed.
- **The check** first opens a fresh space with everything. Then it adds one part at a time (cookies, local storage, IndexedDB, service worker), without the sign-in services first, and takes away what turns out not to be needed. When not even everything works, the folder is sealed instead.
- **Signed in or not** is told by what differs between the person and a stranger on one page: the address, a field to sign in, the title, in this order. Where nothing differs the program says it cannot tell, keeps everything and asks the person to look.
- **The packet** is AES-256-GCM with a key for each person, kept in another folder. The person, the site and the kind are sealed with it.
- **Reading and writing what a site keeps** happens on an empty page served by us at the site's address: nothing is asked of the site, so nothing is renewed by mistake.

## What was learned

- **Every visit may change the access.** What the site left is sealed again after each use, and the search for the smallest packet always starts from the last visit that worked. Two copies of a renewed token are fatal: the second use signs out both.
- **Lending means waiting.** The second job on a site starts when the first has ended, not only when it has stopped using the site.
- **A sign-in through another domain puts that account in the packet.** To renew itself it needs the cookies of the sign-in service, which is that whole account.
- **The browser is part of the access.** A site that remembers it refused the same packet opened without a window.
- **A pipe to Chromium makes it declare itself automated** (`navigator.webdriver`); a port does not. The port stays inside the container and the messages leave through the container's own input and output.
- **A page can reach the network of the computer it runs on** unless something stops it. All of the browser's traffic goes through a gate of ours in the container, which refuses this computer and private addresses, also behind a name. The flag that should keep calls between peers from going around it did not; the policy of the same name does. Two limits: the gate knows the addresses of the computer's own interfaces, so not the public address of one behind a router; and it is Chromium's proxy flag that sends traffic to it, not the network, so code that escaped the browser would have Docker's bridge, and from there the local and private networks.
- **Docker would have written the whole access in its logs:** `--log-driver none`.
- **Cookies with prefixes, secure and partitioned ones work on `http://*.localhost`,** so no certificate is needed for invented sites.
- Opened once as a stranger on 31 December, six real sites served their page to this browser, through the gate. Some keep the address asked and draw the sign-in page seconds later, so the program waits until nothing loads and nothing changes.

## The page that opened for ever

On 31 December the page stayed on "Apro…" for more than five minutes on a real site: the browser answered others, and one question of ours was never answered. **The cause was not found** then. It was not seen again in 300 openings of invented pages that leave by themselves (their questions, it turned out, were not of the kind that gets lost), about 100 openings of the real site (55 of them sent to another service's sign-in while opening), the page left alone for an hour before the first one, thousands of questions across a change of process, or six minutes with processor and memory squeezed. Losing one answer on purpose gives exactly what was seen, so the page no longer depends on every answer:

- **Every question has an end.** While something waits the browser is also asked how it is, every three seconds. When that goes unanswered the channel is dead: the browser is closed and the step is done again, once. When that is answered and the question is not, the page has changed: the new one is asked.
- **Every wait of the person has a longest time,** 90 seconds to open and 6 minutes to check, then the page says what happened. "Annulla" is there while opening and checking too.
- **Opening waits only for the page to start showing:** the person sees it load.
- **A listener or a message that cannot be read no longer ends the reading** of everything after it.
- **A browser that goes takes nothing else with it.** A beat written to one already gone once ended the whole program with a broken pipe. A write that fails now ends the channel like a silence does, and the page stays up and says it.
- **The program writes each step with its time** and why it failed, with no more of an address than its origin.

**A likely cause, found later by another piece of work and not proven to be this one.** Chromium (156 on Debian, 159 on a Mac) sends neither answer nor error for some questions asked of a page that has only just arrived and then leaves for another site: 26 of 150 in a smallest case, and 13 of 200 in this trial's browser with the rule below switched off. That is the path of that day, a young page that left for another service's sign-in. Only questions that wait on a slow promise were seen lost, and ours asked for a plain value with the same flag, so it is not proven. Since then every question still open 2 seconds after a new page has arrived ends by itself, what only reads is asked again there, and a plain value is no longer asked as a promise.

Under load a browser once took more than 30 seconds to start; it now has 60.

A site that goes by itself to another service's sign-in is shown as it is, with a line that says that going on would keep that account too. It did this once and was not seen to do it again, so no address that stays was looked for.

## Memory

On 1 January, on real sites with 1 GB for the browser, two sign-ins were kept and two were lost while being checked. One browser was killed by the system with its page at 700 MB. The other was never killed: held at its limit with no swap, it read its own programs from disk again and again (9 GB in 37 seconds) and answered nothing. The two that worked had already touched 1 GB.

Measured on two invented apps that hold 700 MB once someone is in:

|The most the browser held|While signing in and checking|While the search opens it|
|---|---|---|
|Before, 1 GB|no answer after 100 s||
|Before, 4 GB|1.5 to 1.75 GB|1 GB|
|Now, 2 GB|1 to 1.25 GB|1 to 1.1 GB|

- **Never two heavy pages at once.** The person's page is closed before the stranger's look and before the search, its memory is swept, and each test closes its page before reading what it kept.
- **2 GB, and 3 when that was not enough.** A step that can be done again is done again by itself; a sign-in that was lost is asked again, and gets 3 GB.
- **No room is said, not waited for.** A page that crashes ends every question at once. The system's counts of the container say when a process was killed, and when the browser is held at its limit reading the same pages again: both end it with "La pagina ha finito la memoria".

**For a computer in the cloud** this means 2 GB free for the browser while a person signs in or a job works on a heavy site, about twice what the architecture assumed from four public pages. A machine of 4 GB holds one such browser beside omp, not two.

## Signing in through another service

It is how people enter, whatever the page warns: three of the four sites were entered with Google. None of their packets holds anything of it, and the sites open without it. A service for developers showed what else comes along: its packet also holds the cookies that a captcha and a payment service set inside its pages.

So "the sign-in service is kept too" need not be the ordinary case. **What the product should do:** keep only the site's own whenever the search finds it enough, which is what this trial does, and say which of the two it did. The page writes "solo di questo sito" or "anche del servizio di accesso". More is kept only where the search cannot tell, where the person says the picture is not signed in, or in a folder; and where the site truly cannot renew without the service.

## The agent

It gets trial 7's two tools on one space. Every answer is cleaned of the values of the packet and of those the site gives while the job works; a picture is refused where the page shows one; words that are part of a hidden value cannot be searched or clicked, or the value could be guessed a letter at a time; only `http` addresses open.

This is a net, not a wall. A value that the page shows changed, cut in pieces or drawn in a picture passes. Values under 8 characters, and words in storage under 16 that are not named as a credential, are not hidden, or the agent could not read the person's own name.

## Before signing in to a real site

- **Sealed does not mean safe from this computer's own user.** The key and the packets are both files of theirs: any program running as them can open a packet, and so can a backup of their folder. Who can use Docker can look into the browser while a sign-in is open.
- A site may ask for proof, sign the person out or restrict an account that is used from a server. The list can say so beside each site.
- A mailbox opened in this browser to fetch a code is captured with the rest, and can be sealed with it. Paste the link received instead.
- The address of the page is all it takes to drive it while it is open. Use a private proxy, and press “Ho finito” when done.
- "Continue with Google" or with GitHub on a site can put that account in the packet too.

## What this does not prove

Real sites beyond the first day: whether they sign the person out the next day or after a week, whether they mind the address of a server. Not carried: session storage, the Cache API, files of the origin private file system, storage of frames of other sites. A passkey does not work in this browser. Choosing a file while signing in is not handled. A large IndexedDB is read at every call of the agent's tools, and how much that costs was not measured. In a folder kept for a site there is also what other sites stored if the person visited them while signing in. The key of a person is a file on the same computer: in the product it has to come from somewhere else. "Never on disk" is for the browser, whose folder and home are in memory: the memory of the program that serves the page can be swapped by the system.

## Run it

```sh
docker build -t vera-next-sealed . && bun main.ts
```

Every check on invented sites, in a vault of its own. It needs Docker, Chrome and Bun, costs nothing and takes about twenty minutes. A word runs one check; `SITE=local,shop` chooses sites in the first, `SHOTS=<folder>` keeps pictures of the phone.

The page for real sites takes its list from `~/.config/vera-sealed-access/sites.json`, which is the person's own and never in the repository. `url` is a page that only someone signed in sees; `domains` says whose cookies and storage belong to the site. `optional` and `warning` are shown on the page.

```json
[{ "id": "shop", "name": "Negozio", "url": "https://shop.example.com/account", "domains": ["example.com"], "optional": true, "warning": "Il sito può chiederti una verifica." }]
```

```sh
docker build -t vera-next-sealed . && bun page.ts
```

The image carries a label with the hash of `Dockerfile`, `inside.ts` and `gate.ts`, and an image with another one is not used, or the browser could run behind an older gate. Whoever changes one of the three writes the new hash in the `Dockerfile`: the program says which.

It writes the address, `http://127.0.0.1:8812/<code>/`, in a file only this user reads and prints where that file is. The code is new at every start. A proxy can serve the page under any host and path; it has to pass the host name it was asked for, in `Host` or `X-Forwarded-Host`, or what the page sends is refused (a plain read carries no `Origin`, and is answered to whoever has the address). Start it from your own terminal, not through an agent or a service that keeps logs.

On the page, "Ho finito" ends the sign-ins: from then on the same address only shows how the sites are doing and "Cancella tutto", with no sign-in and no screen. To connect another site, stop the program and start it again. The program checks each packet once a day until it is stopped or its terminal closes. A site that signed the person out is not asked again. `bun daily.ts` does the same check once, by hand (`--all` also what was checked today). It writes down only in, out or not checked, and the size.

```sh
bun reach.ts
```

Before asking anyone to sign in: opens each site of the list signed out, five times, through the page on an empty vault, and says where each ended and whether it left by itself. Nothing is typed or kept. The last picture of each is in `/tmp/sealed-reach` (the system's folder for temporary files).

```sh
bun wipe.ts
```

Stops the program, removes every packet, key, folder and browser, and says that nothing is left; "Cancella tutto" on the page does the same. Packets are in `~/.local/state/vera-sealed-access`, keys in `~/.config/vera-sealed-access/keys`. The list of sites stays. Signing out on the sites is done on the sites.
