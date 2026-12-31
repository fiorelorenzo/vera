//! The one function that decides who may do what. The rules of the database are a second wall behind it.

/// What a person is in a space. A person's own space has one owner and nobody else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Owner,
    Admin,
    Member,
    /// Sees only what was opened to them. Has no agent and no tool.
    Guest,
}

/// Who else in the space may see a record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// Its author alone. Not the administrator either.
    Private,
    /// The members of the space.
    Space,
    /// The members and the guests.
    Opened,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Read,
    Write,
    /// People, limits and rules of the space.
    Manage,
}

/// `role` is what the person is in the space of the record, or `None` when they are not in it.
pub fn allows(role: Option<Role>, author: bool, reach: Reach, action: Action) -> bool {
    let Some(role) = role else { return false };
    match action {
        Action::Manage => matches!(role, Role::Owner | Role::Admin),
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
    const ACTIONS: [Action; 3] = [Action::Read, Action::Write, Action::Manage];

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
    fn nobody_reads_the_private_chat_of_somebody_else() {
        for role in ROLES {
            assert!(!allows(Some(role), false, Reach::Private, Action::Read));
            assert!(!allows(Some(role), false, Reach::Private, Action::Write));
        }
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
