/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("What a team is given").
 *
 * The one writer of what a team is given beyond its members' roles: a connector of the installation. Only an administrator of
 * the installation gives one or takes it back, so making a team never widens what anybody reaches, and both are audited.
 * A connector that acts with one person's account, a service of the installation and one that is not there cannot be given,
 * and what was given of one that became so is taken back as the head loads its configuration (`dropGives`).
 */
import { logger } from '@librechat/data-schemas';
import type { IUser, TeamMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types/http';
import { createAdminAuditEmitter, recordSystemAuditEntry } from '~/admin/audit';

/**
 * How long the names of every connector given to the installation's teams may be together, as JSON: the signed identity names
 * the ones a person gets from their teams (`src/secrets/identity.mjs`, `MAX_CONNECTOR_CLAIM_BYTES`, the same number), and
 * whatever teams they are in, it can name them all. A give past it is refused; nothing is ever left out of an identity.
 */
export const MAX_GIVEN_CONNECTOR_BYTES = 1024;

/** Why a connector cannot be given, as `TENANT_ACCESS` says it (`src/tenant/service-servers.mjs`, `notGivableReason`). */
export type NotGivable = 'owned' | 'account' | 'service';

const TEXTS = {
  not_permitted: {
    en: 'Only an administrator of this installation gives a team a connector or takes it back.',
    it: 'Solo un amministratore di questa installazione può dare un connettore a un team o toglierlo.',
  },
  unknown_connector: {
    en: 'There is no connector with this name.',
    it: 'Non esiste un connettore con questo nome.',
  },
  owned: {
    en: 'This connector uses the account of one person, so a team cannot be given it.',
    it: 'Questo connettore usa l’account di una persona, quindi non si può dare a un team.',
  },
  account: {
    en: 'This connector reads and writes one account of its own, such as a mailbox or a messaging account, so a team cannot be given it.',
    it: 'Questo connettore legge e scrive un proprio account, come una casella di posta o un account di messaggistica, quindi non si può dare a un team.',
  },
  service: {
    en: 'This is part of Vera and not a connector: who uses it is decided by each person’s role.',
    it: 'Questo fa parte di Vera e non è un connettore: chi lo usa lo decide il ruolo di ciascuno.',
  },
  too_many: {
    en: 'The teams of this installation have been given as many connectors as they can be. Take one back before giving another.',
    it: 'Ai team di questa installazione sono stati dati tutti i connettori possibili. Toglietene uno prima di darne un altro.',
  },
  not_found: { en: 'Not found.', it: 'Non trovato.' },
  failed: { en: 'That did not work. Try again.', it: 'Non è andata a buon fine. Riprova.' },
} as const;

type Code = keyof typeof TEXTS;

export interface TeamGivesDeps
  extends Pick<
    TeamMethods,
    'findTeam' | 'listTeamGives' | 'listGivesOfKind' | 'giveToTeam' | 'takeFromTeam'
  > {
  isAdministrator: (user: IUser) => boolean;
  /** Whether the installation's configuration has a connector of this name. */
  hasConnector: (name: string) => Promise<boolean>;
  notGivable: (user: IUser, name: string) => NotGivable | undefined;
  language: (req: ServerRequest) => 'en' | 'it';
  recordAuditEntry?: RecordAuditEntry;
  auditFailClosed?: boolean;
}

type Handler = (req: ServerRequest, res: Response) => Promise<Response>;

export interface TeamGivesHandlers {
  list: Handler;
  give: Handler;
  take: Handler;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: Code,
  ) {
    super(code);
  }
}

const overBound = (names: string[]): boolean =>
  Buffer.byteLength(JSON.stringify(names)) > MAX_GIVEN_CONNECTOR_BYTES;

export interface DropGivesDeps
  extends Pick<TeamMethods, 'findTeam' | 'listGivesOfKind' | 'takeFromTeam'> {
  recordAuditEntry?: RecordAuditEntry;
}

