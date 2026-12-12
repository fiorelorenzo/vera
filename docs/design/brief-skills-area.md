# Brief: every skill, who uses it and where it comes from (LOR-727)

Drafted 2026-10-26 for LOR-727, before any markup. On 2026-10-26 the owner chose option A (the administrator's list grouped
by origin; an option sheet of two, `assistant-skills-area` in the Artifacts page, the answer one letter) and it is built. The taste axes
in the owner's taste profile apply and are not repeated; `brief-settings-area.md` (the Skills area of LOR-707: write, edit,
remove, history and undo of the team's skills) and `brief.md` apply as written. The learning loop (`src/services/skills`) is not
touched. Lines marked *inferred* were filled from the repo and the profile; the rest were asked (the owner, 2026-10-23: he
cannot tell which skills a voice uses, which a coding agent uses, which both, or how a team skill and a personal one combine).

```
Subject      The skills Vera has: for an administrator, every skill with who uses it (voices, coding agents, both) and where
             it comes from (the product, the team, learned from conversations, personal); for a person, the team's skills
             they get and their own. Settings, the Skills area, widened; and the head's own Skills page, labelled.
             (inferred)
Audience     an administrator who is not technical (the owner, or the person a team trusts), and any person whose role has the
             `skills` section. Neither knows what a tree, a scope or a frontmatter key is; both know "Vera follows this
             procedure". A person without the section sees no list and still gets the team's skills silently, as today.
The job      Administrator: "does the coding agent use this skill?", "where does it come from and can I change it?", and the
             existing job, write a procedure for the whole team. Person: "which of my skills come from the team?" and
             "which are mine?", without leaving Settings (administrator) or the Skills page (person).
Palette      No new value. The head's tokens as `brief-models-accounts-usage.md`: `surface-secondary` for a block,
             `border-light` hairlines, `border-medium` under a header, `text-primary` / `text-secondary`. **Who uses a skill
             and where it comes from are not states, so they carry no hue**: marks and tags are neutral (`text-secondary` on
             `surface-tertiary`). Hue only for a problem: an unreadable skill is `status-warning` (as `SkillRow` does today), a
             refused write `status-error`. No raw hex, no new accent.
Type         Inter only. A skill's name `text-sm` semibold, its "Use when ..." line `text-sm` `text-secondary`, tags and
             meta `text-xs`. The body of a skill, where it is shown, is the head's monospace in the editor that exists.
Density      Airy in reading (profile): a row is two lines and about 68px, as the team skills list is today. The editor stays
             the one dialog it is. Phone: a row is a card, the marks under the title, never a horizontal scroll.
Signature    The **Used by** pair: two marks always drawn, in a fixed order and place, one for voices (the bot icon) and one
             for coding agents (the terminal icon), filled when the skill reaches that reader and outlined and dim when it
             does not, followed by the words ("Voices", "Agents", "Voices and agents") so colour and fill are never the
             only signal. Against the same column the administrator reads any row in one glance. A voice-only skill that
             names voices says which ("Vera, Acme").
States       In scope, each drawn: loading (a skeleton of the real rows, one line in words after one second), error with a
             retry, guided empty (administrator: "The team has no skills yet. Write the first one"; person: "Your team has
             not written any skill" and, with `skills.create`, "Write your own"; without it, one sentence that their role
             does not write skills), a skill the service cannot read (amber, the reason), the limit of 30 team skills
             (Write is disabled and says why), a refused name (a team skill cannot take a product skill's name, and a
             personal one must not take either), denied (a holder of `settings.read` alone sees the list without Edit or
             Remove), long content (a 60-character name, an Italian description a fifth longer, 30 rows).
Constraints  Every string a locale key, `en` and `it` identical; Italian runs about 20% longer. No drop-down: filters are a
             segmented control or chips. Light and dark from tokens only; motion behind `motion-safe`. 390px: one column,
             44px controls, axe 0 violations in both themes. The administrator's list is the Settings area `skills`
             (tenant-only files in `components/TenantSettings/`); the person's list is the head's own Skills page, so the
             change to it is the smallest that works: an origin tag and the Used-by pair on each row and one segmented
             filter, each marked `TENANT-ONLY` (`docs/fork.md`). Words are the administrator's: "voices" and "coding agents",
             never "tree", "scope" or "audience".
Non-goals    No change to how skills are learned, linted, scoped or delivered (`docs/skills.md`). No editing of product
             skills (they ship with the product). No editing of learned skills here (they stay the owner's, from chat). No way
             to give a team skill to coding agents: today only the product's `shared` and `worker` skills reach them and the
             page states that fact in words; whether a team skill should reach them is a product decision for another card. An
             administrator never reads a personal skill. No per-person skill assignment. An installation without the skills
             service keeps today's gating (the area appears only where the service is configured).
```

## What exists today (read from `docs/skills.md` and the tree on main, 5f3b86249)

Who reaches which skill, today:

| Origin | Where it lives | Written by | Voices get it | Coding agents get it |
| --- | --- | --- | --- | --- |
| Product `shared` | `skills/shared` | the product | every voice the tenant lets see product skills (`skillTrees.voices`), narrowed by the skill's own `voices` | yes |
| Product `head` | `skills/head` | the product | the same | no |
| Product `worker` | `skills/worker` | the product | no | yes |
| Team | `team/<name>` in the skills repository | an administrator, from Settings | every voice, every person | no |
| Learned | top level of the skills repository | the reflection loop and the owner's chat tools | by the voices each names; with several users only the owner and administrators | no |
| Personal | the head's database | the person, if their role holds `skills.create` | the author's voices, the author alone | no |

