# Cosa fa Vera

Vera è un assistente per una persona o una piccola squadra, in una chat sul web o sul telefono. Ricorda ciò che conta, può eseguire script sui file e guidare un browser per te, e un'azione impostata per chiedere aspetta il tuo sì.

- **Agenti.** Un'installazione ha uno o più agenti, nel selettore della chat, ognuno con le sue istruzioni, la sua immagine e i suoi strumenti, e nient'altro. L'agente di un'identità (la tua posta, il tracker di un cliente) non raggiunge gli strumenti di un'altra, perché non gli sono mai collegati.
- **Memoria.** Ogni persona ha un archivio di lungo periodo sul server dell'installazione, e l'installazione ne ha uno per il gruppo. Scrivere in quello di gruppo mostra prima una scheda da approvare.
- **Un'area di lavoro isolata.** Un agente ha un suo spazio di file e può eseguire uno script in un contenitore buttato via dopo ogni chiamata. Esegue file e script, mai modifiche a un repository: quelle si fanno con i tuoi strumenti.
- **Un browser, con approvazioni.** Un agente può guidare un vero Chrome in un contenitore che raggiunge solo gli indirizzi che elenchi. Un passo rischioso, per esempio pagare, inviare o eliminare, ti chiede prima un sì nella chat, e una password la inserisce nella pagina il controllo del browser, mai il modello.
- **Le chiavi.** Una chiave che serve alle tue macchine resta sigillata sul server e va solo alla macchina che hai indicato, per la persona che hai indicato, e ogni lettura è registrata.
- **Approvazioni.** Un'azione impostata per chiedere (spesso mandare una mail, pubblicare un messaggio, cancellare) si ferma fuori dal modello finché non dici di sì. Quali strumenti chiedono lo decide il file dell'installazione, che può far chiedere anche ogni strumento non classificato.
- **La guida.** Queste pagine sono dentro Vera: premi il tuo nome in fondo alla barra laterale, poi **Guida**, e cercaci dentro. Un **?** accanto a una pagina, a una sezione delle Impostazioni o a una scheda apre la pagina che ne parla sopra quello che stai facendo; Esc o indietro la chiudono. Puoi anche chiedere in chat come si fa una cosa: sotto la risposta, **Dalla guida** apre la pagina da cui è stata letta.
- **Impostazioni.** Modelli e account, connettori, agenti, persone e ruoli, backup e aggiornamenti si cambiano dalle **Impostazioni**, con una cronologia che si può annullare e un registro di chi ha fatto cosa.

La parte che vedi, la chat, deriva da [LibreChat](https://github.com/danny-avila/LibreChat).
