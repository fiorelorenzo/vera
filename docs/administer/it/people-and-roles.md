# Persone e ruoli

Decidi chi può fare cosa. Apri **Impostazioni**, poi **Persone e ruoli**, sotto **Amministrazione**. Serve il permesso di gestire le persone.

## Aggiungere una persona

1. Premi **Aggiungi una persona**.
2. Scrivi l'**Indirizzo email**, scegli il **Ruolo**, poi controlla il riepilogo.
3. Premi **Aggiungi e crea un link** e invialo tu (con l'accesso aziendale: **Aggiungi persona**, poi avvisala di aprire la pagina di accesso). Se la posta è configurata, il link parte anche per mail.

Vale entro pochi secondi, senza riavvii. Spostare qualcuno in un altro ruolo, o toglierlo da un ruolo, riavvia l'assistente: ci vogliono circa tre minuti e nel frattempo continua a rispondere.

## Ruoli

- Premi **Aggiungi un ruolo** per crearne uno. Un ruolo ha i permessi, **Quali agenti**, **Quali connettori** e **Cosa vedono in Vera**.
- Ogni persona ha un solo ruolo. Chi non ne ha nessuno ha quello di **Tutti gli altri**.
- **Mostra il selettore degli agenti**: spento, com'è in partenza, le persone del ruolo non vedono nessun elenco di agenti e ogni nuova chat parte dal loro agente predefinito.

**Usare una scrivania** (sperimentale) permette alle persone del ruolo di far lavorare un agente in LibreOffice sui propri file, se [Scrivanie](features.md) è accesa. Toglierlo a un ruolo, o spostare qualcuno fuori, chiude la sua scrivania aperta.

## Chi crea gli agenti

Tutti, tranne gli ospiti e chi è solo in una squadra, possono creare [i propri agenti](../../use/it/agents.md). Subito dopo un aggiornamento da una versione molto vecchia non ci sono ancora; arrivano con l'aggiornamento successivo. Li creano dalla pagina **Agenti**. Non lo decide nessun permesso né **Cosa vedono in Vera**, e ogni agente è solo di chi l'ha fatto: nemmeno tu lo puoi aprire. Il vecchio editor degli agenti è chiuso, e **Dove si creano gli agenti** non c'è più nelle Impostazioni. Quello che le persone avevano creato con il vecchio editor continua a funzionare dove già lo usano, e la pagina Agenti propone a ognuno di portare i propri. Se `tenant.yaml` contiene ancora `access.agents`, le Impostazioni ti dicono di togliere la riga.

## Cambiare o chiudere l'accesso

Sulla riga della persona:

- **Cambia indirizzo**, **Reimposta password**, **Link di invito**.
- **Rimuovi accesso**: resta fuori lo stesso giorno e i suoi dati si conservano. Per cancellarli, [cancella la persona](erasing-a-person.md).

**Ospiti esterni** elenca chi è stato invitato a leggere ciò che è stato condiviso con lui: lì si termina o si estende.

## Chi ha già un account suo

Chi è solo in un team ha un account che è suo, non tuo. Puoi aggiungere il suo indirizzo a un ruolo, ma la sua riga offre solo l'invito: arriva nella sua casella e tu il link non lo vedi mai, quindi la posta deve essere configurata (con l'accesso aziendale entra al prossimo accesso). Non puoi reimpostare la sua password né cambiare il suo indirizzo. Entra da collegato, oppure, se gli avevi rimosso l'accesso, dal link e poi accede come prima. La pagina gli dice che da membro i tuoi amministratori possono chiudergli l'accesso e reimpostare la password. Chi è ancora in un team suo prima lo lascia o lo passa a qualcun altro.

## Cosa si può collegare

In **Cosa si può collegare** imposta per ogni tipo di account **Chi può collegarlo**: **Solo gli amministratori** (così parte un'installazione nuova), **Tutti** o alcuni ruoli. **Dai tutto a tutti** lo fa in un colpo. Gli amministratori possono sempre, e ciò che è già collegato resta. Alcuni altri permessi ne comprendono un tipo: aggiungere connettori comprende Google, WhatsApp, Telegram e gli altri servizi, usare il browser comprende un browser, e cambiare le impostazioni li comprende tutti. Un'installazione fatta prima di questi permessi lascia computer, piani Claude e ChatGPT e GitHub aperti a tutti finché non ne togli uno. Uno dei tipi è **Una chiave API di modello propria**: la persona paga da sé un tuo fornitore, solo per le proprie chat; tu vedi che ha una chiave, mai la chiave.
