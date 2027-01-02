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
    pub invited_how: &'static str,
    pub no_app: &'static str,
    pub sign_in_title: &'static str,
    pub sign_in_detail: &'static str,
    pub finger_title: &'static str,
    pub finger_detail: &'static str,
    pub use_finger: &'static str,
    pub program_asks: &'static str,
    pub done_title: &'static str,
    pub back_to_app: &'static str,
    pub open_app: &'static str,
    pub gone_title: &'static str,
    pub gone_detail: &'static str,
    pub start_title: &'static str,
    pub start_detail: &'static str,
    pub refused_title: &'static str,
    pub terms: &'static str,
    pub privacy: &'static str,
    pub not_written: &'static str,
    pub needs_script: &'static str,
    pub gone: &'static str,
    pub cancelled: &'static str,
    pub unsupported: &'static str,
    pub passkey_refused: &'static str,
    pub passkey_unknown: &'static str,
    pub later: &'static str,
    pub again: &'static str,
    pub already_here: &'static str,
    pub not_here: &'static str,
    pub wrong_code: &'static str,
    pub fault: &'static str,
    pub back_title: &'static str,
    pub back_detail: &'static str,
    pub your_email: &'static str,
    pub your_code: &'static str,
    pub use_code: &'static str,
    pub new_passkey_title: &'static str,
    pub new_passkey_detail: &'static str,
    pub remove_others: &'static str,
    pub numbers_subject: &'static str,
    pub numbers: &'static str,
    pub numbers_more: &'static str,
    pub mail_team_subject: &'static str,
    pub mail_account_subject: &'static str,
    pub mail_team: &'static str,
    pub mail_account: &'static str,
    pub mail_open: &'static str,
    pub mail_lasts: &'static str,
    pub notice_device_subject: &'static str,
    pub notice_ways_subject: &'static str,
    pub notice_device: &'static str,
    pub notice_new_device: &'static str,
    pub notice_new_not_you: &'static str,
    pub notice_admitted: &'static str,
    pub notice_computer: &'static str,
    pub notice_passkey_added: &'static str,
    pub notice_passkey_removed: &'static str,
    pub notice_code_used: &'static str,
    pub notice_codes_made: &'static str,
    pub notice_not_you: &'static str,
    pub stripped: &'static str,
    pub stripped_not_you: &'static str,
    pub removed_devices: &'static str,
    pub removed_computers: &'static str,
    pub removed_passkeys: &'static str,
    pub removed_outside: &'static str,
}

