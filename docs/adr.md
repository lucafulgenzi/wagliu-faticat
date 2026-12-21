# Architecture Decision Records

Consolidamento delle decisioni emerse durante il brainstorming, al 20 dicembre 2026. Gli ADR raggruppano scelte correlate. Il registro finale preserva gli identificativi della discussione.

## ADR-001 — Prodotto locale rivolto inizialmente al singolo sviluppatore

**Stato:** approvato. DEC-001, DEC-003, DEC-007.

**Contesto.** L'obiettivo è ridurre l'interazione necessaria per rendicontare lo sviluppo assistito da AI. La compilazione manuale del worklog Jira a partire da un riepilogo è accettabile nella prima versione.

**Decisione.** Prodotto open source local-first, inizialmente individuale e pensato anche per futuri usi con freelance e aziende. I collettori sono modulari e l'invio automatico a Jira è posticipato.

**Conseguenze.** L'MVP può funzionare offline senza servizi o sottoscrizioni obbligatorie. Funzioni aziendali, connettori esterni e sincronizzazione saranno aggiunti sul core validato.

## ADR-002 — Consuntivi cumulativi e durate indipendenti

**Stato:** approvato. DEC-002, DEC-004, DEC-005, DEC-006, DEC-009, DEC-018, DEC-019.

**Contesto.** Il lavoro di più agenti può sovrapporsi tra issue diverse o sulla stessa issue. Un limite giornaliero pari al tempo effettivamente trascorso perderebbe parte del lavoro delegato.

**Decisione.** Conservare gli intervalli con inizio/fine e separare tempo umano, esecuzione AI, attese e subagenti. Rendere configurabile il conteggio e ammettere durate cumulative anche oltre il tempo trascorso. Proporre la rendicontazione con approvazione umana e consentire correzioni delle inferenze.

**Conseguenze.** Il sistema mostra metriche di tempo trascorso e cumulative. La deduplicazione riguarda i segnali che descrivono la stessa attività, preservando il parallelismo reale. Le politiche possono essere versionate e ricalcolate, mantenendo le revisioni approvate.

## ADR-003 — Architettura modulare CLI e daemon

**Stato:** approvato. DEC-014, DEC-011, DEC-012, DEC-016, DEC-024.

**Contesto.** La CLI semplifica la revisione, mentre attività della finestra e inattività richiedono un osservatore in background. L'ecosistema ActivityWatch può fornire adapter utili.

**Decisione.** Daemon locale e CLI con core condiviso, collector modulari e individuazione automatica dei repository con esclusioni e pausa. ActivityWatch rimane opzionale. L'OCR sarà sperimentato dopo la prima versione dei collettori.

**Conseguenze.** Il processo in background necessita di installazione, gestione del ciclo di vita, recupero e diagnostica. La UI web, desktop e MCP potranno utilizzare i servizi del core in futuro.

## ADR-004 — TypeScript, distribuzione progressiva e compatibilità

**Stato:** approvato. DEC-013, DEC-017, DEC-026.

**Contesto.** TypeScript è coerente con le convenzioni del progetto. Go e Rust sono alternative efficaci per componenti nativi e distribuzione, mentre Python offre un ampio ecosistema OCR e AI.

**Decisione.** TypeScript/Node.js per il core. Eventuali componenti nativi saranno scelti quando un requisito misurato li giustifica. Distribuzione iniziale tramite npm, con eseguibili precompilati successivi. La prima release supporta Linux e macOS.

**Conseguenze.** È necessario validare prestazioni del runtime, costo degli hook, accesso alle API native, driver SQLite e modalità di distribuzione sulle piattaforme target. Windows potrà essere integrato successivamente.

## ADR-005 — Persistenza locale ed eventi ricostruibili

**Stato:** approvato per SQLite, ricostruzione delle sessioni e conservazione. Il dettaglio di trasporto è una proposta tecnica. DEC-015, DEC-020, DEC-025.

**Contesto.** Gli hook possono essere concorrenti, duplicati, mancanti o fuori ordine. Occorre conservare le evidenze per poter spiegare e correggere un consuntivo.

**Decisione.** SQLite locale, eventi normalizzati e ricostruzione degli intervalli con annotazione della qualità. In caso di evento finale mancante, utilizzare le osservazioni e lo stato verificabile del processo. Conservazione illimitata come impostazione predefinita, con scadenza opzionale configurabile e cancellazione esplicita.

