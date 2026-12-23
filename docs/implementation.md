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

## Incremento 0.2.0 — MCP e miglioramenti ingegneristici

### Review

| Review | Ambito | Risultato |
|---|---|---|
| R4 | Server MCP e associazioni di sessione | Trasporto stdio predisposto sul servizio esistente. Consultazione a daemon fermo, risultati paginati con metadati minimizzati, modalità read-only e tool di scrittura esplicitamente documentati. Verificata la migrazione dello schema 3 a 4, la prevalenza delle correzioni di intervallo e l'immutabilità degli snapshot approvati. |
| R5 | Qualità e diagnostica | Aggiunti static checks, ESLint, coverage con gate, diagnostica senza avvio del daemon e test delle configurazioni systemd/LaunchAgent. La valutazione delle dipendenze di coverage ha evidenziato vulnerabilità moderate transitive: scelto il coverage integrato di Node.js, con audit finale senza vulnerabilità note. |
| R6 | Distribuzione e integrazione continua | Eseguibile Linux x64 creato con Node.js ufficiale 26.15.0, bundle SDK incluso, verifica di avvio daemon e reale hook installato nel test isolato, SQLite e MCP stdio. Generati checksum e avvisi delle licenze bundle. Pipeline GitHub Actions con riferimenti delle azioni pinned a commit e validazione mediante actionlint. |

### Verifiche

- 30 test core, CLI, MCP e doctor, oltre a 2 test dei client nativi contro provider simulati. Tutti superati su Node.js 24.24.0 e 26.15.0.
- Coverage misurato del codice eseguibile: linee 84,27%, diramazioni 68,05%, funzioni 85,29%. Gate 80%, 65%, 80% rispettivamente.
- TypeScript strict rafforzato, ESLint e audit npm superati.
- Package npm e binario standalone verificati localmente; il binario Linux è generato da runtime Node.js ufficiale, senza dipendenze da un'installazione Node esterna.
- Workflow CI validato staticamente. Il repository non è ancora collegato a un remote GitHub, quindi nessuna esecuzione hosted è stata effettuata.

### Benchmark 0.2.0

30 processi hook su Linux x86_64, Node.js 26.15.0, repository Git reale e monitor desktop disattivato. Mediana 52 ms, p95 55,6 ms, massimo 56,3 ms. Daemon RSS 64,1 MiB, CPU idle 0,02% nel breve campione di circa tre secondi. Questi sono dati sperimentali e possono variare con hardware e carico. Il benchmark è ripetibile tramite `npm run benchmark`.

La guida MCP contiene gli strumenti e i comandi di registrazione. La guida di engineering documenta i controlli, la distribuzione e le validazioni future. Le configurazioni dei client reali nella macchina dell'utente vengono modificate solamente su richiesta esplicita tramite i comandi di registrazione. Restano aperte le verifiche di monitoraggio grafico sui sistemi reali, il rilascio macOS nativo e la copertura avanzata degli hook.

## Incremento 0.3.0 — Recupero automatico e concorrenza

### Review

| Review | Ambito | Risultato |
|---|---|---|
| R7 | Supervisione e proprietà del daemon | Separati supervisore e worker, con intento persistito, generazioni e identità dei processi. Verificati riavvio dopo SIGKILL, adozione del worker dopo perdita del supervisore, avvii concorrenti e stop esplicito. |
| R8 | Durabilità e recupero | Introdotti replay in batch transazionali, recupero dei file temporanei completi, quarantena e watermark della cancellazione. Verificati backlog superiore a mille eventi, duplicati, immutabilità dei consuntivi approvati e separazione degli intervalli tra boot. |
| R9 | Intervalli concorrenti | Le proprietà generate hanno guidato la correzione dei confini temporali coincidenti e dell'ereditarietà del contesto dei subagenti. Verificate somme cumulative, unione del tempo trascorso, ordinamento, replay e clipping. |

### Verifiche

