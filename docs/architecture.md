# Architettura tecnica

## Struttura

L'applicazione è un monolite modulare locale costituito da CLI e daemon, con un core di dominio condiviso. I collettori sono adapter indipendenti e attivabili individualmente. Il database SQLite contiene eventi normalizzati, intervalli, associazioni e consuntivi.

```mermaid
flowchart LR
    subgraph Fonti
        CC[Claude Code]
        CX[Codex]
        G[Git]
        OS[Finestra attiva e inattività]
        AW[ActivityWatch opzionale]
    end
    CC --> AD[Adapter e minimizzazione]
    CX --> AD
    G --> AD
    OS --> AD
    AW -.-> AD
    AD --> IN[Ingestione locale]
    AD -. Recupero .-> Q[Coda persistente]
    Q --> IN
    subgraph Daemon
        IN --> ST[Sessioni e intervalli]
        IN --> IR[Risoluzione issue]
        ST --> CALC[Calcolo consuntivo]
        IR --> CALC
    end
    IN --> DB[(SQLite)]
    ST <--> DB
    IR <--> DB
    CALC <--> DB
    CLI[CLI] <--> |IPC locale| Daemon
    CLI --> EXP[CSV e JSON]
    CALC -. Evoluzione .-> JIRA[Sincronizzazione Jira]
    MCP[Server MCP stdio] <--> Daemon
    UI[Dashboard futura] -.-> Daemon
```

### Componenti e confini

| Componente | Responsabilità |
|---|---|
| Collettori | Acquisiscono solo segnali autorizzati, estraggono metadati utili ed emettono eventi versionati. |
| Ingestione | Valida eventi, persiste in modo transazionale, riconosce le ripetizioni e restituisce conferma di ricezione. |
| Motore sessioni | Ricostruisce turni, attività, attese e interruzioni. |
| Risoluzione issue | Propone associazioni per attività e regole ricorrenti usando evidenze locali. |
| Calcolo consuntivi | Applica politiche configurabili a intervalli e associazioni, gestisce aggregazioni e correzioni. |
| Persistenza | Viene gestita tramite accessi centralizzati, transazioni e versionamento dello schema. |
| CLI | Configurazione, monitoraggio, revisione, approvazione, consultazione ed esportazione. |

La comunicazione locale proposta avviene tramite socket Unix con accesso limitato all'utente. Il daemon è il proprietario delle scritture nel database. La CLI utilizza i servizi locali del daemon. A daemon fermo acquisisce temporaneamente il medesimo lock di scrittura ed esegue le operazioni direttamente attraverso il servizio applicativo, senza avviare i collettori.

## Alternative e motivazione

| Approccio | Benefici | Compromessi |
|---|---|---|
| CLI autonoma | Installazione semplice, utile per comandi occasionali | Per raccogliere attività umana continua servono comunque processi in background. |
| CLI + daemon | Raccolta continua, interazione minima, riuso del core per altre UI | Richiede avvio, stop, diagnostica e gestione del ciclo di vita del daemon. |
| Desktop/Tauri | Accesso grafico e potenziale integrazione desktop | Ulteriore superficie da mantenere e distribuire. |
| Web locale | UX grafica con tecnologia web | Richiede server, front-end e protezione degli endpoint locali. |
| MCP | Consente agli agenti di consultare e assegnare attività | Si appoggia al motore locale di raccolta e calcolo. |

È approvato l'approccio CLI + daemon. Dalla 0.2.0 il server MCP è un adapter stdio del medesimo core. Le interfacce grafiche restano possibili evoluzioni.

## Stack tecnologico