const ITALIAN: Words = Words {
    invited_team: "{space} ti ha invitato",
    invited_account: "Ti hanno invitato in Vera",
    invited_by: "Invito di {by}",
    invited_how: "Apri Vera ed entra con {email}.",
    no_app: "Se Vera non si apre, installala e torna qui da questo link.",
    sign_in_title: "Entra con l'impronta",
    sign_in_detail: "Poi torni in Vera.",
    finger_title: "Salva l'impronta",
    finger_detail: "La prossima volta entri con un tocco, senza codici.",
    use_finger: "Usa l'impronta",
    program_asks: "Un programma di questo computer, non l'app di Vera, chiede di accedere a tuo nome come nuovo dispositivo. Si chiama «{name}». Continua solo se l'hai avviato tu.",
    done_title: "Fatto",
    back_to_app: "Torna in Vera per continuare.",
    open_app: "Apri Vera",
    gone_title: "Questo invito non è più valido",
    gone_detail: "Un invito vale 7 giorni e funziona una volta. Chiedi a chi ti ha invitato di mandarne uno nuovo.",
    start_title: "Inizia dall'app",
    start_detail: "Apri Vera e premi il pulsante per entrare.",
    refused_title: "Non è andata",
    terms: "Termini",
    privacy: "Privacy",
    not_written: "Questo testo non è ancora stato scritto.",
    needs_script: "Per continuare serve JavaScript.",
    gone: "Questa pagina non è più valida. Torna in Vera e riprova.",
    cancelled: "L'impronta non è stata usata. Premi di nuovo il pulsante.",
    unsupported: "Questo browser non sa usare l'impronta. Aggiornalo e riprova.",
    passkey_refused: "L'impronta non è stata riconosciuta. Riprova, o torna in Vera ed entra con la mail.",
    passkey_unknown: "Nessun account di Vera usa questa impronta. Torna in Vera ed entra con la mail.",
    later: "Troppi tentativi. Aspetta un minuto e riprova.",
    again: "La pagina è aperta da troppo tempo. Premi di nuovo il pulsante.",
    already_here: "Questo dispositivo ha già l'impronta per questo account.",
    not_here: "La richiesta non arriva da questa pagina. Ricaricala e riprova.",
    wrong_code: "Mail o codice non corretti. Un codice vale una volta.",
    fault: "Qualcosa non ha funzionato. Riprova tra poco.",
    back_title: "Rientra con un codice",
    back_detail: "Per quando non hai più la tua mail. Il codice è uno di quelli che hai salvato.",
    your_email: "La tua mail",
    your_code: "Codice di recupero",
    use_code: "Entra",
    new_passkey_title: "Salva l'impronta",
    new_passkey_detail: "Il codice è giusto. Salva ora l'impronta con cui entrerai da qui in poi.",
    remove_others: "Scollega anche tutto il resto: ogni altro modo di entrare, dispositivo e computer",
    numbers_subject: "{code} è il tuo codice per Vera",
    numbers: "{code} è il codice per entrare in Vera.",
    numbers_more: "Vale 10 minuti, solo nell'app che l'ha chiesto. Se non l'hai chiesto tu, ignora questa mail: senza il codice non entra nessuno. Non darlo a nessuno.",
    mail_team_subject: "{by} ti ha invitato in {space}",
    mail_account_subject: "Il tuo invito a Vera",
    mail_team: "{by} ti ha invitato nello spazio {space} su Vera.",
    mail_account: "Ti hanno invitato a usare Vera.",
    mail_open: "Apri l'invito",
    mail_lasts: "In Vera entra con questo indirizzo. L'invito vale 7 giorni. Se non lo aspettavi, ignora questa mail.",
    notice_device_subject: "Nuovo accesso al tuo account Vera",
    notice_ways_subject: "I modi di accedere al tuo account Vera sono cambiati",
    notice_device: "Il dispositivo «{name}» ha effettuato l'accesso al tuo account.",
    notice_new_device: "Il dispositivo «{name}» è entrato nel tuo account con la tua mail. Password e account collegati restano chiusi per lui per 7 giorni: se è tuo, puoi aprirglieli da un tuo dispositivo.",
    notice_new_not_you: "Se non sei stato tu, apri Vera su un tuo dispositivo e scollegalo, poi metti al sicuro la tua mail.",
    notice_admitted: "Hai aperto password e account collegati al dispositivo «{name}».",
    notice_computer: "Il computer «{name}» è entrato nel tuo account.",
    notice_passkey_added: "Un'impronta nuova può entrare nel tuo account.",
    notice_passkey_removed: "Un'impronta è stata tolta dal tuo account.",
    notice_code_used: "Un codice di recupero è stato usato per rientrare nel tuo account.",
    notice_codes_made: "Sono stati creati nuovi codici di recupero. Quelli di prima non valgono più.",
    notice_not_you: "Se non sei stato tu, apri Vera su un tuo dispositivo, scollega quelli che non conosci e togli le impronte che non riconosci.",
    stripped: "Un codice di recupero ha tolto ogni altro modo di entrare nel tuo account e ha scollegato tutti i dispositivi.",
    stripped_not_you: "Se non sei stato tu, usa adesso un altro dei tuoi codici, spunta la casella che scollega tutto il resto e, dopo 7 giorni, crea nuovi codici.",
    removed_devices: "Dispositivi scollegati: {list}",
    removed_computers: "Computer rimossi: {list}",
    removed_passkeys: "Impronte tolte: {n}",
    removed_outside: "Accessi esterni tolti: {n}",
};