- 42 test core, CLI, MCP, diagnostica e recupero, inclusi cinque test generativi con 2.500 scenari complessivi per esecuzione. Due ulteriori test nativi con Claude Code e Codex contro endpoint locali simulati, per un totale di 44 test su Node.js 24.24.0 e 26.15.0.
- Coverage su Node.js 26.15.0: linee 85,08%, diramazioni 69,60%, funzioni 85,37%. Gate rispettati. TypeScript, ESLint e audit npm superati.
- Arresti forzati reali del worker, del supervisore e di entrambi i processi. Il cambio di boot è verificato tramite simulazione dell'identificativo di avvio. Rimangono da eseguire le prove di login e riavvio su macOS e quelle di rilevamento desktop nelle sessioni grafiche reali.

### Benchmark 0.3.0

30 processi hook su Linux x86_64, Node.js 26.15.0, contesto Git attivo e monitor desktop disattivato. Mediana 52,8 ms, p95 57 ms, massimo 57,8 ms. Worker RSS 64,4 MiB, supervisore RSS 63 MiB e CPU idle del worker 0,04%. In una prova di SIGKILL del worker il servizio è tornato disponibile in 811 ms. Le misure sono sperimentali e ripetibili con `npm run benchmark`.

La [guida al recupero](recovery.md) documenta anche l'attivazione al login, la migrazione da versioni precedenti e i limiti relativi alle evidenze degli agenti.

## Incremento 0.4.0 — Progetti locali e monitoraggio live

| Review | Ambito | Risultato |
|---|---|---|
| R10 | Attribuzione e persistenza | Gli eventi reali di Codex Desktop contenevano già il repository Git anche quando il report lasciava vuoto il progetto. Introdotta la proiezione `projectName` basata sul repository comune o sulla cartella di lavoro. I gruppi distinguono i percorsi omonimi e uniscono i worktree dello stesso repository. La scoperta di cartelle non Git rispetta le esclusioni e l'ordine degli eventi. |
| R11 | Report e monitoraggio | `--by-project` e `groupBy: project` aggregano tutte le attività del progetto locale, preservando il conteggio cumulativo, il tempo trascorso e l'attribuzione Jira originale. `watch` usa le richieste diagnostiche e di report esistenti, aggiorna i secondi osservati e attende il daemon in caso di recupero. Le viste MCP e CSV espongono il nome locale senza i percorsi. |

- 46 test core e CLI superati, inclusi i 2.500 scenari generativi. Due test nativi aggiuntivi superati con Claude Code e Codex tramite provider simulati su Node.js 24.24.0 e 26.15.0.
- Coverage: linee 85,88%, diramazioni 70,67%, funzioni 87,03%. TypeScript, ESLint e audit npm superati.
- Binario Linux con runtime Node.js 26 ufficiale verificato, incluse cartella senza Git, raggruppamento e vista live, hooks, SQLite, recupero dopo crash e MCP.
- Prova effettiva nella chat Codex Desktop: il raggruppamento del consuntivo locale ha rilevato 9 minuti e 27 secondi cumulativi sul repository `wagliu-faticat` durante un campione di sviluppo, includendo il lavoro senza issue. I dati precedentemente registrati sono utilizzabili senza migrazione dello schema.
- Il nome di una cartella non Git deriva dalla directory di lavoro comunicata dall'agente. È possibile consolidare le cartelle tramite regole di progetto per le rendicontazioni per chiave di progetto. Il monitor desktop richiede ancora un adapter finestra/idle funzionante in KDE/Wayland.
- Verificato anche il pacchetto npm installato in un prefisso isolato. L'aggiornamento dell'installazione locale ha preservato il database, l'intento di recupero e lo storico. Il nuovo servizio systemd e il server MCP stdio hanno restituito il riepilogo per progetto con la sessione Desktop ancora attiva.

## Patch 0.4.1 — Consolidamento

| Review | Ambito | Risultato |
|---|---|---|
| R12 | Ricostruzione e concorrenza | Gli eventi tardivi con identità di turno/subagente già conclusa non riaprono intervalli. Le suddivisioni persistite vengono limitate all'evidenza ricostruita, evitando durate aggiuntive dopo replay. |
| R13 | Correzioni e storico | L'esclusione mantiene le correzioni preesistenti, comprese quelle recuperabili dallo storico delle versioni precedenti. Le correzioni dei singoli segmenti preservano i segmenti adiacenti e le suddivisioni rispettano gli orari modificati manualmente. Le revisioni approvate rimangono immutabili. |
| R14 | Persistenza, privacy e prestazioni | Backup con elaborazione preventiva della coda e flush del file; esclusioni dei percorsi con confronto dei confini delle directory. Indicizzazione delle regole in memoria per repository, accesso SQLite diretto per le attività manuali e riduzione delle letture ripetute delle regole. |

