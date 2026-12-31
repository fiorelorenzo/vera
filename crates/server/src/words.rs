//! Every text the server writes to a person, on its pages and in its mails, in Italian and English. A text that one
//! language lacks does not compile. `{…}` is where a name goes.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Italian,
    English,
}

impl Language {
    /// The first language of the browser that the product speaks, by the weight it gives each, otherwise English.
    pub fn of(accept: Option<&str>) -> Self {
        let mut best = (0.0_f32, Self::English);
        for part in accept.unwrap_or_default().split(',') {
            let mut pieces = part.split(';');
            let tag = pieces.next().unwrap_or_default().trim();
            let weight = pieces
                .find_map(|piece| piece.trim().strip_prefix("q=")?.parse().ok())
                .unwrap_or(1.0);
            let primary = tag.split('-').next().unwrap_or_default();
            if let Some(language) = Self::from_code(primary)
                && weight > best.0
            {
                best = (weight, language);
            }
        }
        best.1
    }

    pub fn from_code(code: &str) -> Option<Self> {
        if code.eq_ignore_ascii_case("it") {
            Some(Self::Italian)
        } else if code.eq_ignore_ascii_case("en") {
            Some(Self::English)
        } else {
            None
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::Italian => "it",
            Self::English => "en",
        }
    }

    pub fn words(self) -> &'static Words {
        match self {
            Self::Italian => &ITALIAN,
            Self::English => &ENGLISH,
        }
    }
}

pub struct Words {
    pub invited_team: &'static str,
    pub invited_account: &'static str,
    pub invited_by: &'static str,
    pub invited_address: &'static str,
    pub one_person: &'static str,
    pub people: &'static str,
    pub as_admin: &'static str,
    pub as_member: &'static str,
    pub as_guest: &'static str,
    pub pays: &'static str,
    pub pays_detail: &'static str,
    pub team_sees: &'static str,
    pub guest_sees: &'static str,
    pub stays_yours: &'static str,
    pub own_space: &'static str,
    pub own_space_detail: &'static str,
    pub your_name: &'static str,
    pub join_space: &'static str,
    pub create_account: &'static str,
    pub passkey_explained: &'static str,
    pub have_account: &'static str,
    pub with_passkey: &'static str,
    pub continue_with: &'static str,
    pub sign_in_title: &'static str,
    pub sign_in_detail: &'static str,
    pub account_title: &'static str,
    pub account_detail: &'static str,
    pub add_passkey: &'static str,
    pub join_outside: &'static str,
    pub done_title: &'static str,
    pub back_to_app: &'static str,
    pub now_sign_in: &'static str,
    pub way_added: &'static str,
    pub open_app: &'static str,
    pub gone_title: &'static str,
    pub gone_detail: &'static str,
    pub start_title: &'static str,
    pub start_detail: &'static str,
    pub page_over_title: &'static str,
    pub page_over_detail: &'static str,
    pub refused_title: &'static str,
    pub terms: &'static str,
    pub privacy: &'static str,
    pub not_written: &'static str,
    pub needs_script: &'static str,
    // What went wrong, with what to do.
    pub gone: &'static str,
    pub taken: &'static str,
    pub other_address: &'static str,
    pub cancelled: &'static str,
    pub unsupported: &'static str,
    pub passkey_refused: &'static str,
    pub name_needed: &'static str,
    pub later: &'static str,
    pub again: &'static str,
    pub outside_unknown: &'static str,
    pub outside_unverified: &'static str,
    pub outside_elsewhere: &'static str,
    pub outside_already: &'static str,
    pub outside_refused: &'static str,
    pub not_here: &'static str,
    pub fault: &'static str,
    // The mail of an invitation.
    pub mail_team_subject: &'static str,
    pub mail_account_subject: &'static str,
    pub mail_team: &'static str,
    pub mail_account: &'static str,
    pub mail_open: &'static str,
    pub mail_lasts: &'static str,
}

