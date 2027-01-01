//! The one function that decides who may do what. The rules of the database are a second wall behind it.

use vera_protocol::{Reach, Role, SpaceKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Read,
    Write,
    /// Show it to a guest, or stop.
    Open,
    /// People, limits and rules of the space, and what was shared in it.
    Manage,
    /// Change its reach.
    Share,
    /// Replace or remove what somebody added for others to use, and read the record of its use.
    Change,
}

/// What limits an agent that acts for a person. It never does more than they may, and less where they say so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    /// Reads and writes what its person may.
    AsPerson,
    Read,
    Nothing,
}

/// What a person is to one record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Who {
    /// Their role in the space of the record, or `None` when they are not in it.
    pub role: Option<Role>,
    pub author: bool,
    /// It was opened to them by name. It counts for a guest, who sees nothing else.
    pub opened: bool,
    /// The limit of the agent that acts for them. Nothing when it is the person.
    pub agent: Option<Limit>,
}

pub fn allows(who: Who, reach: Reach, action: Action) -> bool {
    // Showing to others, changing who sees and running a space stay with the person, whatever the limit.
    let within_limit = match who.agent {
        None => true,
        Some(Limit::AsPerson) => matches!(action, Action::Read | Action::Write),
        Some(Limit::Read) => action == Action::Read,
        Some(Limit::Nothing) => false,
    };
    if !within_limit {
        return false;
    }
    let Some(role) = who.role else { return false };
    if role == Role::Guest {
        return action == Action::Read && who.opened;
    }
    // Somebody else's private record is out of reach, or whoever runs the space could open it and read it.
    let within = who.author || reach != Reach::Private;
    match action {
        Action::Read | Action::Write | Action::Open => within,
        Action::Manage => within && matches!(role, Role::Owner | Role::Admin),
        Action::Share => who.author,
        // Its author, and whoever runs the space unless it is somebody's private record.
        Action::Change => {
            who.author || (reach != Reach::Private && matches!(role, Role::Owner | Role::Admin))
        }
    }
}

/// Who may invite somebody to a space as `as_role`: whoever runs a team. A personal space is of one person, and a team
/// is not given away by an invitation.
pub fn may_invite(role: Option<Role>, kind: SpaceKind, as_role: Role) -> bool {
    let who = Who {
        role,
        author: false,
        opened: false,
        agent: None,
    };
    kind == SpaceKind::Team && as_role != Role::Owner && allows(who, Reach::Space, Action::Manage)
}

/// Whether a job in a space of this kind may run on the model accounts of the person who started it. A team pays for
/// its own work: a person's subscription or key is never used for it, whoever asks.
pub fn pays_with_own_account(space: SpaceKind) -> bool {
    space == SpaceKind::Personal
}