- 50 test core e CLI superati, inclusi 3.000 scenari generativi suddivisi in sei proprietà. Due test nativi con Claude Code e Codex superati su Node.js 24.24.0 e 26.15.0. Coverage linee 86,68%, diramazioni 73,06%, funzioni 88,10%. TypeScript, ESLint e audit npm superati.
- Microbenchmark sintetico locale su 10.000 intervalli, 500 regole e sette ripetizioni, con uguaglianza verificata delle attribuzioni: mediana 31,58 ms nella 0.4.0 e 7,12 ms nella 0.4.1. Le misure si riferiscono alla fase di applicazione delle regole e delle correzioni, non all'intera richiesta di report.
- Eseguibile Linux x64 creato con Node.js 26 ufficiale e verificato con i test di recupero, hook, SQLite e MCP. La patch mantiene i comandi e il modello di contabilizzazione esistenti.
- Resta da verificare il rilevamento desktop su sessioni KDE/Wayland con provider di finestra e inattività effettivamente disponibili e la validazione macOS nativa.
- Benchmark dell'hook su Linux (30 chiamate, contesto Git): mediana 58,3 ms, p95 66,3 ms, recupero del worker in 1.013 ms. Misura sperimentale; l'esecuzione di una singola prova non stabilisce un andamento prestazionale. Verificato anche il pacchetto npm in un prefisso isolato.

## Patch 0.4.2 — Attribuzione delle chat e replay storico

| Review | Ambito | Risultato |
|---|---|---|
| R15 | Attribuzione esplicita | Riprodotto un caso reale di Claude Desktop in cui il branch conservava una issue precedente e il prompt indicava una nuova issue. Il prompt univoco prevale sulle evidenze Git. Le continuazioni senza riferimenti espliciti ereditano l'ultimo riferimento della stessa chat a contesto invariato, con confidenza media. I riferimenti multipli e i cambi di contesto interrompono l'inferenza. |
| R16 | Replay e integrità storica | Lo schema 6 conserva la proiezione precedente degli eventi storici fino alla rielaborazione esplicita. Il comando `replay` mostra la variazione di attribuzioni e totali e applica il nuovo criterio mediante marcatori transazionali idempotenti. Le correzioni manuali e gli snapshot approvati sono preservati. La modalità anteprima non applica marcatori né rielabora la coda offline. |

- 54 test core e CLI superati, inclusi i 3.000 scenari generativi preesistenti. Due test aggiuntivi dei client nativi superati su Node.js 24.24.0 e 26.15.0. Coverage linee 86,85%, diramazioni 75,04%, funzioni 88,56%. TypeScript, ESLint e audit npm superati.
- Verificati la migrazione da schema 5, l'indipendenza tra chat simultanee, la precedenza delle correzioni, l'immutabilità delle approvazioni e l'idempotenza del replay su sessioni selezionate. Il nuovo criterio è immediato per gli eventi futuri. La rielaborazione storica usa solo gli eventi minimizzati già acquisiti, senza accedere ai prompt integrali o ai transcript dei client.
- Riprodotta e verificata anche la riapertura di una chat esistente e la transizione dal branch precedente al branch che conferma la issue ereditata. La prova in archivio isolato ha confermato il recupero del residuo prima di aggiornare il servizio locale. Pacchetto npm ed eseguibile Linux standalone verificati.

## Patch 0.4.3 — Replay completo e distribuzione npm

| Review | Ambito | Risultato |
|---|---|---|
| R17 | Anteprima dello storico | Il replay supporta l'intero archivio senza limiti di calendario e mostra i conteggi delle issue aggiunte, riassegnate, rimosse e delle sole variazioni dei metadati. Verificati archivi vuoti e intervalli in giorni differenti. |
| R18 | Coerenza tra anteprima e applicazione | Il `planId` è un'impronta del piano storico. `--apply --expect` rifiuta una rielaborazione variata prima di scrivere i marcatori. Le nuove attività indipendenti non alterano il piano. I marker restano transazionali e i consuntivi approvati immutabili. |
| R19 | Packaging pubblico | Autorizzata la prima pubblicazione pubblica del pacchetto MIT. Aggiunti metadati del repository e configurazione del registry pubblico; i file di configurazione con possibili segreti sono esclusi da Git. La lista dei file distribuiti resta esplicita. |

