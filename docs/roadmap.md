# MVP, roadmap e rischi

## Perimetro MVP

Il primo rilascio deve consentire un ciclo di lavoro completo su Linux e macOS. L'utente installa e configura l'applicazione, usa Claude Code e Codex su uno o più progetti, consulta le sessioni rilevate, verifica e corregge le associazioni e ottiene un consuntivo per issue da riportare su Jira manualmente.

Il perimetro dettagliato è definito nei requisiti RF-01–RF-13. L'integrazione opzionale con ActivityWatch può essere anticipata qualora il riuso di un watcher riduca sensibilmente la complessità del monitoraggio umano.

## Roadmap per fasi

Le dimensioni sono stime relative, da affinare dopo un primo prototipo e in base al tempo disponibile del team. Ogni fase ha un risultato verificabile.

| Fase | Dimensione | Attività | Risultato verificabile |
|---|---|---|---|
| 0 — Spike tecnico | S | Verificare hook reali, runtime Node.js, driver SQLite, IPC, raccolta macOS/X11/Wayland, compatibilità e prestazioni. | Matrice di capability, payload reali sanitizzati e scelta dei componenti tecnici. |
| 1 — Core locale | M | Contratti eventi, SQLite, migrazioni iniziali, daemon, IPC, coda persistente, configurazione, diagnostica. | Ingestione e consultazione affidabile di eventi sintetici anche dopo riavvio. |
| 2 — Agenti e Git | L | Adapter Claude Code e Codex, installer hook, sessioni/turni/subagenti, contesto Git e worktree, recupero sessioni interrotte. | Sessioni reali registrate durante l'uso dei due agenti, anche concorrente. |
| 3 — Monitoraggio umano | L | Adapter finestra attiva e inattività Linux/macOS, controlli di pausa/esclusione e correlazione con le sessioni AI. | Intervalli umani osservati o stimati, con copertura specifica per piattaforma. |
| 4 — Attribuzione e calcolo | M/L | Regole deterministiche, progetti/issue, gestione dei conflitti, concorrenza, politiche di contabilizzazione e revisioni. | Consuntivi riproducibili che preservano la somma delle attività concorrenti. |
| 5 — UX e rilascio MVP | M | CLI per consultazione, correzione, approvazione, export, backup/gestione retention, istruzioni di installazione e verifiche end-to-end. | Riepilogo giornaliero, settimanale e mensile, usabile per inserire manualmente i worklog Jira. Pacchetto npm utilizzabile su entrambe le piattaforme. |

```mermaid
flowchart TD
    S[Spike tecnico] --> A[Core ed eventi]
    A --> B[Claude Code, Codex e Git]
    B --> C[Monitoraggio umano]
    B --> D[Attribuzione e calcolo]
    C --> D
    D --> E[CLI, revisione ed export]
    E --> F[MVP Linux e macOS]
    F --> G[OCR, editor, browser e calendari]
    F --> H[Jira Cloud e Data Center]
    F --> I[Eseguibili precompilati e UI o MCP]
```

## Criteri di accettazione principali

| Caso | Esito atteso |
|---|---|
| Due agenti indipendenti svolgono otto ore di lavoro ciascuno su due issue | Sono disponibili 16 ore AI cumulative e 8 ore di tempo trascorso. L'approvazione determina il consuntivo effettivo. |
| Claude Code e Codex lavorano un'ora contemporaneamente sulla stessa issue | Il sistema mostra 2 ore cumulative e 1 ora trascorsa, con gli intervalli originari distinti. |
| Un turno comprende attesa e subagenti | Le durate sono consultabili separatamente e il risultato rispetta la politica selezionata. |
| Un evento ritrasmesso ha lo stesso ID | L'attività viene persistita una sola volta. |
| Lo stesso intervallo è rilevato da hook, Git e finestra | Le evidenze sono correlate e l'attività del singolo attore non viene duplicata. |
| L'agente termina senza evento finale | Viene proposta una chiusura stimata con motivazione, correggibile dall'utente. |
| Branch e prompt indicano issue differenti | È visibile il conflitto e l'utente può scegliere, correggere o suddividere. |
| È noto il progetto ma manca l'issue | L'intervallo resta a livello di progetto e può ricevere suggerimenti. |
| Repository con più worktree | Le sessioni concorrenti mantengono il contesto del rispettivo checkout. |
| Cambio data, sospensione e cambio orario | Le anomalie vengono gestite o segnalate senza produrre intervalli negativi. I riepiloghi applicano i confini del giorno locale. |
| Daemon indisponibile durante un hook | L'agente continua a funzionare e il sistema recupera gli eventi accodati quando possibile. |
| Utente senza connessione | Raccolta, consultazione, revisione ed esportazione funzionano localmente. |
| Retention predefinita | Nessun evento normalizzato o consuntivo scade automaticamente. |
| Retention con durata finita e ritorno a illimitata | La regola è rispettata e può essere disabilitata. Le relazioni e le revisioni restano coerenti. |
| Prompt con chiavi Jira e contenuti sensibili sintetici | Solo i riferimenti necessari vengono conservati secondo le impostazioni predefinite. |
| Hook preesistenti di un utente | L'installazione e rimozione dell'integrazione ne preservano il funzionamento. |

## Evoluzioni post-MVP