/**
 * Takes back every gift of a connector `givable` does not answer for, so that a later connector of the same name reaches
 * nobody by itself. Each is recorded as the installation's own act. The caller judges on a configuration that loaded.
 */
export async function dropGives(
  deps: DropGivesDeps,
  givable: (name: string) => boolean,
): Promise<void> {
  for (const { tenantId, teamId, ref } of await deps.listGivesOfKind('connector')) {
    const id = String(teamId);
    if (givable(ref) || !(await deps.takeFromTeam(id, 'connector', ref))) {
      continue;
    }
    const team = await deps.findTeam(id);
    await recordSystemAuditEntry(
      deps.recordAuditEntry,
      {
        action: 'team.taken',
        severity: 'warning',
        actor: { type: 'system', name: 'configuration load' },
        target: { type: 'group', id, name: team?.name ?? '' },
        metadata: { kind: 'connector', ref },
        tenantId,
      },
      '[tenant/team-gives]',
    );
  }
}

export function createTeamGives(deps: TeamGivesDeps): TeamGivesHandlers {
  const emit = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    failClosed: deps.auditFailClosed,
    logPrefix: '[tenant/team-gives]',
  });

  const handle =
    (run: Handler): Handler =>
    async (req, res) => {
      try {
        return await run(req, res);
      } catch (error) {
        const refusal = error instanceof Refusal ? error : new Refusal(500, 'failed');
        if (refusal !== error) {
          logger.error('[tenant/team-gives] a request failed', error);
        }
        return res
          .status(refusal.status)
          .json({ code: refusal.code, message: TEXTS[refusal.code][deps.language(req)] });
      }
    };

  /** The open team of the request, for an administrator of the installation alone. */
  async function asked(req: ServerRequest) {
    const user = req.user as IUser;
    if (!deps.isAdministrator(user)) {
      throw new Refusal(403, 'not_permitted');
    }
    const { teamId, name } = req.params as { teamId: string; name?: string };
    const team = await deps.findTeam(teamId);
    if (team == null) {
      throw new Refusal(404, 'not_found');
    }
    return { user, team, teamId: String(team._id), name: name ?? '' };
  }

  const givenNames = async (): Promise<string[]> => [
    ...new Set((await deps.listGivesOfKind('connector')).map(({ ref }) => ref)),
  ];

  const audit = (
    req: ServerRequest,
    action: 'team.given' | 'team.taken',
    team: { _id: unknown; name?: string },
    ref: string,
  ) =>
    emit(req, {
      action,
      severity: 'warning',
      target: { type: 'group', id: String(team._id), name: team.name ?? '' },
      metadata: { kind: 'connector', ref },
    });

  return {
    list: handle(async (req, res) => {
      const { teamId } = await asked(req);
      const gives = await deps.listTeamGives([teamId]);
      return res.json({
        connectors: gives.map(({ ref, givenBy, givenAt }) => ({ name: ref, givenBy, givenAt })),
      });
    }),

    give: handle(async (req, res) => {
      const { user, team, teamId, name } = await asked(req);
      if (!(await deps.hasConnector(name))) {
        throw new Refusal(404, 'unknown_connector');
      }
      const reason = deps.notGivable(user, name);
      if (reason !== undefined) {
        throw new Refusal(409, reason);
      }
      if (overBound([...new Set([...(await givenNames()), name])])) {
        throw new Refusal(409, 'too_many');
      }
      if (await deps.giveToTeam(teamId, 'connector', name, String(user._id ?? user.id))) {
        /* Two giving at once: whichever finds the bound passed takes its own back. */
        if (overBound(await givenNames())) {
          await deps.takeFromTeam(teamId, 'connector', name);
          throw new Refusal(409, 'too_many');
        }
        await audit(req, 'team.given', team, name);
      }
      return res.json({ name });
    }),

    take: handle(async (req, res) => {
      const { team, teamId, name } = await asked(req);
      if (!(await deps.takeFromTeam(teamId, 'connector', name))) {
        throw new Refusal(404, 'not_found');
      }
      await audit(req, 'team.taken', team, name);
      return res.json({ name });
    }),
  };
}
