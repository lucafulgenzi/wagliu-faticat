# Stato di implementazione e revisioni

## Incremento 0.1.0

Il core dell'MVP è implementato in TypeScript e utilizzabile tramite CLI, con daemon locale, SQLite, socket Unix, coda persistente, normalizzazione degli hook, Git/worktree, collettori desktop, attribuzione, calcolo, revisioni, esportazione e backup.

| Area | Stato |
|---|---|
| Core, coda, database, IPC e CLI | Implementato e verificato con test unitari e integrazione tramite processo daemon reale. |
| Claude Code e Codex | Adapter e installer verificati tramite fixture, installazione isolata ed esecuzioni native di Claude Code 2.1.348 e Codex CLI 0.178.0 contro provider simulati su loopback. Osservati realmente avvio, prompt, termine turno e chiusura. |
| Git/worktree | Verificato con repository e worktree reali creati all'interno di directory temporanee. |
| Monitor desktop | Adapter implementati per Linux, macOS e ActivityWatch opzionale. Logica di estrazione, esclusione e intervalli testata con fixture. Necessaria validazione sulle sessioni grafiche reali e sui permessi delle piattaforme target. |
| Consuntivi concorrenti e revisione | Verificati con test di sovrapposizione, conflitti, subagenti, attese, correzioni, approvazione ed export. |
| Conservazione | Illimitata per default, scadenza degli eventi opzionale, backup SQLite e cancellazione esplicita. |
| Distribuzione | Pacchetto npm locale, licenza MIT approvata. Eseguibili precompilati futuri. |

## Review incrementali

| Review | Ambito | Risultato |
|---|---|---|
| R1 | Contratti, ingestione, concorrenza, hook, protezione dei dati | Verificati normalizzazione e minimizzazione. Corrette ripetizioni dei turni, ereditarietà del contesto dei subagenti e gestione di turni senza evento finale. Test di replay, snapshot e configurazione hook idempotente. |
| R2 | Affidabilità, metriche, storico illimitato | Sostituita la scansione integrale dello storico sui report con query su stream indicizzati. Conservate le evidenze di pausa rilevanti e i consuntivi approvati. Chiusura conservativa degli intervalli senza Stop. Rafforzata la persistenza della coda e aggiunti test su retention e range temporali. |
| R3 | UX, sicurezza locale e distribuzione | Aggiunte correzioni della durata, esclusione e ripristino degli intervalli, regole monorepo, backup e consultazione offline senza riavvio del daemon. Verificati percorsi privati, integrità dello schema e test della minimizzazione del titolo della finestra. |

Le revisioni sono incrementali e condotte sulla codebase e sui flussi verificabili in questa sessione. Le successive modifiche seguono il processo stabilito in `AGENTS.md`.

## Verifiche automatiche

- Compilazione TypeScript in modalità strict.
- 23 test automatizzati nella suite `npm test`, inclusa esecuzione della CLI e daemon in un archivio isolato, verifica di backup, approvazione persistente dopo riavvio, export e retention configurabile.
- Rilevamento di 16 ore cumulative in 8 ore trascorse e di 2 ore cumulative per agenti indipendenti sulla stessa issue.
- Due ulteriori test nativi opzionali con `npm run test:agents`, usando istanze temporanee dei client Claude Code e Codex, configurazioni isolate, credenziali fittizie ed endpoint di risposta simulati in locale. Il test Codex utilizza l’opzione di fiducia automatica esclusivamente per gli hook appena generati e già esaminati nel proprio ambiente isolato. L’installer normale richiede la fiducia del client.
- Tutti i 25 test (23 core/CLI e 2 client nativi) superati sia su Node.js 26.15.0 sia su un runtime separato Node.js 24.24.0.
- Audit npm con zero vulnerabilità note nel momento della verifica.
- Pacchetto npm generato, installato in un prefisso temporaneo e verificato tramite il comando eseguibile installato. Licenza MIT inclusa e conservazione illimitata confermata.

## Misurazione preliminare

Campione isolato su Linux x86_64 e Node.js 26, trenta invocazioni sintetiche degli hook, senza contesto Git e con monitoraggio desktop disattivato. Mediana 46 ms, p95 51 ms, RSS del daemon circa 71 MiB. Le misure includono l'avvio del processo CLI per ogni hook e non rappresentano una baseline di produzione. Occorreranno misure su sessioni reali, Git attivo e colloqui concorrenti per definire i limiti prestazionali della release.

## Limiti tecnici da verificare prima della release stabile

- Copertura degli hook nelle modalità interattive, remote, tool e background di entrambi gli agenti. Il ciclo base di un turno non interattivo è stato verificato nei client installati contro endpoint simulati su loopback.
- In ambiente KDE/Wayland, `kdotool` e `swayidle` non erano installati durante lo sviluppo. Gli adapter sono predisposti per questi strumenti e per ActivityWatch, ma la rilevazione della finestra e dell'idle va verificata in una sessione KDE reale con fornitori disponibili. GNOME e X11 offrono meccanismi differenti.
- Il monitor macOS e il meccanismo LaunchAgent richiedono un ambiente di verifica macOS reale. Non è stato disponibile in questa sessione.
- Per sessioni senza fine osservata, il core usa l'ultimo segnale disponibile, la pausa o la ricostruzione delle transizioni. Lo stato live del processo dell'agente richiede identificativi affidabili aggiuntivi, da verificare con i client. Le attività di tool disconnessi e agenti remoti senza eventi restano una limitazione rilevante.
- I valori dei tempi umani sono stimati tramite campionamento e possono richiedere correzioni. Un classificatore semantico, OCR e connettori esterni restano fuori dal perimetro MVP approvato.
- La licenza è MIT. Il pacchetto mantiene il flag private fino alla pubblicazione esplicitamente autorizzata.

La configurazione personale di Claude Code, Codex e dei servizi di avvio resta controllata dai comandi espliciti del prodotto. I test end-to-end usano archivi locali temporanei.

Gli intervalli sono attualmente proiettati dal registro degli eventi durante la consultazione, usando stream temporali indicizzati. Voci manuali, associazioni, correzioni e revisioni approvate sono persistite direttamente. Le entità concettuali sessione, turno e intervallo potranno essere materializzate se i futuri benchmark ne dimostreranno la necessità.
