//! The one function that decides who may do what. The rules of the database are a second wall behind it.

use vera_protocol::{Reach, Role};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Read,
    Write,
    /// People, limits and rules of the space, and what was shared in it.
    Manage,
    /// Change who else may see it.
    Share,
    /// Replace or remove what somebody added for others to use, and read the record of its use.
    Change,
}

/// `role` is what the person is in the space of the record, or `None` when they are not in it.
pub fn allows(role: Option<Role>, author: bool, reach: Reach, action: Action) -> bool {
    let Some(role) = role else { return false };
    match action {
        // Somebody else's private record is out of reach, or whoever runs the space could open it and read it.
        Action::Manage => {
            matches!(role, Role::Owner | Role::Admin) && (author || reach != Reach::Private)
        }
        Action::Share => author && role != Role::Guest,
        // Its author, and whoever runs the space unless it is somebody's private record.
        Action::Change => {
            role != Role::Guest
                && (author
                    || (reach != Reach::Private && matches!(role, Role::Owner | Role::Admin)))
        }
        Action::Read => match reach {
            Reach::Private => author && role != Role::Guest,
            Reach::Space => role != Role::Guest,
            Reach::Opened => true,
        },
        Action::Write => role != Role::Guest && (author || reach != Reach::Private),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROLES: [Role; 4] = [Role::Owner, Role::Admin, Role::Member, Role::Guest];
    const REACHES: [Reach; 3] = [Reach::Private, Reach::Space, Reach::Opened];
    const ACTIONS: [Action; 5] = [
        Action::Read,
        Action::Write,
        Action::Manage,
        Action::Share,
        Action::Change,
    ];

    #[test]
    fn a_stranger_can_do_nothing() {
        for reach in REACHES {
            for action in ACTIONS {
                for author in [true, false] {
                    // Also what they wrote themselves, before they were removed.
                    assert!(!allows(None, author, reach, action));
                }
            }
        }
    }

    #[test]
    fn nobody_touches_the_private_chat_of_somebody_else() {
        for role in ROLES {
            for action in ACTIONS {
                assert!(!allows(Some(role), false, Reach::Private, action));
            }
        }
    }

    #[test]
    fn only_its_author_says_who_else_sees_a_record() {
        for role in ROLES {
            for reach in REACHES {
                assert!(!allows(Some(role), false, reach, Action::Share));
                let own = allows(Some(role), true, reach, Action::Share);
                assert_eq!(own, role != Role::Guest);
            }
        }
    }

    #[test]
    fn what_somebody_added_to_a_space_is_changed_by_them_and_by_who_runs_it() {
        let others = ROLES.map(|role| allows(Some(role), false, Reach::Space, Action::Change));
        assert_eq!(others, [true, true, false, false]);
        let own = ROLES.map(|role| allows(Some(role), true, Reach::Space, Action::Change));
        assert_eq!(own, [true, true, true, false]);
    }

    #[test]
    fn a_guest_only_reads_what_was_opened() {
        for reach in REACHES {
            for action in ACTIONS {
                let may = allows(Some(Role::Guest), false, reach, action);
                assert_eq!(may, reach == Reach::Opened && action == Action::Read);
            }
        }
    }

    #[test]
    fn only_who_runs_the_space_manages_it() {
        let may = ROLES.map(|role| allows(Some(role), false, Reach::Space, Action::Manage));
        assert_eq!(may, [true, true, false, false]);
    }
}