**Conseguenze.** Lo storico rimane disponibile per analisi e ricalcolo. La dimensione dell'archivio può crescere nel tempo, quindi saranno utili misure di occupazione, backup e strumenti di gestione. Il trasporto proposto usa un socket privato e una coda persistente per il recupero.

## ADR-006 — Attribuzione deterministica con evidenze

**Stato:** approvato. DEC-010, DEC-021, DEC-022, DEC-023.

**Contesto.** Prompt, branch, commit e contesto locale possono indicare issue differenti. La precisione delle associazioni deve essere verificabile anche senza API Jira.

**Decisione.** Usare regole deterministiche ed evidenze con confidenza qualitativa. Mantenere le attività a livello di progetto quando l'issue è incerta, suggerire una risoluzione e consentire correzioni e suddivisioni manuali. Suggerire regole ricorrenti e applicarle dopo conferma.

**Conseguenze.** Il sistema può lavorare offline senza classificatore AI obbligatorio. Un numero di attività rimarrà da revisionare. Le metriche di qualità delle associazioni guideranno l'eventuale introduzione di classificazione semantica.

## ADR-007 — Minimizzazione dei dati e riconoscimento avanzato opzionale

**Stato:** approvato per privacy, modularità e rinvio OCR. Tecnologia e connettori futuri da valutare. DEC-003, DEC-008, DEC-011, DEC-012.

**Contesto.** Le finestre, gli screenshot, i prompt e i connettori esterni possono fornire contesto utile, ma possono anche contenere informazioni riservate o consumare risorse.

**Decisione.** Hook, Git, finestra attiva e inattività per l'MVP. La persistenza predefinita comprende soltanto i metadati utili. I sorgenti di contesto avanzati sono opzionali, con futura sperimentazione di OCR e API autorizzate.

**Conseguenze.** La raccolta è progressiva. L'OCR e l'elaborazione semantica saranno valutati attraverso accuratezza, prestazioni, permessi necessari e quantità di attività rimaste senza contesto nell'MVP.

## ADR-008 — Licenza MIT

**Stato:** approvato. DEC-027.

**Contesto.** Il progetto è destinato alla distribuzione open source e deve disporre di una licenza esplicita.