- Eseguibili precompilati e distributori per le piattaforme supportate.
- Collettori IDE, terminale, browser ed eventuale OpenTelemetry.
- Integrazione Google Antigravity (App, CLI e IDE): adapter dedicato per gli hook del ciclo di esecuzione, normalizzazione delle sessioni e delle evidenze Jira, verifica della compatibilità MCP e test nativi di durata, concorrenza e recupero. Da pianificare dopo il consolidamento dei collettori esistenti. [Hook Antigravity](https://antigravity.google/docs/hooks/) · [MCP Antigravity](https://antigravity.google/docs/mcp/).
- OCR e classificazione semantica locale per attività non attribuite, guidati dai risultati dell'MVP.
- Connettori autorizzati per calendari, Jira e altri strumenti di project management.
- Sincronizzazione dei worklog Jira Cloud e Data Center, riconciliazione, retry offline, autorizzazioni e gestione delle credenziali.
- Dashboard locale, possibile desktop Tauri e MCP per consultazione e correzione dalle conversazioni degli agenti.
- Supporto Windows e scenari di lavoro remoto in base alla domanda e alle verifiche di fattibilità.

## Rischi tecnici e questioni aperte

| Priorità | Rischio/domanda | Verifica o decisione necessaria |
|---|---|---|
| Alta | Copertura degli hook diversa per client, versione, modalità di esecuzione o background. | Registrare payload reali su casi rappresentativi e stabilire versioni minime supportate. |
| Alta | Confusione tra durata della sessione, durata del turno, attesa e attività AI realmente in esecuzione. | Prove con attese, permessi, rate limit, subagenti e background task. Confrontare gli intervalli ricostruiti con gli eventi. |
| Alta | Doppia contabilizzazione della stessa attività o perdita di parallelismo legittimo. | Test di correlazione, gerarchie di agenti e metriche cumulative con scenari concorrenti. |
| Alta | Copertura limitata di finestra attiva e inattività su macOS/Wayland. | Provare adapter e watcher per gli ambienti grafici target, definendo degradazione osservabile. |
| Alta | Aspetti di privacy dei prompt, delle finestre e dei percorsi aziendali. | Stabilire allowlist dei campi, filtri ed esclusioni per ogni sorgente e verificare la persistenza effettiva. |
| Alta | Sessioni interrotte, laptop sospeso, timestamp disallineati e perdita di eventi. | Simulare guasti, scegliere soglie di recupero e verificare la qualità esplicita degli intervalli. |
| Media | Sovraccarico degli hook e del daemon Node.js. | Rilevare startup, latenza p95, CPU idle, RAM, frequenza di eventi e stabilire budget misurabili. |
| Media | Crescita del database con conservazione illimitata. | Misurare spazio per giornata tipo, indici, manutenzione, backup, statistiche di occupazione e retention facoltativa. |
| Media | Driver SQLite e packaging npm/eseguibili. | Selezionare runtime LTS e driver in base alla matrice di compatibilità, disponibilità e maturità delle API. |
| Media | Ambiguità delle issue e falsi positivi nell'estrazione dai prompt. | Misurare quanti suggerimenti sono corretti, quanti controversi e quanto tempo richiede la revisione. |
| Media | Configurazioni di più clienti e chiavi Jira duplicate, rinominate o spostate. | Definire registrazione e risoluzione di organizzazione/istanza, identità locale e future identità Jira. |
| Media | Default di conteggio per attese e subagenti, inclusione di umano e AI concorrenti, soglie di idle. | Validare i preset con l'uso reale. Conservare separatamente tutte le metriche e rendere le regole modificabili. |
| Media | Approvazioni storiche dopo nuove evidenze o retention finita. | Versionare le revisioni e definire una strategia di ricalcolo e rimozione esplicita. |
| Bassa per MVP | Worklog Jira duplicati in caso di timeout, editing remoto o invio manuale. | Verificare API e metadati disponibili per riconciliazione. Testare create/update, retry e conflitti Cloud/Data Center nella fase Jira. |
| Bassa per MVP | Costi CPU e permessi OCR. | Esperimento con screenshot transitori e misurazione di accuratezza, risorse e compatibilità prima di introdurre il collettore. |

### Questioni operative ancora da definire

- Licenza MIT approvata. Il rilascio pubblico è una decisione separata.
- Matrice delle architetture CPU e distribuzioni Linux/macOS da dichiarare supportate.
- Versioni minime di Claude Code, Codex e Node.js.
- Formato effettivo della configurazione, della coda di recupero, dei comandi CLI e delle migrazioni.
- Obiettivi quantitativi di prestazioni e di percentuale di attribuzione corretta, misurati sul prototipo.
- Strategia di backup, ripristino, esportazione completa e futura gestione multi-dispositivo.

## Passaggio alla fase di implementazione

La documentazione consolida il brainstorming. Lo spike della fase 0 dovrà convalidare le ipotesi tecniche ancora aperte. Le eventuali modifiche architetturali verranno registrate negli ADR prima di consolidare il codice del core.

## Evoluzione 0.2.0

Completati server MCP stdio, assegnazioni di sessione, CLI doctor, lint, coverage, benchmark, audit schedulato e predisposizione CI GitHub Actions. Generato e collaudato l’eseguibile Linux x86_64; build macOS predisposta in pipeline, da eseguire su runner nativo. Dashboard, OCR e sincronizzazione Jira restano evoluzioni successive.

## Evoluzione 0.3.0

Implementati riavvio automatico del worker, recupero del supervisore, intento persistente, rilevamento del reboot, replay in batch, recupero dei file temporanei e property-based test per intervalli concorrenti. Lo stop esplicito resta persistente. Le prove automatiche comprendono arresti forzati dei processi, avvii CLI concorrenti, replay del backlog e preservazione delle revisioni.

## Evoluzione 0.4.0

Rendicontazione per repository Git e cartella di lavoro, anche senza issue Jira, raggruppamenti locali via CLI e MCP, nome di progetto esportabile e vista `watch` con osservazioni e totali aggiornati periodicamente. La granularità visibile della CLI è di un secondo.