const ITALIAN: Words = Words {
    invited_team: "{space} ti ha invitato",
    invited_account: "Ti hanno invitato in Vera",
    invited_by: "Invito di {by} per {email}",
    invited_address: "Invito per {email}",
    one_person: "1 persona",
    people: "{n} persone",
    as_admin: "Entri come amministratore",
    as_member: "Entri come membro",
    as_guest: "Entri come ospite",
    pays: "Utilizzo a carico di {space}",
    pays_detail: "Solo per i lavori di questo spazio",
    team_sees: "Il team vede i lavori di questo spazio",
    guest_sees: "Vedi solo ciò che viene condiviso con te",
    stays_yours: "Chat, password e spazio personale restano solo tuoi",
    own_space: "Il tuo spazio è solo tuo",
    own_space_detail: "Nessun altro vede le tue chat",
    your_name: "Il tuo nome",
    join_space: "Entra nello spazio",
    create_account: "Crea l'account",
    passkey_explained: "Si crea una passkey: per accedere usi l'impronta, il volto o il PIN del dispositivo, senza password.",
    have_account: "Questo indirizzo ha già un account. Accedi per entrare.",
    with_passkey: "Accedi con una passkey",
    continue_with: "Continua con {provider}",
    sign_in_title: "Accedi a Vera",
    sign_in_detail: "Dopo l'accesso torni nell'app.",
    account_title: "Aggiungi un modo per accedere",
    account_detail: "Account {email}. Aggiungilo solo se è il tuo.",
    add_passkey: "Aggiungi una passkey",
    join_outside: "Collega {provider}",
    done_title: "Fatto",
    back_to_app: "Torna in Vera per continuare.",
    now_sign_in: "Ora apri Vera e accedi.",
    way_added: "Il nuovo modo di accedere è pronto.",
    open_app: "Apri Vera",
    gone_title: "Questo invito non è più valido",
    gone_detail: "Un invito vale 7 giorni e funziona una volta. Chiedi a chi ti ha invitato di mandarne uno nuovo.",
    start_title: "Inizia dall'app",
    start_detail: "Apri Vera e premi Accedi.",
    page_over_title: "Questa pagina non è più valida",
    page_over_detail: "Torna in Vera e riprova.",
    refused_title: "Accesso non riuscito",
    terms: "Termini",
    privacy: "Privacy",
    not_written: "Questo testo non è ancora stato scritto.",
    needs_script: "Per continuare serve JavaScript.",
    gone: "Questa pagina non è più valida. Torna in Vera o richiedi un nuovo invito.",
    taken: "Questo indirizzo ha già un account. Accedi a quell'account: ricarica la pagina.",
    other_address: "Questo invito è per un altro indirizzo. Accedi con l'account di quell'indirizzo.",
    cancelled: "La passkey non è stata usata. Premi di nuovo il pulsante.",
    unsupported: "Questo browser non supporta le passkey. Apri il link in un browser aggiornato.",
    passkey_refused: "Questa passkey non è stata riconosciuta. Riprova con un'altra o usa un altro modo per accedere.",
    name_needed: "Scrivi il tuo nome, su una riga e di 100 caratteri al massimo.",
    later: "Troppi tentativi. Aspetta un minuto e riprova.",
    again: "La pagina è aperta da troppo tempo. Premi di nuovo il pulsante.",
    outside_unknown: "Nessun account è collegato a questo accesso. Accedi con la passkey e poi collegalo dall'app, o apri il tuo invito.",
    outside_unverified: "Il servizio esterno non ha verificato l'indirizzo. Usa una passkey.",
    outside_elsewhere: "Questo accesso esterno è già collegato a un altro account.",
    outside_already: "Questo account ha già un accesso esterno di questo tipo.",
    outside_refused: "Il servizio esterno non ha confermato chi sei. Torna indietro e riprova.",
    not_here: "La richiesta non arriva da questa pagina. Ricaricala e riprova.",
    fault: "Qualcosa non ha funzionato. Riprova tra poco.",
    mail_team_subject: "{by} ti ha invitato in {space}",
    mail_account_subject: "Il tuo invito a Vera",
    mail_team: "{by} ti ha invitato nello spazio {space} su Vera.",
    mail_account: "Ti hanno invitato a creare un account su Vera.",
    mail_open: "Apri l'invito",
    mail_lasts: "L'invito vale 7 giorni e funziona una volta sola. Se non lo aspettavi, ignora questa mail.",
};