| Tecnologia | Valutazione progettuale |
|---|---|
| TypeScript + Node.js | Core approvato, consente condivisione di tipi e logica tra i componenti. Buona produttività e coerenza con le convenzioni del progetto. Il runtime permanente e il costo di avvio dei comandi hook vanno misurati. |
| Go | Alternativa per eseguibili nativi e componenti a basso consumo. Introduce un secondo linguaggio e toolchain. [Build Go](https://go.dev/doc/tutorial/compile-install) |
| Rust | Candidato per adapter o componenti nativi con requisiti di gestione efficiente di memoria e risorse. Aumenta la complessità di sviluppo e distribuzione. [Cargo](https://doc.rust-lang.org/cargo/reference/config.html#buildtarget) |
| Python | Ecosistema utile per analisi ed esperimenti OCR/AI. Distribuzione e gestione del runtime richiedono attenzione per un'applicazione desktop/CLI. |
| SQLite | Archivio locale approvato. La modalità WAL consente letture concorrenti alle scritture. Le scritture sono serializzate dal daemon. [Documentazione WAL](https://sqlite.org/wal.html) |
| Tauri | Possibile evoluzione per una UI desktop dopo aver validato il core e la CLI. |

La distribuzione parte da npm. Eseguibili precompilati per Linux e macOS sono una fase successiva. La documentazione Node.js descrive le single executable applications e il modulo SQLite integrato, la cui compatibilità con il runtime LTS scelto e le dipendenze native deve essere verificata. [Single executable applications](https://nodejs.org/api/single-executable-applications.html), [SQLite per Node.js](https://nodejs.org/api/sqlite.html)

Le versioni di Node.js, driver SQLite, libreria CLI e strumenti di distribuzione saranno selezionati dopo lo spike tecnico. L'uso di componenti nativi è ammesso quando motivato e approvato. Il resto del codice segue le convenzioni TypeScript del progetto.

## Integrazioni con Claude Code e Codex

| Segnale | Claude Code | Codex |
|---|---|---|
| Inizio e fine sessione | `SessionStart`, `SessionEnd` | `SessionStart`, `SessionEnd` |
| Invio prompt | `UserPromptSubmit` | `UserPromptSubmit` |
| Strumento | `PreToolUse`, `PostToolUse` | `PreToolUse`, `PostToolUse` |
| Attesa permesso | `PermissionRequest` e notifiche quando disponibili | `PermissionRequest` |
| Subagenti | `SubagentStart`, `SubagentStop` | `SubagentStart`, `SubagentStop` |
| Fine/interruzione turno | `Stop`, `StopFailure`, `Interrupt` | `Stop`, `Interrupt` |

I nomi sopra sono documentati ufficialmente. I payload, il significato della fine di una sessione, la presenza di identificativi del turno, le attività in background e la copertura delle modalità locali o remote devono essere verificati per le versioni supportate. Fonti: [Claude Code](https://code.claude.com/docs/en/hooks), [Codex](https://learn.chatgpt.com/docs/hooks).

Gli hook si limitano alla raccolta di metadati e rispettano il contratto di output previsto dall'agente. L'installer preserva gli hook preesistenti. L'acquisizione deve avere una latenza limitata e un problema di tracking non deve impedire il normale lavoro dell'agente. Gli eventi privi di un identificativo nativo necessario alla correlazione utilizzano identificativi locali generati dal collettore.

## Git, editor e sistema operativo

- Git fornisce il repository, il worktree e il branch tramite i comandi ufficiali. Il rilevamento considera anche `detached HEAD`, directory non Git e repository rinominati. [git rev-parse](https://git-scm.com/docs/git-rev-parse), [git symbolic-ref](https://git-scm.com/docs/git-symbolic-ref)
- Il monitoraggio umano osserva cambio di finestra e inattività. Le informazioni della finestra sono filtrate localmente per derivare contesto utile.
- ActivityWatch è una sorgente opzionale. L'API REST e la copertura dei watcher sono documentate, ma i watcher specifici e la compatibilità devono essere provati sugli ambienti target. [REST API](https://docs.activitywatch.net/en/latest/api/rest.html), [Watchers](https://docs.activitywatch.net/en/latest/watchers.html)
- Editor, terminal multiplexer, browser, calendario, OpenTelemetry e metadati supplementari delle sessioni sono possibili fonti successive. La raccolta di un segnale esterno deve rispettare gli stessi contratti di minimizzazione e correlazione.

Gli adapter macOS, Linux X11 e Linux Wayland possono avere funzionalità differenti. I risultati dovranno dichiarare quali segnali sono effettivamente disponibili sul dispositivo.

## Affidabilità della pipeline

1. L'adapter normalizza e valida i metadati e attribuisce un ID all'evento prima della trasmissione.
2. Il daemon persiste l'evento in una transazione e ne conferma la ricezione solo dopo il commit.
3. In caso di errore di trasmissione, una coda locale persistente permette il retry con lo stesso ID. La coda contiene esclusivamente eventi normalizzati, si trova in una directory privata e deve resistere a scritture interrotte.
4. L'unicità dell'ID impedisce di registrare una seconda volta un evento ritrasmesso. Eventi diversi, anche se simili, possono rappresentare attività legittime e devono essere correlati secondo la fonte e il loro contesto.
5. Il motore elabora eventi anche fuori ordine e ricostruisce gli intervalli interessati. Un consuntivo già approvato mantiene il proprio storico di approvazione.

Quando manca un evento finale, il motore combina l'ultimo segnale osservato, lo stato della sessione o del processo se verificabile, eventuali sospensioni e limiti temporali configurabili. La fine proposta è indicata come stimata. Per i background task o gli agenti remoti la terminazione del processo locale può essere insufficiente per dedurre la fine dell'attività.

La scelta del formato della coda e delle soglie di recupero è da validare nello spike. Il sistema deve evitare che retry ad alta frequenza o eventi malformati degradino le attività di sviluppo.

## Sicurezza e privacy

| Area | Soluzione progettuale |
|---|---|
| Input dei collettori | Validazione degli schemi e delle dimensioni prima di persistere. I contenuti estratti non vengono interpretati come comandi. |
| Dati privati | Conservazione dei metadati strettamente utili. Prompt, finestre e altri contenuti sono analizzati transitoriamente per estrarre riferimenti, senza persistere il testo completo per impostazione predefinita. |
| Controllo dell'accesso | Socket, database, log e coda in aree locali private. La comunicazione resta sul dispositivo. |
| Esclusioni e pausa | Configurazione per disattivare fonti, applicazioni o repository. Durante la pausa, i collettori interessati non registrano attività. |
| Durabilità | Transazioni SQLite, migrazioni versionate, recupero degli eventi e backup coerenti del database. |
| Tempo | Timestamp assoluti, timezone di reporting, rilevamento di sospensione e anomalie dell'orologio. |
| Conservazione | Nessuna scadenza per impostazione predefinita. Scadenze opzionali e cancellazione esplicita, mantenendo coerenza tra eventi, intervalli, proposte e consuntivi. |
| Rete | Nessun servizio remoto obbligatorio per i flussi MVP. Le integrazioni esterne future richiederanno configurazione esplicita. |

## OCR e integrazioni future

Il rilevamento procede dalle fonti più economiche alle più ricche. Si cercano prima i riferimenti dei metadati, poi eventuali contesti di browser o API e, quando abilitato, l'OCR locale della finestra autorizzata. Tesseract è un candidato open source da confrontare con modelli locali di dimensioni contenute. [Tesseract](https://github.com/tesseract-ocr/tesseract)

L'OCR estrae testo e riferimenti. La classificazione semantica può richiedere un ulteriore passaggio, regole locali o un piccolo modello. Screenshot e testo integrale restano transitori per impostazione predefinita. La fattibilità e i permessi di cattura dipendono dalla piattaforma. [ScreenCaptureKit](https://developer.apple.com/documentation/ScreenCaptureKit), [XDG Screenshot Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.impl.portal.Screenshot.html)

Connettori OAuth/API possono aiutare l'attribuzione a issue e progetti. Per esempio, Google Calendar dispone di scope di sola lettura per gli eventi. Una durata pianificata o un evento remoto devono essere trattati come evidenze da confermare quando la partecipazione effettiva non è osservabile. [Google Calendar API](https://developers.google.com/workspace/calendar/api/auth)

## Sincronizzazione Jira futura

Per l'MVP la CLI restituisce i totali per issue da riportare manualmente su Jira. Il modello include l'identità dell'istanza per permettere una futura sincronizzazione con più clienti.

Per la fase successiva, l'API REST diretta è la prima alternativa da valutare. Jira Cloud offre operazioni CRUD sui worklog. Il supporto Data Center, le modalità di autenticazione, i permessi e la disponibilità delle funzioni di Atlassian MCP devono essere verificati sulle versioni supportate. [Jira Cloud Worklogs API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-worklogs/)

Il connettore dovrà conservare una relazione stabile fra voce approvata, revisione locale e worklog remoto, gestire le richieste offline e riconciliare gli esiti incerti prima di ritentare una creazione. La presenza di worklog manuali sul server richiede una strategia esplicita di rilevamento dei potenziali duplicati. Token e credenziali andranno custoditi tramite l'archivio sicuro del sistema operativo, con autorizzazioni minime.

## Server MCP (dalla 0.2.0)

Il trasporto stdio ufficiale MCP e la CLI utilizzano lo stesso servizio locale e lo stesso lock del writer. Le risposte MCP riducono i metadati esposti ai soli riferimenti utili e i risultati sono paginati. Le consultazioni funzionano anche senza daemon e non attivano i collettori. Si veda [Server MCP](mcp.md) per strumenti e configurazione.

Dalla versione 0.3.0 la gestione del ciclo di vita è affidata a un supervisore locale. Un database tecnico separato conserva l’intento e i lock dei processi, mentre l’archivio delle attività mantiene i riferimenti di reboot e il replay durevole. Consultare [Recupero e concorrenza](recovery.md) per i dettagli e le limitazioni.
