/** The double of the team routes, on the table the head's real routers run too (`client/test/teamsContract.js`). */
import type { DoubleTeam, DoubleWho } from '../../../../test/teamsDouble';
import { builtInRoles, createTeamsDouble, hex } from '../../../../test/teamsDouble';
import { LISTED, PEOPLE, SCENARIOS, TEAM_NAME, runScenario } from '../../../../test/teamsContract';

const accounts: Record<string, DoubleWho> = Object.fromEntries(
  Object.entries(PEOPLE).map(([name, may], at) => [
    name,
    { userId: hex(at + 1), name, email: `${name}@example.com`, ...may } as DoubleWho,
  ]),
);
const joinedAt = '2026-12-01T10:00:00.000Z';
const member = (name: string, ...roles: string[]) => {
  const { userId, email } = accounts[name];
  return { userId, name, email, roles, joinedAt };
};
const teamOf = (id: string, kind: 'home' | 'made', people: DoubleTeam['people']): DoubleTeam => ({
  id,
  kind,
  name: kind === 'home' ? 'Home' : TEAM_NAME,
  roles: builtInRoles(),
  people,
  invitations: [],
  owns: [],
});

function adapter() {
  let double = createTeamsDouble({ me: accounts.ada });
  return {
    async world(owner: string) {
      const home = teamOf(
        hex(90),
        'home',
        Object.keys(accounts)
          .filter((name) => !accounts[name].person)
          .map((name) => member(name)),
      );
      const team = teamOf(hex(100), 'made', [
        member(owner, 'owner'),
        member('dan', 'administrator'),
        member('cyn', 'member'),
      ]);
      double = createTeamsDouble({
        me: accounts.ada,
        teams: [home, team],
        accounts: Object.values(accounts).map((account) => account.email),
        listed: [LISTED],
      });
      return {
        team: team.id,
        home: home.id,
        ...Object.fromEntries(
          Object.keys(accounts).map((name) => [`user.${name}`, accounts[name].userId]),
        ),
      };
    },
    async call(who: string | null, method: string, path: string, body?: unknown) {
      const answer = double.handle(method, path, body, who ? accounts[who] : undefined);
      return { status: answer.status, body: answer.body, headers: answer.headers ?? {} };
    },
    async token(email: string) {
      return double.token(email);
    },
  };
}

it.each(SCENARIOS)('$name', async (scenario) => {
  await runScenario(adapter(), scenario, expect);
});