/// Whether words may be answered on the model accounts of whoever the agent works for: only words that person wrote.
/// A conversation shared with a team never spends one person's plan on the team's words, so what anybody else writes
/// there does not reach the agent (`docs/experience.md`, Who pays).
pub fn answered_on_own_account(who: Who) -> bool {
    who.author && who.agent.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROLES: [Role; 4] = [Role::Owner, Role::Admin, Role::Member, Role::Guest];

    #[test]
    fn only_who_runs_a_team_invites_and_never_an_owner() {
        let roles = [
            None,
            Some(Role::Owner),
            Some(Role::Admin),
            Some(Role::Member),
            Some(Role::Guest),
        ];
        for role in roles {
            for kind in [SpaceKind::Personal, SpaceKind::Team] {
                for as_role in ROLES {
                    let runs = matches!(role, Some(Role::Owner | Role::Admin));
                    let expected = runs && kind == SpaceKind::Team && as_role != Role::Owner;
                    assert_eq!(
                        may_invite(role, kind, as_role),
                        expected,
                        "{role:?} {kind:?} {as_role:?}"
                    );
                }
            }
        }
    }
    const REACHES: [Reach; 2] = [Reach::Private, Reach::Space];
    const ACTIONS: [Action; 6] = [
        Action::Read,
        Action::Write,
        Action::Open,
        Action::Manage,
        Action::Share,
        Action::Change,
    ];
    const FLAGS: [bool; 2] = [false, true];

    fn who(role: Role, author: bool, opened: bool) -> Who {
        Who {
            role: Some(role),
            author,
            opened,
            agent: None,
        }
    }

    #[test]
    fn a_stranger_can_do_nothing() {
        for reach in REACHES {
            for action in ACTIONS {
                for author in FLAGS {
                    for opened in FLAGS {
                        // Also what they wrote themselves, before they were removed.
                        let stranger = Who {
                            role: None,
                            author,
                            opened,
                            agent: None,
                        };
                        assert!(!allows(stranger, reach, action));
                    }
                }
            }
        }
    }

    #[test]
    fn nobody_in_the_space_touches_the_private_chat_of_somebody_else() {
        for role in [Role::Owner, Role::Admin, Role::Member] {
            for action in ACTIONS {
                for opened in FLAGS {
                    assert!(!allows(who(role, false, opened), Reach::Private, action));
                }
            }
        }
    }

    #[test]
    fn what_somebody_added_to_a_space_is_changed_by_them_and_by_who_runs_it() {
        for (author, expected) in [
            (false, [true, true, false, false]),
            (true, [true, true, true, false]),
        ] {
            let may =
                ROLES.map(|role| allows(who(role, author, false), Reach::Space, Action::Change));
            assert_eq!(may, expected);
        }
    }

    #[test]
    fn a_guest_only_reads_what_was_opened_to_them() {
        for reach in REACHES {
            for action in ACTIONS {
                for author in FLAGS {
                    for opened in FLAGS {
                        let may = allows(who(Role::Guest, author, opened), reach, action);
                        assert_eq!(may, opened && action == Action::Read);
                    }
                }
            }
        }
    }

    #[test]
    fn whoever_writes_in_a_record_may_show_it_to_a_guest() {
        for role in ROLES {
            for reach in REACHES {
                for author in FLAGS {
                    let who = who(role, author, false);
                    let writes = allows(who, reach, Action::Write);
                    assert_eq!(allows(who, reach, Action::Open), writes);
                }
            }
        }
    }

    #[test]
    fn only_who_runs_the_space_manages_it() {
        let may = ROLES.map(|role| allows(who(role, false, false), Reach::Space, Action::Manage));
        assert_eq!(may, [true, true, false, false]);
    }

    #[test]
    fn only_its_author_says_who_else_sees_a_record() {
        for role in ROLES {
            for reach in REACHES {
                assert!(!allows(who(role, false, true), reach, Action::Share));
                let own = allows(who(role, true, false), reach, Action::Share);
                assert_eq!(own, role != Role::Guest);
            }
        }
    }

    #[test]
    fn an_agent_never_does_more_than_its_person_and_may_do_less() {
        for role in ROLES {
            for reach in REACHES {
                for action in ACTIONS {
                    for author in FLAGS {
                        for limit in [Limit::AsPerson, Limit::Read, Limit::Nothing] {
                            let person = who(role, author, true);
                            let agent = Who {
                                agent: Some(limit),
                                ..person
                            };
                            let may = allows(agent, reach, action);
                            assert!(!may || allows(person, reach, action));
                            let expected = allows(person, reach, action)
                                && match limit {
                                    Limit::AsPerson => {
                                        matches!(action, Action::Read | Action::Write)
                                    }
                                    Limit::Read => action == Action::Read,
                                    Limit::Nothing => false,
                                };
                            assert_eq!(may, expected, "{role:?} {reach:?} {action:?} {limit:?}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn only_the_words_of_who_the_agent_works_for_are_answered_on_their_own_accounts() {
        let theirs = who(Role::Member, true, true);
        assert!(answered_on_own_account(theirs));
        // A colleague in a conversation the team sees, or an agent writing for its person, spends nobody's plan.
        assert!(!answered_on_own_account(who(Role::Member, false, true)));
        assert!(!answered_on_own_account(Who {
            agent: Some(Limit::AsPerson),
            ..theirs
        }));
    }
}