const ENGLISH: Words = Words {
    invited_team: "{space} invited you",
    invited_account: "You are invited to Vera",
    invited_by: "Invitation from {by} for {email}",
    invited_address: "Invitation for {email}",
    one_person: "1 person",
    people: "{n} people",
    as_admin: "You join as an administrator",
    as_member: "You join as a member",
    as_guest: "You join as a guest",
    pays: "{space} pays for usage",
    pays_detail: "Only for work in this space",
    team_sees: "The team sees the work in this space",
    guest_sees: "You see only what is shared with you",
    stays_yours: "Chats, passwords and your personal space stay yours",
    own_space: "Your space is yours alone",
    own_space_detail: "Nobody else sees your chats",
    your_name: "Your name",
    join_space: "Join the space",
    create_account: "Create the account",
    passkey_explained: "A passkey is created: you sign in with your fingerprint, face or device PIN, with no password.",
    have_account: "This address already has an account. Sign in to join.",
    with_passkey: "Sign in with a passkey",
    continue_with: "Continue with {provider}",
    sign_in_title: "Sign in to Vera",
    sign_in_detail: "After signing in you return to the app.",
    account_title: "Add a way to sign in",
    account_detail: "Account {email}. Add it only if it is yours.",
    add_passkey: "Add a passkey",
    join_outside: "Join {provider}",
    done_title: "Done",
    back_to_app: "Return to Vera to go on.",
    now_sign_in: "Now open Vera and sign in.",
    way_added: "The new way to sign in is ready.",
    open_app: "Open Vera",
    gone_title: "This invitation is no longer valid",
    gone_detail: "An invitation lasts 7 days and works once. Ask whoever invited you to send a new one.",
    start_title: "Start from the app",
    start_detail: "Open Vera and press Sign in.",
    page_over_title: "This page is no longer valid",
    page_over_detail: "Return to Vera and try again.",
    refused_title: "Sign-in did not work",
    terms: "Terms",
    privacy: "Privacy",
    not_written: "This text has not been written yet.",
    needs_script: "JavaScript is needed to go on.",
    gone: "This page is no longer valid. Return to Vera or ask for a new invitation.",
    taken: "This address already has an account. Sign in to it: reload the page.",
    other_address: "This invitation is for another address. Sign in with the account of that address.",
    cancelled: "The passkey was not used. Press the button again.",
    unsupported: "This browser has no passkeys. Open the link in an up-to-date browser.",
    passkey_refused: "This passkey was not accepted. Try another one, or another way to sign in.",
    name_needed: "Write your name, on one line and 100 characters at most.",
    later: "Too many tries. Wait a minute and try again.",
    again: "The page has been open too long. Press the button again.",
    outside_unknown: "No account is joined to this sign-in. Sign in with your passkey and join it from the app, or open your invitation.",
    outside_unverified: "The outside service has not verified the address. Use a passkey.",
    outside_elsewhere: "This outside sign-in is already joined to another account.",
    outside_already: "This account already has an outside sign-in of this kind.",
    outside_refused: "The outside service did not confirm who you are. Go back and try again.",
    not_here: "The request does not come from this page. Reload it and try again.",
    fault: "Something did not work. Try again shortly.",
    mail_team_subject: "{by} invited you to {space}",
    mail_account_subject: "Your invitation to Vera",
    mail_team: "{by} invited you to the space {space} on Vera.",
    mail_account: "You are invited to create an account on Vera.",
    mail_open: "Open the invitation",
    mail_lasts: "The invitation lasts 7 days and works once. If you did not expect it, ignore this mail.",
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_language_is_the_one_the_browser_prefers() {
        let cases = [
            (Some("it-IT,it;q=0.9,en;q=0.8"), Language::Italian),
            (Some("fr-FR, it;q=0.5, en;q=0.7"), Language::English),
            (Some("de, IT;q=0.3"), Language::Italian),
            (Some("de"), Language::English),
            (None, Language::English),
        ];
        for (header, expected) in cases {
            assert_eq!(Language::of(header), expected, "{header:?}");
        }
    }
}
