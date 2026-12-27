import { AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import {
  NO_PEOPLE_CHANGES,
  addPeople,
  applyPeopleChanges,
  changePerson,
  changesSince,
  removePerson,
} from '../audienceDraft';
import { computeShareChanges, principalKey } from '../shareChanges';

const person = (id: string, over: Partial<TPrincipal> = {}): TPrincipal => ({
  type: PrincipalType.USER,
  id,
  idOnTheSource: id,
  name: id,
  accessRoleId: AccessRoleIds.AGENT_VIEWER,
  ...over,
});

describe('audienceDraft', () => {
  it('keeps every edit over a list read again, without giving back or taking away what changed elsewhere', () => {
    const before = [person('ann'), person('zed'), person('bea')];
    let changes = addPeople(NO_PEOPLE_CHANGES, before, [person('cal')], principalKey);
    changes = removePerson(changes, before, 'user-bea', principalKey);
    changes = changePerson(changes, 'user-ann', { accessRoleId: AccessRoleIds.AGENT_EDITOR });

    /* Elsewhere meanwhile: zed was taken off, dan was added. */
    const after = [person('ann'), person('bea'), person('dan')];
    const shown = applyPeopleChanges(after, changes, principalKey);
    expect(shown.map((p) => p.id)).toEqual(['ann', 'dan', 'cal']);

    const { updated, removed } = computeShareChanges(after, shown);
    expect(updated.map((p) => [p.id, p.accessRoleId])).toEqual([
      ['ann', AccessRoleIds.AGENT_EDITOR],
      ['cal', AccessRoleIds.AGENT_VIEWER],
    ]);
    expect(removed.map((p) => p.id)).toEqual(['bea']);
  });

  it('does not add twice a person listed under the directory’s id and found under the local one', () => {
    const held = [person('u1', { idOnTheSource: 'entra-oid-abc' })];
    const changes = changePerson<TPrincipal>(NO_PEOPLE_CHANGES, 'user-u1', {
      accessRoleId: AccessRoleIds.AGENT_EDITOR,
    });
    const picked = addPeople(changes, held, [person('u1')], principalKey);
    const shown = applyPeopleChanges(held, picked, principalKey);

    expect(shown).toHaveLength(1);
    expect(shown[0].accessRoleId).toBe(AccessRoleIds.AGENT_EDITOR);
  });

  it('leaves nothing to write for a person taken off and picked again', () => {
    const held = [person('ann')];
    const taken = removePerson(NO_PEOPLE_CHANGES, held, 'user-ann', principalKey);
    const back = addPeople(taken, held, [person('ann')], principalKey);

    expect(computeShareChanges(held, applyPeopleChanges(held, back, principalKey))).toEqual({
      updated: [],
      removed: [],
    });
  });

  it('keeps of an edit made during a save only what that save did not hold', () => {
    const held = [person('ann'), person('zed')];
    const people = removePerson(
      addPeople(NO_PEOPLE_CHANGES, held, [person('bob')], principalKey),
      held,
      'user-zed',
      principalKey,
    );
    const sent: { people: typeof people; anyone?: boolean; files?: boolean } = {
      people,
      anyone: true,
      files: false,
    };
    const now = {
      ...sent,
      files: true,
      people: addPeople(people, held, [person('cal')], principalKey),
    };

    const left = changesSince(now, sent);
    expect(left).toEqual({
      files: true,
      people: { added: [person('cal')], removed: [], changed: {} },
    });
    /* Elsewhere bob was taken off and zed given back: neither is undone by the next save. */
    const shown = applyPeopleChanges([person('ann'), person('zed')], left.people, principalKey);
    expect(shown.map((p) => p.id)).toEqual(['ann', 'zed', 'cal']);
    expect(changesSince(sent, sent)).toEqual({ people: NO_PEOPLE_CHANGES });
  });
});