- 55 test core e CLI superati, inclusi i 3.000 scenari generativi. Coverage linee 86,82%, diramazioni 75,08%, funzioni 88,60%. TypeScript, ESLint e audit npm superati.
- Entrambi i test dei client nativi superati su Node.js 24.24.0 e 26.15.0. Verificato l'eseguibile standalone Linux x64. La previsualizzazione npm ha confermato una distribuzione composta da codice compilato, documentazione, manifest e licenza, senza archivi locali o file di credenziali.

## Automazione delle pubblicazioni npm

| Review | Ambito | Risultato |
|---|---|---|
| R20 | Affidabilità della CI | Diagnosticato il fallimento di GitHub Actions durante la risoluzione di `setup-node`; il riferimento conteneva un errore di un carattere. Verificati i riferimenti delle azioni ufficiali e corretto il commit. |
| R21 | Integrità della distribuzione | La pubblicazione da tag riusa la CI multipiattaforma e distribuisce l'artifact npm già installato e verificato dal relativo smoke test, dopo controllo di versione e provenienza del commit da `main`. I permessi OIDC sono limitati al job di pubblicazione; disabilitata la cache nelle esecuzioni dei tag. |

- Validazione dei workflow con actionlint 1.7.12. TypeScript, ESLint, 55 test core/CLI, gate di coverage (linee 86,82%, diramazioni 74,98%, funzioni 88,60%) e audit npm superati su Node.js 26.15.0. Superati anche i due test nativi e gli smoke test del pacchetto npm e del binario Linux.
- La verifica effettiva del Trusted Publishing richiede una nuova versione npm, dopo la registrazione iniziale del pacchetto e del relativo publisher OIDC.

## Patch 0.4.4 — Concorrenza delle preferenze e privacy dei percorsi

| Review | Ambito | Risultato |
|---|---|---|
| R22 | Aggiornamenti concorrenti | Nella versione pubblicata 0.4.3, una prova con cinque comandi CLI simultanei ha perso le modifiche a pausa e frequenza di campionamento. La modifica di una singola chiave ora avviene nel writer sotto la stessa coordinazione delle altre operazioni. Verificati aggiornamenti indipendenti, anche delle chiavi policy, con daemon fermo e attivo. Un valore non valido lascia intatte le preferenze. |
| R23 | Esclusioni e contesto Git | Riprodotto l'aggiramento di un'esclusione tramite un alias simbolico verso una sottocartella Git. Il confronto considera sia la forma lessicale sia il percorso fisico disponibile. Il contesto Git conserva gli spazi negli assoluti, risolve la directory effettiva e distingue i nomi che iniziano con `..` dalla risalita di directory. Il monitor desktop applica le esclusioni anche al repository comune dei worktree. |

- 57 test core/CLI e due test nativi (59 complessivi) superati su Node.js 24.24.0 e 26.15.0. Coverage su Node.js 26: linee 87,40%, diramazioni 76,29%, funzioni 89,24%. TypeScript, ESLint e audit npm superati.
- Verificati il pacchetto installabile e il binario standalone Linux tramite gli smoke test di CLI, recupero, hook, SQLite e MCP. I test utilizzano archivi isolati. Per le installazioni aggiornate con daemon già in esecuzione è documentato il riavvio del processo per allinearlo alla versione della CLI.
- Il comportamento delle esclusioni desktop è verificato tramite letture simulate. Le prove con provider grafici effettivi restano da svolgere sui sistemi target.

### Verifica della pubblicazione automatica