const ENGLISH: Words = Words {
    invited_team: "{space} invited you",
    invited_account: "You are invited to Vera",
    invited_by: "Invitation from {by}",
    invited_how: "Open Vera and get in with {email}.",
    no_app: "If Vera does not open, install it and come back here from this link.",
    sign_in_title: "Sign in with your fingerprint",
    sign_in_detail: "Then you return to Vera.",
    finger_title: "Save your fingerprint",
    finger_detail: "Next time you get in with one touch, with no numbers.",
    use_finger: "Use your fingerprint",
    program_asks: "A program on this computer, not the Vera app, is asking to sign in as you, as a new device. It calls itself “{name}”. Go on only if you started it.",
    done_title: "Done",
    back_to_app: "Return to Vera to go on.",
    open_app: "Open Vera",
    gone_title: "This invitation is no longer valid",
    gone_detail: "An invitation lasts 7 days and works once. Ask whoever invited you to send a new one.",
    start_title: "Start from the app",
    start_detail: "Open Vera and press the button to get in.",
    refused_title: "That did not work",
    terms: "Terms",
    privacy: "Privacy",
    not_written: "This text has not been written yet.",
    needs_script: "JavaScript is needed to go on.",
    gone: "This page is no longer valid. Return to Vera and try again.",
    cancelled: "The fingerprint was not used. Press the button again.",
    unsupported: "This browser cannot use a fingerprint. Update it and try again.",
    passkey_refused: "The fingerprint was not accepted. Try again, or return to Vera and get in by mail.",
    passkey_unknown: "No account of Vera uses this fingerprint. Return to Vera and get in by mail.",
    later: "Too many tries. Wait a minute and try again.",
    again: "The page has been open too long. Press the button again.",
    already_here: "This device already has a fingerprint for this account.",
    not_here: "The request does not come from this page. Reload it and try again.",
    wrong_code: "Wrong mail or code. A code works once.",
    fault: "Something did not work. Try again shortly.",
    back_title: "Get back in with a code",
    back_detail: "For when you no longer have your mailbox. The code is one of those you saved.",
    your_email: "Your email",
    your_code: "Recovery code",
    use_code: "Continue",
    new_passkey_title: "Save your fingerprint",
    new_passkey_detail: "The code is right. Save now the fingerprint you will get in with from here on.",
    remove_others: "Also remove everything else: every other way in, device and computer",
    numbers_subject: "{code} is your Vera code",
    numbers: "{code} is your code to get into Vera.",
    numbers_more: "It lasts 10 minutes, only in the app that asked for it. If you did not ask for it, ignore this mail: nobody gets in without the code. Give it to nobody.",
    mail_team_subject: "{by} invited you to {space}",
    mail_account_subject: "Your invitation to Vera",
    mail_team: "{by} invited you to the space {space} on Vera.",
    mail_account: "You are invited to use Vera.",
    mail_open: "Open the invitation",
    mail_lasts: "In Vera, get in with this address. The invitation lasts 7 days. If you did not expect it, ignore this mail.",
    notice_device_subject: "New sign-in to your Vera account",
    notice_ways_subject: "The ways into your Vera account changed",
    notice_device: "The device \"{name}\" signed in to your account.",
    notice_new_device: "The device \"{name}\" got into your account with your mail. Passwords and connected accounts stay closed to it for 7 days: if it is yours, you can open them to it from a device of yours.",
    notice_new_not_you: "If this was not you, open Vera on a device of yours and sign it out, then make your mailbox safe.",
    notice_admitted: "You opened passwords and connected accounts to the device \"{name}\".",
    notice_computer: "The computer \"{name}\" was let into your account.",
    notice_passkey_added: "A new fingerprint can get into your account.",
    notice_passkey_removed: "A fingerprint was removed from your account.",
    notice_code_used: "A recovery code was used to get back into your account.",
    notice_codes_made: "New recovery codes were made. The ones before no longer work.",
    notice_not_you: "If this was not you, open Vera on a device of yours, sign out those you do not know and remove the fingerprints you do not recognise.",
    stripped: "A recovery code removed every other way into your account and signed out every device.",
    stripped_not_you: "If this was not you, use another of your codes now, tick the box that removes everything else and, after 7 days, make new codes.",
    removed_devices: "Devices signed out: {list}",
    removed_computers: "Computers removed: {list}",
    removed_passkeys: "Fingerprints removed: {n}",
    removed_outside: "Outside sign-ins removed: {n}",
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
