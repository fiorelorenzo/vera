//! What the runner says to its person, in Italian and in English. A sentence one language lacks does not compile.

use std::path::{Path, PathBuf};
use vera_protocol::{FolderLook, Missing, NotShared};
use vera_runner::computer::{Unfit, join};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    English,
    Italian,
}

use Language::{English, Italian};

impl Language {
    /// The one of the terminal, as its variables say it.
    pub fn of_terminal() -> Self {
        let said = ["LC_ALL", "LC_MESSAGES", "LANG"]
            .into_iter()
            .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()));
        match said {
            Some(said) if said.starts_with("it") => Italian,
            _ => English,
        }
    }

    pub fn not_yet(self) -> &'static str {
        match self {
            English => "Vera does not connect computers of this system yet.",
            Italian => "Vera non collega ancora i computer con questo sistema.",
        }
    }

    pub fn bad_address(self, address: &str) -> String {
        match self {
            English => format!(
                "{address} is not the address of a Vera server. Write https:// and its name, with nothing after."
            ),
            Italian => format!(
                "{address} non è l'indirizzo di un server Vera. Scrivi https:// e il suo nome, senza altro dopo."
            ),
        }
    }

    pub fn not_ours(self, folder: &Path) -> String {
        let folder = folder.display();
        match self {
            English => format!(
                "{folder} holds other files. Give the runner a folder of its own with --data."
            ),
            Italian => format!(
                "{folder} contiene altri file. Dai al runner una cartella tutta sua con --data."
            ),
        }
    }

    pub fn already(self, server: &str, name: &str) -> String {
        match self {
            English => format!(
                "This computer is already connected to {server} as \"{name}\". To connect it again, remove it first: vera-runner remove"
            ),
            Italian => format!(
                "Questo computer è già collegato a {server} con il nome \"{name}\". Per collegarlo di nuovo, prima rimuovilo: vera-runner remove"
            ),
        }
    }

    pub fn cannot_join(self, server: &str, error: &join::Error) -> String {
        use join::Error;
        match (self, error) {
            (English, Error::Unreachable(why)) => {
                format!("{server} does not answer: {why}. Check the network and the address.")
            }
            (Italian, Error::Unreachable(why)) => {
                format!("{server} non risponde: {why}. Controlla la rete e l'indirizzo.")
            }
            (English, Error::NotVera) => {
                format!("What answers at {server} is not a Vera server.")
            }
            (Italian, Error::NotVera) => format!("A {server} non risponde un server Vera."),
            (English, Error::Version { theirs, ours }) if theirs > ours => format!(
                "{server} is newer than this runner. Install the runner of the server's version and try again."
            ),
            (Italian, Error::Version { theirs, ours }) if theirs > ours => format!(
                "{server} è più recente di questo runner. Installa il runner della versione del server e riprova."
            ),
            (English, Error::Version { .. }) => format!(
                "{server} is older than this runner. Update the server, or install the runner of its version."
            ),
            (Italian, Error::Version { .. }) => format!(
                "{server} è meno recente di questo runner. Aggiorna il server, oppure installa il runner della sua versione."
            ),
            (English, Error::Busy) => {
                "Too many tries from here. Wait a few minutes and try again.".to_owned()
            }
            (Italian, Error::Busy) => {
                "Troppi tentativi da qui. Aspetta qualche minuto e riprova.".to_owned()
            }
            (English, Error::Refused) => {
                "The request was refused in Vera. Nothing was connected.".to_owned()
            }
            (Italian, Error::Refused) => {
                "La richiesta è stata rifiutata in Vera. Non è stato collegato nulla.".to_owned()
            }
            (English, Error::Expired) => {
                "The code expired before it was confirmed. Run the command again for a new one."
                    .to_owned()
            }
            (Italian, Error::Expired) => {
                "Il codice è scaduto prima di essere confermato. Esegui di nuovo il comando per averne uno nuovo."
                    .to_owned()
            }
            (English, Error::Answered(status)) => {
                format!("{server} answered with error {status}. Try again in a while.")
            }
            (Italian, Error::Answered(status)) => {
                format!("{server} ha risposto con l'errore {status}. Riprova tra poco.")
            }
        }
    }

    pub fn no_service(self) -> &'static str {
        match self {
            English => {
                "There is no systemd for your user here, so the runner cannot keep itself running. Connect with --no-service and start \"vera-runner work\" with what starts your programs."
            }
            Italian => {
                "Qui non c'è systemd per il tuo utente, quindi il runner non può restare in esecuzione da solo. Collega con --no-service e avvia \"vera-runner work\" con ciò che avvia i tuoi programmi."
            }
        }
    }

    pub fn downloading(self, version: &str, done: u64, whole: Option<u64>) -> String {
        const MB: u64 = 1_000_000;
        let (done, whole) = (done / MB, whole.map(|whole| whole / MB));
        match (self, whole) {
            (English, Some(whole)) => format!("Downloading omp {version}: {done} of {whole} MB"),
            (Italian, Some(whole)) => format!("Scarico omp {version}: {done} di {whole} MB"),
            (English, None) => format!("Downloading omp {version}: {done} MB"),
            (Italian, None) => format!("Scarico omp {version}: {done} MB"),
        }
    }

    pub fn this_computer(self, name: &str, system: &str) -> String {
        match self {
            English => format!("This computer: {name}, {system}."),
            Italian => format!("Questo computer: {name}, {system}."),
        }
    }

    pub fn missing(self, missing: &Missing) -> String {
        let why = match (self, missing) {
            (English, Missing::Bubblewrap) => "bubblewrap is not installed".to_owned(),
            (Italian, Missing::Bubblewrap) => "bubblewrap non è installato".to_owned(),
            (English, Missing::Refused { why }) => {
                format!("the system did not let the protection be made ({why})")
            }
            (Italian, Missing::Refused { why }) => {
                format!("il sistema non ha permesso di creare la protezione ({why})")
            }
            (English, Missing::System { system }) => format!("not on {system} yet"),
            (Italian, Missing::System { system }) => format!("non ancora su {system}"),
            (English, Missing::Off | Missing::NewGitFolders | Missing::Unknown) => {
                "the protection is off".to_owned()
            }
            (Italian, Missing::Off | Missing::NewGitFolders | Missing::Unknown) => {
                "la protezione è disattivata".to_owned()
            }
        };
        match self {
            English => format!(
                "Commands are not isolated on this computer: {why}. Vera asks before running each command and making each change."
            ),
            Italian => format!(
                "Su questo computer i comandi non sono isolati: {why}. Vera chiede conferma prima di ogni comando e ogni modifica."
            ),
        }
    }

    pub fn apparmor(self, step: &str) -> String {
        match self {
            English => format!(
                "Ubuntu blocks bubblewrap with AppArmor. An administrator can allow it with these commands:\n\n{step}\n\nThen run: vera-runner stop && vera-runner start"
            ),
            Italian => format!(
                "Ubuntu blocca bubblewrap con AppArmor. Un amministratore può consentirlo con questi comandi:\n\n{step}\n\nPoi esegui: vera-runner stop && vera-runner start"
            ),
        }
    }

    pub fn code(self, server: &str, code: &str, minutes: u64) -> String {
        match self {
            English => format!(
                "Open Vera on a device signed in to {server}, choose to connect a computer and enter this code:\n\n    {code}\n\nThe code is valid for {minutes} minutes. Waiting for confirmation."
            ),
            Italian => format!(
                "Apri Vera su un dispositivo connesso a {server}, scegli di collegare un computer e inserisci questo codice:\n\n    {code}\n\nIl codice vale {minutes} minuti. In attesa di conferma."
            ),
        }
    }

    pub fn connected(self, name: &str, work: &Path, reads: &[PathBuf]) -> String {
        let work = work.display();
        let reads = reads
            .iter()
            .map(|folder| folder.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        let and_read = match self {
            _ if reads.is_empty() => String::new(),
            English => format!(" and may read {reads}"),
            Italian => format!(" e possono leggere {reads}"),
        };
        match self {
            English => format!(
                "Connected: \"{name}\" is among your computers. Agents work in {work}{and_read}. To see and choose the folders they may use: vera-runner folders"
            ),
            Italian => format!(
                "Collegato: \"{name}\" è tra i tuoi computer. Gli agenti lavorano in {work}{and_read}. Per vedere e scegliere le cartelle che possono usare: vera-runner folders"
            ),
        }
    }

    pub fn service_runs(self) -> &'static str {
        match self {
            English => "The runner is running and starts again when you sign in.",
            Italian => "Il runner è in esecuzione e si riavvia quando accedi al computer.",
        }
    }

    pub fn service_failed(self, why: &str) -> String {
        match self {
            English => format!(
                "The computer is connected, and the service could not be started: {why}. Try again with: vera-runner install"
            ),
            Italian => format!(
                "Il computer è collegato, ma il servizio non è partito: {why}. Riprova con: vera-runner install"
            ),
        }
    }

    pub fn lingering(self) -> &'static str {
        match self {
            English => "It keeps running also when you are signed out.",
            Italian => "Resta in esecuzione anche quando esci dalla sessione.",
        }
    }

    pub fn not_lingering(self) -> &'static str {
        match self {
            English => {
                "When you sign out it stops. An administrator can keep it running with: sudo loginctl enable-linger $(id -un)"
            }
            Italian => {
                "Quando esci dalla sessione si ferma. Un amministratore può lasciarlo in esecuzione con: sudo loginctl enable-linger $(id -un)"
            }
        }
    }

    pub fn start_by_hand(self, data: &Path) -> String {
        let data = data.display();
        match self {
            English => format!("Start it with: vera-runner work --data \"{data}\""),
            Italian => format!("Avvialo con: vera-runner work --data \"{data}\""),
        }
    }

    pub fn not_connected(self) -> &'static str {
        match self {
            English => {
                "This computer is not connected to Vera. Connect it with: vera-runner join https://your-server"
            }
            Italian => {
                "Questo computer non è collegato a Vera. Collegalo con: vera-runner join https://il-tuo-server"
            }
        }
    }

    pub fn removed_in_vera(self) -> &'static str {
        match self {
            English => {
                "This computer was removed in Vera. To connect it again: vera-runner join, with the address of the server"
            }
            Italian => {
                "Questo computer è stato rimosso in Vera. Per collegarlo di nuovo: vera-runner join, con l'indirizzo del server"
            }
        }
    }

    pub fn status(
        self,
        server: &str,
        name: &str,
        version: &str,
        service: &str,
        reachable: &str,
    ) -> String {
        match self {
            English => format!(
                "Server: {server} ({reachable})\nName: {name}\nVersion: {version}\nService: {service}"
            ),
            Italian => format!(
                "Server: {server} ({reachable})\nNome: {name}\nVersione: {version}\nServizio: {service}"
            ),
        }
    }

    pub fn reachable(self, reachable: bool) -> &'static str {
        match (self, reachable) {
            (English, true) => "answers",
            (Italian, true) => "risponde",
            (English, false) => "does not answer now",
            (Italian, false) => "ora non risponde",
        }
    }

    pub fn service_state(self, state: vera_runner::computer::service::State) -> String {
        use vera_runner::computer::service::State;
        match (self, state) {
            (English, State::Running(Some(pid))) => format!("running, process {pid}"),
            (Italian, State::Running(Some(pid))) => format!("in esecuzione, processo {pid}"),
            (English, State::Running(None)) => "running".to_owned(),
            (Italian, State::Running(None)) => "in esecuzione".to_owned(),
            (English, State::Stopped) => "stopped".to_owned(),
            (Italian, State::Stopped) => "fermo".to_owned(),
            (English, State::Absent) => "not installed".to_owned(),
            (Italian, State::Absent) => "non installato".to_owned(),
        }
    }

    pub fn folder(
        self,
        folder: &str,
        work: bool,
        missing: bool,
        not_shared: Option<NotShared>,
    ) -> String {
        let how = match (self, work) {
            (English, true) => "agents work here",
            (Italian, true) => "qui lavorano gli agenti",
            (English, false) => "read only",
            (Italian, false) => "sola lettura",
        };
        let held = match (self, missing, not_shared) {
            (English, true, _) => "  MISSING: not there, agents do not see it",
            (Italian, true, _) => "  MANCA: non c'è, gli agenti non la vedono",
            (English, false, Some(NotShared::Socket)) => "  NOT SHARED: it holds a socket",
            (Italian, false, Some(NotShared::Socket)) => "  NON CONDIVISA: contiene un socket",
            (English, false, Some(NotShared::Rules)) => {
                "  NOT SHARED: it is not one that can be given"
            }
            (Italian, false, Some(NotShared::Rules)) => {
                "  NON CONDIVISA: non è una che si può affidare"
            }
            (_, false, None) => "",
        };
        format!("{folder}  ({how}){held}")
    }

    /// What a folder holds, before it is shared.
    pub fn look(self, look: &FolderLook) -> String {
        let how = match (self, look.repository) {
            (English, true) => "a git project: agents work on a copy, which comes back as commits",
            (Italian, true) => {
                "un progetto git: gli agenti lavorano su una copia, che torna come commit"
            }
            (English, false) => "agents write directly in it",
            (Italian, false) => "gli agenti scrivono direttamente al suo interno",
        };
        let mut said = format!("{}: {how}.", look.path);
        if look.programs {
            said += match self {
                English => "\nIt holds programs you run: agents could change them.",
                Italian => "\nContiene programmi che esegui: gli agenti potrebbero cambiarli.",
            };
        }
        if let Some(project) = &look.project {
            said += &match self {
                English => format!(
                    "\nIt is a part of the project {project}: the whole of it is copied, with its history."
                ),
                Italian => format!(
                    "\nFa parte del progetto {project}: viene copiato tutto, con la sua storia."
                ),
            };
        }
        if let Some(inside) = &look.inside {
            said += &match self {
                English => format!("\nIt is inside {inside}, which is shared already."),
                Italian => format!("\nÈ dentro {inside}, già condivisa."),
            };
        }
        if look.keys {
            said += match self {
                English => "\nIt holds keys or passwords: agents will be able to read them.",
                Italian => "\nContiene chiavi o password: gli agenti potranno leggerle.",
            };
        }
        if look.network {
            said += match self {
                English => "\nIt is on a network disk.",
                Italian => "\nÈ su un disco di rete.",
            };
        }
        said
    }

    pub fn unfit(self, unfit: &Unfit) -> String {
        match (self, unfit) {
            (English, Unfit::Missing(path)) => format!("There is no folder {}.", path.display()),
            (Italian, Unfit::Missing(path)) => {
                format!("La cartella {} non esiste.", path.display())
            }
            (English, Unfit::Home) => "Your home folder, or one that contains it, is never given to the agents. Choose a folder inside it.".to_owned(),
            (Italian, Unfit::Home) => "La tua cartella personale, o una che la contiene, non si affida agli agenti. Scegli una cartella al suo interno.".to_owned(),
            (English, Unfit::Data(path)) => {
                format!("{} is where the runner keeps its own data.", path.display())
            }
            (Italian, Unfit::Data(path)) => {
                format!("{} è dove il runner tiene i suoi dati.", path.display())
            }
            (English, Unfit::Git) => "Agents cannot work inside a git folder.".to_owned(),
            (Italian, Unfit::Git) => {
                "Gli agenti non possono lavorare dentro una cartella di git.".to_owned()
            }
            (English, Unfit::System(path)) => format!(
                "{} holds system files, programs or their settings: agents are never given it.",
                path.display()
            ),
            (Italian, Unfit::System(path)) => format!(
                "{} contiene file di sistema, programmi o le loro impostazioni: agli agenti non si affida.",
                path.display()
            ),
            (English, Unfit::Socket(path)) => format!(
                "{} is a way to talk to a program that is running: agents are not given a folder that holds it.",
                path.display()
            ),
            (Italian, Unfit::Socket(path)) => format!(
                "{} serve a parlare con un programma in esecuzione: agli agenti non si affida una cartella che lo contiene.",
                path.display()
            ),
            (English, Unfit::Changed(path)) => format!(
                "{} is not the folder you were shown any more: choose it again.",
                path.display()
            ),
            (Italian, Unfit::Changed(path)) => format!(
                "{} non è più la cartella che hai visto: sceglila di nuovo.",
                path.display()
            ),
            (English, Unfit::Starts(path)) => format!(
                "Your computer starts {} by itself, and it is in that folder: agents are not given it.",
                path.display()
            ),
            (Italian, Unfit::Starts(path)) => format!(
                "Il computer avvia da sé {}, che sta in quella cartella: agli agenti non si affida.",
                path.display()
            ),
            (English, Unfit::InWork(path)) => format!(
                "{} would be inside the folder the agents work in, where they would not see it. Remove it from the list first, or choose another folder.",
                path.display()
            ),
            (Italian, Unfit::InWork(path)) => format!(
                "{} sarebbe dentro la cartella in cui lavorano gli agenti, dove non la vedrebbero. Toglila prima dall'elenco, o scegli un'altra cartella.",
                path.display()
            ),
        }
    }

    pub fn not_listed(self, folder: &Path) -> String {
        let folder = folder.display();
        match self {
            English => format!("{folder} is not one of the folders."),
            Italian => format!("{folder} non è tra le cartelle."),
        }
    }

    pub fn work_stays(self) -> &'static str {
        match self {
            English => {
                "Agents need a folder to work in. Choose another one with: vera-runner folders work <folder>"
            }
            Italian => {
                "Agli agenti serve una cartella in cui lavorare. Scegline un'altra con: vera-runner folders work <cartella>"
            }
        }
    }

    pub fn taken_later(self) -> &'static str {
        match self {
            English => "The runner applies the change as soon as no agent is working.",
            Italian => "Il runner applica la modifica appena nessun agente sta lavorando.",
        }
    }

    pub fn still_running(self) -> &'static str {
        match self {
            English => {
                "A runner started by hand is still using this computer's data. Stop it, then remove again."
            }
            Italian => {
                "Un runner avviato a mano sta ancora usando i dati di questo computer. Fermalo, poi rimuovi di nuovo."
            }
        }
    }

    pub fn removed(self, folders: &[&Path]) -> String {
        let folders = folders
            .iter()
            .map(|folder| folder.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        match self {
            English => format!(
                "Removed: the service, the runner's data and the token. Your folders were left as they are: {folders}"
            ),
            Italian => format!(
                "Rimossi: il servizio, i dati del runner e il token. Le tue cartelle sono rimaste come sono: {folders}"
            ),
        }
    }

    pub fn left_on_server(self, server: &str, why: &str) -> String {
        match self {
            English => {
                format!("{server} could not be told ({why}): remove this computer in Vera too.")
            }
            Italian => format!(
                "Non è stato possibile avvisare {server} ({why}): rimuovi questo computer anche in Vera."
            ),
        }
    }
}