- Il tag `v0.4.4` ha attivato il [workflow di release](https://github.com/lucafulgenzi/wagliu-faticat/actions/runs/50795376358/attempts/2). Il primo tentativo si è fermato per l'indisponibilità di un runner macOS ARM64. Il retry del job fallito ha completato la matrice Linux/macOS, l'audit, il benchmark e la pubblicazione attraverso Trusted Publishing OIDC, senza autenticazione interattiva npm.
- Verificato che la versione `latest` sul registry sia `0.4.4`. Il tarball scaricato da npm corrisponde all'impronta SHA-512 del registry e supera lo smoke test CLI/MCP in un archivio temporaneo.
- `npm audit signatures` ha verificato le firme di 96 pacchetti e le attestazioni di 18 pacchetti. L'attestazione SLSA della 0.4.4 identifica `publish.yml`, il tag `v0.4.4`, il commit della release, il run GitHub e l'impronta del pacchetto pubblicato.

## Evoluzione 0.5.0 — Attribuzione e riconciliazione dei transcript

| Review | Ambito | Risultato |
|---|---|---|
| R24 | Task e progetto | Riprodotte attribuzioni da citazioni incidentali, notifiche sintetiche, branch condivisi e passaggi in cartelle temporanee. Il riconoscimento distingue richieste esplicite, citazioni e riferimenti Jira strutturati. Il contesto logico segue i servizi correlati, conserva il checkout osservato e mantiene indipendenti sessioni e subagenti. |
| R25 | Riconciliazione storica | `replay --transcripts` associa sessioni native già osservate e intervalli degli hook. La proiezione conserva tempi, identificativi, correzioni, policy e revisioni approvate. Lo schema 7 registra solo evidenze derivate; le task congiunte rimangono a livello di progetto. I transcript mancanti, ruotati o oltre i limiti di lettura non producono attribuzioni inventate. Anteprima, piano verificato, applicazione idempotente e cancellazione degli indizi orfani sono coperti dai test. |
| R26 | Tempo osservato e cumulativo | Verificato che la durata cumulativa sia la somma del tempo assegnato e di quello ancora da attribuire. Il report espone anche l’unione del tempo selezionato. I turni Codex usano gli identificativi e i confini nativi, inclusi i messaggi di steering nello stesso turno. La compatibilità MCP evita nuovi raggruppamenti per repository nei client già aperti. |
| R27 | Linux Wayland | Riprodotto un daemon systemd privo di `DISPLAY`, `WAYLAND_DISPLAY` e `XDG_SESSION_TYPE`. Recuperati selettivamente i parametri grafici del manager utente. Il client nativo di `ext_idle_notifier_v1` supporta notifiche v1/v2 senza registrare input. Le finestre KDE sono rilevate tramite `kdotool` quando disponibile. Le interruzioni del segnale grafico rimangono distinguibili dall’inattività. |

- Il replay completo di un archivio reale è stato provato su una copia prima dell’applicazione effettiva. Il confronto del consuntivo con la versione precedente ha verificato l’identità e gli orari di 353 intervalli. In revisione è stata individuata e corretta la fusione accidentale di quattro segmenti dovuta a osservazioni Git del checkout secondario. La chiave di segmentazione resta separata dall’evidenza di attribuzione. Il tempo cumulativo e osservato è invariato. Una seconda anteprima del replay risulta idempotente e le aggregazioni per progetto coincidono tramite CLI e client MCP già aperto. Le attività condivise non vengono suddivise arbitrariamente.
- Per il monitoraggio locale, verificati il protocollo Wayland con un breve controllo della sola notifica di inattività e la finestra attiva su KDE Plasma. Il primo campione può rimanere indisponibile fino al primo input o alla scadenza della soglia di inattività. Il tempo umano storico in assenza del segnale non può essere ricostruito dagli hook AI. I test su macOS e altri compositor reali restano da svolgere.
- L’analisi integrata di Jira, prompt, actor e workspace è euristica e locale; i casi senza evidenze univoche rimangono da revisionare. Non è introdotto un provider LLM esterno obbligatorio. Le verifiche di durata e attribuzione nativa non creano nuovi eventi da transcript non osservati.
- Verifiche finali Linux, Node.js 26.15.0: 73 test automatizzati, due test nativi con provider isolati, TypeScript ed ESLint superati. Gate di coverage: 88,30% linee, 78,35% diramazioni, 90,27% funzioni. Audit delle dipendenze runtime a zero vulnerabilità, smoke test npm e binario standalone riusciti. Nessun aggiornamento della configurazione personale degli agenti.
