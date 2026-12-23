# Guida operativa — wagliu-faticat 0.5.0

## Installazione locale

Requisiti principali: Node.js 24+, npm e Git. I comandi sono pensati per Linux e macOS.

Per installare una versione pubblicata sul registry npm:

```bash
npm install -g wagliu-faticat
wagliu-faticat --version
```

Dal repository:

```bash
npm ci
npm run build
npm pack
npm install -g ./wagliu-faticat-0.5.0.tgz
wagliu-faticat --help
```

In alternativa si può invocare direttamente `node dist/src/cli/main.js`.

Dopo l'aggiornamento, se il daemon era in esecuzione, riavviarlo con il gestore di avvio configurato oppure tramite `wagliu-faticat daemon stop` seguito da `wagliu-faticat daemon start`. In questo modo CLI e daemon usano la stessa versione.

## Configurazione degli agenti e daemon

`wagliu-faticat setup` rileva Claude Code e Codex, aggiunge i propri hook alle configurazioni utente esistenti e avvia il daemon. Si può scegliere un solo agente tramite `--agent claude` oppure `--agent codex`. `--no-start` configura gli hook senza avviare il daemon. Per Codex, la revisione e fiducia degli hook tramite `/hooks` sono richieste dal client quando applicabile.

L'avvio automatico al login è opzionale tramite `wagliu-faticat startup install` o `setup --autostart`. Su Linux viene predisposto un servizio systemd utente, quando disponibile. Su macOS viene predisposta una LaunchAgent. La configurazione viene attivata secondo i meccanismi della piattaforma. Se il gestore di avvio utente è indisponibile si può usare l'avvio manuale.

| Comando | Comportamento |
|---|---|
| `wagliu-faticat daemon start` | Avvia il monitoraggio locale con supervisione e riavvio automatico. |
| `wagliu-faticat daemon stop` | Arresta il monitoraggio e disabilita il recupero automatico, anche dopo un riavvio. Gli hook possono continuare ad accodare metadati fino alla successiva elaborazione esplicita. |
| `wagliu-faticat pause` / `resume` | Sospende o riprende la raccolta, inclusi gli hook. |
| `wagliu-faticat status` | Mostra disponibilità del daemon, sessioni e capacità del monitor desktop. |
| `wagliu-faticat hooks remove all` | Rimuove esclusivamente gli hook gestiti dall'applicazione. |
| `wagliu-faticat startup remove` | Rimuove l'avvio automatico gestito dall'applicazione. |

La supervisione, il recupero automatico degli eventi e la gestione del riavvio sono descritti in [Recupero e concorrenza](recovery.md).

I comandi di consultazione, correzione e configurazione funzionano anche con daemon fermo, attraverso la stessa esclusione del writer locale. Consultare lo storico non riavvia automaticamente i collettori.

## Monitoraggio umano

Per impostazione predefinita il monitor desktop è abilitato all'avvio del daemon. Si può disabilitare anticipatamente con `wagliu-faticat config set monitorHuman false`.

