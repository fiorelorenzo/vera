//! The one function that decides who may do what. The rules of the database are a second wall behind it.

use vera_protocol::{Reach, Role};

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

/// What a person is to one record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Who {
    /// Their role in the space of the record, or `None` when they are not in it.
    pub role: Option<Role>,
    pub author: bool,
    /// It was opened to them by name. It counts for a guest, who sees nothing else.
    pub opened: bool,
}

pub fn allows(who: Who, reach: Reach, action: Action) -> bool {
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

#[cfg(test)]
mod tests {
    use super::*;

    const ROLES: [Role; 4] = [Role::Owner, Role::Admin, Role::Member, Role::Guest];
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
}