**Decisione.** Adottare la [licenza MIT](https://opensource.org/license/mit), inclusa nel repository e dichiarata nel pacchetto npm.

**Conseguenze.** Distribuzione e riutilizzo seguono le condizioni MIT. Il pacchetto locale mantiene il flag private fino a una futura pubblicazione autorizzata.

## ADR-009 — Server MCP stdio locale

**Stato:** approvato. DEC-028, DEC-029.

**Contesto.** L'utente ha richiesto il supporto MCP per interagire con il timesheet attraverso gli agenti e gli strumenti di sviluppo.

**Decisione.** Usare l'SDK TypeScript MCP stabile v1, trasporto stdio e servizio applicativo condiviso con la CLI. Esporre strumenti di consultazione, assegnazione e approvazione locale. Offrire un'opzione di sola lettura. Supportare l'assegnazione esplicita di sessioni e mantenere prioritarie le correzioni per intervallo.

**Conseguenze.** Il server può funzionare a daemon spento, senza avviare il monitoraggio. Nessun endpoint di rete aggiuntivo. Migrazione SQLite alla versione 4 per le associazioni e il relativo storico, senza modificare le revisioni precedentemente approvate.

## ADR-010 — Quality gate ed eseguibili standalone

**Stato:** approvato per l'evoluzione ingegneristica. DEC-030.

**Decisione.** Aggiungere lint, controlli TypeScript, coverage con soglie, audit programmato, benchmark, diagnostica e pipeline GitHub Actions Linux/macOS. Distribuire anche eseguibili nativi tramite Node.js SEA a partire da Node.js 26, mantenendo la compatibilità npm con Node.js 24.

**Conseguenze.** La release dispone di verifiche ripetibili e di artifact con checksum e avvisi di licenza. La pipeline hosted potrà essere eseguita quando il repository sarà collegato a GitHub.

## ADR-011 — Supervisione locale con intento persistente e replay

**Stato:** approvato. DEC-031, DEC-032.

**Decisione.** Separare il supervisore dal worker, mantenere lock transazionali per i ruoli e generazioni di avvio/arresto, recuperare eventi in coda con ID stabili e chiudere conservativamente gli intervalli attraversati da riavvii osservati. Lo stop esplicito prevale sul riavvio automatico. Utilizzare test proprietà e test di crash reali per verificare il comportamento.

**Conseguenze.** Un ulteriore processo Node.js consente il recupero anche senza gestori di servizi esterni. L'avvio al login resta configurabile per garantire la ripresa a seguito del reboot. La latenza e il consumo del supervisore vengono misurati separatamente. Le attività remote senza evidenze adeguate richiedono ancora una revisione.

## Registro delle decisioni

| ID | Decisione | Stato |
|---|---|---|
| DEC-001 | Destinatari individuali, freelance e aziende, partendo dagli sviluppatori individuali. | Approvata |
| DEC-002 | Registrazione indipendente del tempo umano e AI, con politiche configurabili. | Approvata |
| DEC-003 | Collettori modulari, attivabili individualmente e privacy per impostazione predefinita. | Approvata |
| DEC-004 | Tempo umano proposto e tempo AI aggiungibile durante la revisione, con approvazione. | Approvata |
| DEC-005 | Sovrapposizioni ammesse tra issue diverse. | Approvata |
| DEC-006 | Ricostruzione euristica dei periodi non osservati, con evidenza dell'incertezza. | Approvata |
| DEC-007 | Sincronizzazione Jira automatica rinviata. | Approvata |
| DEC-008 | OCR locale e integrazioni API/OAuth da valutare per il contesto. | Esplorazione futura |
| DEC-009 | Durate cumulative anche sulla stessa issue per agenti indipendenti, mantenendo inizio e fine. | Approvata |
| DEC-010 | Attività a livello di progetto con suggerimento di issue e correzione manuale. | Approvata |
| DEC-011 | Hook Claude Code/Codex, Git, finestra attiva e rilevamento inattività nell'MVP. | Approvata |
| DEC-012 | OCR rinviato alla fase successiva. | Approvata |
| DEC-013 | Core TypeScript con componenti nativi eventuali e motivati. | Approvata |
| DEC-014 | Architettura CLI + daemon locale. | Approvata |
| DEC-015 | SQLite locale. | Approvata |
| DEC-016 | ActivityWatch come integrazione opzionale. | Approvata |
| DEC-017 | npm inizialmente, eseguibili precompilati in seguito. | Approvata |
| DEC-018 | Registrazione separata attesa ed esecuzione, conteggio configurabile. | Approvata |
| DEC-019 | Tempo dei subagenti separato e contabilizzazione configurabile. | Approvata |
| DEC-020 | Stima della fine di una sessione interrotta da eventi e stato del processo. | Approvata |
| DEC-021 | Conflitti tra issue risolti con evidenze e revisione. | Approvata |
| DEC-022 | Suggerimento di regole persistenti con conferma dell'utente. | Approvata |
| DEC-023 | Attribuzione multi-issue con suddivisione manuale in caso di ambiguità. | Approvata |
| DEC-024 | Rilevamento automatico dei repository con possibilità di esclusione e sospensione. | Approvata |
| DEC-025 | Conservazione illimitata per impostazione predefinita, con scadenza finita opzionale. | Approvata |
| DEC-026 | Supporto iniziale Linux e macOS. | Approvata |
| DEC-027 | Licenza open source MIT. | Approvata |
| DEC-028 | Server MCP locale stdio con SDK TypeScript v1 e modalità opzionale di sola lettura. | Approvata |
| DEC-029 | Assegnazioni di sessione versionate e persistenti, con precedenza alle correzioni del singolo intervallo. | Approvata |
| DEC-030 | CI multipiattaforma, quality gate, audit, benchmark, diagnostica ed eseguibili Node.js SEA. | Approvata |
| DEC-031 | Supervisore e intento persistente, lock transazionali, riavvio con backoff, recupero della coda e rilevamento reboot. | Approvata |
| DEC-032 | Property-based testing degli intervalli concorrenti e prove di crash/replay su processi reali. | Approvata |
| DEC-033 | Rendicontazione indipendente da Jira per nome del repository Git o cartella di lavoro e vista CLI live. L'identità locale raggruppa i worktree e distingue cartelle omonime. | Approvata |
| DEC-034 | Priorità al riferimento univoco del prompt, inferenza nei turni successivi della stessa chat a contesto invariato e replay storico con anteprima e applicazione esplicita. | Approvata |