| Ambiente | Adapter implementati | Dipendenze o limitazioni |
|---|---|---|
| Linux X11 | `xprop` per finestra e `xprintidle` per inattività | Strumenti disponibili nell'ambiente desktop. |
| Linux Wayland | KWin tramite `kdotool`, inattività tramite protocollo nativo `ext_idle_notifier_v1`, Mutter/KDE DBus o `swayidle` | La copertura dipende dal compositor e dagli strumenti installati. [kdotool](https://github.com/jinliu/kdotool), [swayidle](https://github.com/swaywm/swayidle) |
| macOS | `osascript` per applicazione/finestra e `ioreg` per idle | L'OS può richiedere permessi di accessibilità/automazione. Da verificare su macchina macOS reale. |
| ActivityWatch | Lettura opzionale delle ultime attività window/AFK dal server locale | Abilitazione con `wagliu-faticat config set activityWatch true`. Richiede watcher funzionanti sul dispositivo. |

`status` indica esplicitamente se finestra e inattività sono osservabili. Il collector recupera i parametri grafici mancanti dal gestore systemd dell’utente. Quando il segnale di inattività è indisponibile registra `human.unavailable` e chiude l’intervallo all’ultima osservazione. Gli hook degli agenti continuano a funzionare indipendentemente dal monitoraggio grafico.

## Rendicontazione e revisione

```bash
wagliu-faticat today
wagliu-faticat week
wagliu-faticat month
wagliu-faticat review
wagliu-faticat review --all
wagliu-faticat today --date 2026-12-20 --json
wagliu-faticat today --by-project
wagliu-faticat week --by-project --json
wagliu-faticat watch --by-project
wagliu-faticat watch --interval 5 --count 3 --json
```

Le colonne umano, AI, attesa e subagente mostrano i tempi separati. Il totale applica la politica di conteggio. Le esecuzioni concorrenti indipendenti si sommano anche sulla stessa issue. Il tempo trascorso è calcolato dall'unione degli intervalli.

Con `--by-project` il report aggrega tutte le attività del repository Git o, se Git è assente, della cartella di lavoro ricevuta dall'agente. I worktree dello stesso repository confluiscono nello stesso gruppo. Il nome locale compare in `projectName` nel JSON e in `project_name` nel CSV. Anche il report ordinario mostra il nome locale per le attività prive di chiave progetto o issue. Quando non è disponibile un repository, due cartelle con lo stesso nome e percorsi diversi restano gruppi distinti. La chiave Jira continua a essere opzionale per valutare il tempo di progetto.

`watch` aggiorna ogni cinque secondi le attività aperte, il tempo osservato, lo stato della coda e il riepilogo giornaliero. Gli intervalli aperti crescono fino all'ultima evidenza ricevuta. `Ctrl+C` chiude la vista; `--interval` modifica la frequenza e `--count` consente un numero finito di campioni. In modalità `--json` ogni campione è una singola riga JSON. La vista segue il daemon durante il recupero e non avvia il monitoraggio quando è fermo.

Le attività con attribuzione incerta, stimate o senza issue sono evidenziate nella revisione. Per assegnare, correggere o suddividere un intervallo usare l'identificativo esposto da `review`.

```bash
wagliu-faticat assign INTERVAL_ID --issue APP-123
wagliu-faticat assign INTERVAL_ID --project APP --organization cliente-a
wagliu-faticat edit INTERVAL_ID --end 2026-12-20T11:30:00+01:00
wagliu-faticat split INTERVAL_ID --at 2026-12-20T10:30:00+01:00 --first APP-123 --second APP-456
wagliu-faticat ignore INTERVAL_ID
wagliu-faticat restore INTERVAL_ID
wagliu-faticat add --start 2026-12-20T14:00:00+01:00 --end 2026-12-20T15:00:00+01:00 --issue APP-789
```

`ignore` esclude l'intervallo dal conteggio preservando le associazioni e gli orari già corretti. `restore` su un intervallo escluso lo reinserisce con le correzioni precedenti; su un intervallo incluso annulla la correzione manuale. Dopo una suddivisione, usare l'identificativo del singolo segmento mostrato dalla revisione per correggerlo senza alterare gli altri. Consultare nuovamente la revisione dopo aver modificato i segmenti.

Per approvare una revisione immutabile e ottenere un file utilizzabile per la rendicontazione manuale su Jira:

```bash
wagliu-faticat approve
wagliu-faticat today --approved
wagliu-faticat export --approved --format csv > consuntivo.csv
wagliu-faticat export --approved --format json > consuntivo.json
```

I comandi `review`, `approve` ed `export` accettano `--period today|week|month` e `--date YYYY-MM-DD`. L'approvazione conserva una revisione del consuntivo con politica di conteggio, intervalli e durate. Nuovi eventi e correzioni possono modificare la proposta corrente lasciando disponibile il precedente snapshot approvato.

## Progetti e monorepo

Le associazioni possono essere impostate per repository e sottodirectory, ciascuna con eventuale organizzazione. Sono disponibili suggerimenti quando le correzioni ripetute indicano lo stesso progetto.

```bash
wagliu-faticat projects
wagliu-faticat projects set /workspace/gestionale GEST --organization cliente-a
wagliu-faticat projects set /workspace/gestionale API --path packages/api --organization cliente-a
wagliu-faticat projects remove /workspace/gestionale --path packages/api
```

Un riferimento a una issue può provenire da prompt, branch, commit recente o finestra. Solo i riferimenti necessari vengono conservati. I conflitti e le attività associate solamente a un progetto possono essere corretti durante la revisione.

Un riferimento esplicito nel prompt ha priorità sulle citazioni incidentali, sul branch e sui commit. Un’operazione Jira con un identificativo strutturato fornisce un’ulteriore evidenza, senza conservare il corpo della chiamata. I turni della stessa chat possono ereditare la task attraversando repository correlati e cartelle temporanee. Una nuova chat, un checkout incompatibile o più task esplicite richiedono una nuova attribuzione. Le assegnazioni manuali di sessione e intervallo mantengono la priorità.

## Rielaborazione dello storico degli hook

La versione 0.4.2 consente di ricalcolare l'attribuzione degli eventi normalizzati già salvati. L'anteprima è predefinita e mostra le associazioni e i totali prima e dopo la rielaborazione. `--apply` rende persistente la nuova attribuzione delle attività selezionate. Per limitare la rielaborazione a una chat, recuperare il suo identificativo con `sessions`.

```bash
wagliu-faticat replay --dry-run --period today --agent claude
wagliu-faticat replay --apply --period today --agent claude
wagliu-faticat replay --dry-run --date 2026-12-20 --agent claude --session SESSION_ID --json
wagliu-faticat replay --all --dry-run
wagliu-faticat replay --all --apply --expect PLAN_ID
wagliu-faticat replay --all --transcripts --dry-run
wagliu-faticat replay --all --transcripts --apply --expect PLAN_ID
```

Il replay opera sul registro persistente degli hook e conserva eventi originali, durate, correzioni manuali e revisioni approvate. Con `--transcripts` vengono consultati anche i transcript originali locali di Claude e Codex, per le sessioni già registrate. Il motore ricostruisce le richieste effettive, gli obiettivi dei subagenti, le operazioni Jira strutturate, i progetti e il tempo nativo confrontabile con gli intervalli degli hook. I testi vengono elaborati in memoria e non vengono salvati nell’archivio. I casi ambigui rimangono a livello di progetto. Il nuovo criterio degli hook è utilizzato anche in tempo reale; la riconciliazione dei transcript storici richiede il replay esplicito, mentre le revisioni approvate conservano i valori originali. L'applicazione è idempotente e riguarda l'intero intervallo selezionato, anche quando supera il confine del periodo richiesto.

Con `--all` la rielaborazione analizza l'intero archivio disponibile, anche su più periodi. Il riepilogo distingue nuove associazioni, riassegnazioni, rimozioni di issue e variazioni dei soli metadati. L'anteprima restituisce un `planId`; passandolo a `--apply --expect` l'applicazione si interrompe se le modifiche previste non coincidono più. Le modifiche agli intervalli in corso o ai transcript possono invalidare l’anteprima; in quel caso occorre generarla nuovamente. Il replay dei transcript aggiorna solo associazioni derivate e lascia le durate osservate e le revisioni approvate intatte. Se un transcript è assente, il registro degli hook rimane l’unica evidenza.

Le regole `projects set` possono identificare anche una cartella senza Git. In quel caso si usa la cartella di lavoro esatta, normalizzata sul filesystem. Se l'agente non comunica alcuna cartella, l'attività rimane senza contesto di progetto.

## Configurazione e privacy

```bash
wagliu-faticat config
wagliu-faticat config set idleSeconds 300
wagliu-faticat config set policy.ai true
wagliu-faticat config set policy.waiting false
wagliu-faticat config set policy.subagent true
wagliu-faticat config set excludedApps '["Personal Browser"]'
wagliu-faticat config set excludedPaths '["/workspace/private-project"]'
```

I valori iniziali contano tempo umano, AI e subagenti indipendenti, mantenendo il tempo di attesa come metrica separata. L'inattività predefinita è di 300 secondi, il campionamento desktop avviene ogni 15 secondi e le durate umane risultano stimate.

Le modifiche delle singole preferenze vengono serializzate dal writer locale, preservando gli aggiornamenti concorrenti a chiavi diverse. Le esclusioni dei percorsi coprono anche i collegamenti simbolici risolvibili sul filesystem. Per i workspace Git identificati dal monitor desktop viene applicata l'esclusione anche al repository comune dei worktree.

I dati locali si trovano in `$XDG_STATE_HOME/wagliu-faticat` (equivalente predefinito `~/.local/state/wagliu-faticat`) su Linux e in `~/Library/Application Support/wagliu-faticat` su macOS. Per un archivio alternativo si può impostare `WAGLIU_HOME` prima di invocare la CLI. Integrazioni installate e daemon fanno riferimento al percorso configurato.

## Conservazione e backup

La conservazione è illimitata per impostazione predefinita. Il mantenimento dello storico non richiede alcuna configurazione aggiuntiva.

```bash
wagliu-faticat retention
wagliu-faticat retention unlimited
wagliu-faticat retention 90
wagliu-faticat prune
wagliu-faticat backup ./wagliu-backup.sqlite
```

La scadenza opzionale riguarda gli eventi elementari, con conservazione degli eventi ancora necessari a ricostruire sessioni a cavallo del limite. Le revisioni approvate e le correzioni manuali vengono mantenute. Con la conservazione illimitata non vengono eseguite cancellazioni automatiche. Il backup tramite SQLite elabora la coda disponibile, genera una copia coerente del database in un nuovo file e ne forza la scrittura su disco, senza sovrascrivere file esistenti. Le preferenze di configurazione sono conservate separatamente nel file `config.json`.

`wagliu-faticat purge --all` elimina esplicitamente lo storico locale, comprese le revisioni e le regole memorizzate, e svuota gli eventi in coda. Prima di usarlo, valutare un backup. Per impedire la raccolta di nuovi eventi in seguito alla cancellazione è possibile mettere in pausa il monitoraggio.

## Server MCP e diagnostica

Il comando `wagliu-faticat mcp` avvia un server MCP stdio locale per Claude Code, Codex e altri client MCP compatibili. Consultare [Server MCP](mcp.md) per la registrazione, gli strumenti e la modalità in sola lettura. `wagliu-faticat sessions` elenca le sessioni e `wagliu-faticat session assign codex SESSION_ID --issue APP-123` imposta un'associazione esplicita. Il comando `session clear codex SESSION_ID` la rimuove.

`wagliu-faticat doctor` mostra gli esiti delle verifiche di configurazione. Il comando accetta `--json` per la consultazione automatizzata.

## Licenza

MIT. Il pacchetto è predisposto per la distribuzione pubblica sul registry npm. La configurazione degli hook e il monitoraggio rimangono operazioni esplicite dopo l'installazione.