- The Settings **Skills** area (`areas/Skills.tsx`, LOR-707) lists the team's skills only, with Edit, Remove, Write a skill and
  the history. It is the one place that does not show the product's, the learned or the personal ones.
- The head's **Skills page** (`components/Skills`) lists what the person's voice resolves: the deployment skills (product,
  team and, for the owner, learned) and their own, in one list. A grep of its components for `deployment` and `source` finds no
  origin marker, so nothing on that page says where a row comes from. *(Read from the code, not rendered.)*
- A team skill and a personal skill combine by union: a voice's catalog is its allowlist (product, team, learned) plus the
  author's own skills added on top (`markPersonalSkillIds`, `docs/skills.md`). Product, team and learned names are refused
  against each other at write. **Whether a personal skill may take the name of a team or product one is not checked in
  the code read for this brief**: the first implementation step is to try it, and if it is accepted, to refuse it at
  write with the same wording as the team's.
- Nothing on any page names the coding agents' skills. They are the product's `shared` and `worker` trees, staged per run
  (`worker-skills.mjs`), invisible from the head.

## What the administrator's list shows

One row per skill, whichever its origin: the name, its "Use when ..." line, the **origin** as a neutral tag (Product, Team,
Learned; a product skill adds its group in words, "for voices and agents", "for voices", "for agents"), the **Used by** pair, and
when it last changed. Team rows keep Edit and Remove; Product and Learned rows say in one line why they have none ("Ships with
the product", "Written by Vera from a conversation; manage it from chat"). **Write a skill** and the history fold stay as they
are. **Personal skills are one closed line, never a list** (default taken, see the decision row): "Personal skills: 7, written by
3 people for themselves. They are not listed here." The administrator can answer "does the coding agent use this skill?" by
the pair on its row, and a search field by name and two chips (Voices, Agents) filter the rows, in both options. A closed fold
**How skills combine** says it once in words: "Vera's voices get the product's, the team's and, for the owner, the learned
skills, plus each person's own on top. Coding agents get only the product's shared and worker skills."

## What a person sees

The same in both options, because it is a different reader. The head's Skills page gets one segmented control above its list,
**All, Mine, From the team, Built in**, and each row an origin tag and the Used-by pair. **All** is grouped Mine first (they
are the ones that can be edited), then the team's, then Built in as a closed group; a team row is read-only with "Written by an
administrator" and the date, a Mine row keeps the page's own Edit and Delete. "Which of my skills come from the team?" is one tap
on **From the team**. A person's list never shows learned skills (they are not theirs) or another person's skills.

## The two groupings drawn

Same rows, same marks, same filter chips, same person's page. They differ in how the administrator's list is grouped.

- **A. Grouped by origin.** Four sections in the order of who writes: Product, Team, Learned, Personal (the closed line). A section
  carries what only its origin can do (the team section carries Write a skill, Edit, Remove, the limit). Optimises: the action
  sits with the thing it acts on, and each section is a list the administrator understands as one source. The answer to the
  agents question is the marks on the Product rows, which is where every agent skill is today. Costs: if a team skill ever
  reaches coding agents, "what does the agent have" spreads across sections, and a skill's two readers are a column, not a
  grouping.
- **B. Grouped by who uses it.** Three bands: Voices only, Coding agents only, Both. Origin is the tag on each row. Optimises the
  owner's own sentence ("which a voice uses, which a coding agent uses, which both"): the agent answer is a band. Costs: today
  the Voices band holds nearly everything (every team and learned skill, the product's head ones) and the Agents band ten
  rows, so the grouping balances badly; Write a skill and Edit have no home but the top of the page; a team skill and a learned
  one sit side by side with only a tag between them.

Recommended: **A**. The administrator's actions are per origin and so are the rules (who may write, what is read-only), and
while only product skills reach coding agents the agents question is already one column of marks in one section; B would put
nearly every row in a single band. Recorded in `DECISIONS.md` once the owner answers.

## Built from what exists (for the implementer, after approval)

The skills service gains one read route that lists the product trees (from the checkout mount the head already has), the team's
and the learned skills with their readers, and counts the personal ones per person without naming them; the head's proxy
(`api/server/routes/tenantTeamSkills.js`) forwards it under `settings.read` by the same table as the other routes. The area reuses
`SkillRow`, `SkillDialog`, `RemoveSkillDialog`, `SkillHistory` and `useTeamSkills`, and adds the mark pair, the tag and the filter
as small components used by both the area and the Skills page. Locale keys in both catalogs. Tests only for consumer-visible
behaviour: a row's readers follow its origin and tree, personal skills are counted and never listed, a refused name, a member
sees no write control.

## Not here

The learning loop and its limits, editing product or learned skills, giving a team skill to coding agents, per-person
assignment, sharing a personal skill, and an installation without the skills service.

## Decision

Option A, chosen by the owner on 2026-10-26. See `docs/design/DECISIONS.md`, rows of 2026-10-26.
