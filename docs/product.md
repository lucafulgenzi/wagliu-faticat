# Visione e requisiti

## Visione

wagliu-faticat aiuta gli sviluppatori che utilizzano agenti AI a ricostruire e rendicontare il lavoro, mantenendo il controllo dei dati in locale. Raccoglie evidenze sulle attività, ne ricava intervalli temporali, propone associazioni a progetti e issue e permette di verificare i risultati.

Il destinatario iniziale è lo sviluppatore individuale. Il modello supporta anche consulenti, più clienti e, in prospettiva, team aziendali. L'adozione deve richiedere poco tempo di configurazione e pochi interventi durante la giornata.

## Requisiti funzionali

| ID | Requisito | Priorità |
|---|---|---|
| RF-01 | Installare e configurare CLI e daemon, rilevando gli agenti disponibili e preservando gli hook esistenti. | MVP |
| RF-02 | Raccogliere eventi nativi di Claude Code e Codex, compresi turni, attività degli strumenti, richieste di intervento e subagenti quando osservabili. | MVP |
| RF-03 | Rilevare contesto Git, repository, branch, worktree e riferimenti alle issue da prompt e commit mediante estrazione locale. | MVP |
| RF-04 | Rilevare applicazione/finestra attiva e inattività del sistema, con collettori modulari, pausa ed esclusioni. | MVP |
| RF-05 | Supportare più sessioni, repository, organizzazioni, progetti e issue concorrenti. | MVP |
| RF-06 | Registrare separatamente attività umana, esecuzione AI e attesa, preservando inizio e fine di ogni intervallo. Supportare i subagenti e distinguerli dalle sessioni indipendenti. | MVP |
| RF-07 | Calcolare durate cumulative anche oltre il tempo trascorso. Evitare duplicazioni della stessa attività causate da eventi ripetuti o fonti multiple. | MVP |
| RF-08 | Proporre progetti e issue con evidenze e confidenza qualitativa. Conservare attività senza issue e segnalare conflitti. | MVP |
| RF-09 | Correggere, assegnare, suddividere e approvare consuntivi, anche in presenza di intervalli stimati. | MVP |
| RF-10 | Consultare riepiloghi giornalieri, settimanali e mensili, sessioni attive e attività da verificare. | MVP |
| RF-11 | Esportare i consuntivi in CSV e JSON per il trasferimento manuale, incluso Jira. | MVP |
| RF-12 | Suggerire regole persistenti da correzioni ricorrenti, attivandole dopo conferma dell'utente. | MVP |
| RF-13 | Conservare i dati senza scadenza per impostazione predefinita, con scadenze opzionali, cancellazione e possibilità di escludere repository o applicazioni. | MVP |
| RF-14 | Integrare ActivityWatch, quando disponibile, come fonte opzionale di attività locale. | Evoluzione o riuso mirato durante MVP |
| RF-15 | Classificare contesti ambigui mediante browser, calendari, API autorizzate, OCR locale o classificatori locali. | Evoluzione |
| RF-16 | Sincronizzare consuntivi approvati con i worklog Jira Cloud e Data Center, con gestione offline e prevenzione dei duplicati. | Evoluzione |
| RF-17 | Offrire ulteriori collettori, interfaccia grafica, dashboard locale e server MCP. | Evoluzione |

## Requisiti non funzionali

| ID | Requisito | Verifica prevista |
|---|---|---|
| RNF-01 | Local-first e funzionamento offline per raccolta, calcolo, consultazione ed esportazione. | Eseguire i flussi senza rete. |
| RNF-02 | Compatibilità Linux e macOS nella prima release, con adapter per le funzionalità specifiche del sistema operativo. | Matrice di prove sulle piattaforme target. |
| RNF-03 | Impatto trascurabile degli hook e consumo contenuto del daemon inattivo. | Misurare latenza degli hook, memoria, CPU e crescita del database. Soglie da fissare dopo il prototipo. |
| RNF-04 | Privacy, nessun invio esterno obbligatorio e minimizzazione dei dati. | Ispezionare eventi, database, log e traffico di rete con prompt e dati sintetici sensibili. |
| RNF-05 | Calcoli riproducibili, evidenze consultabili e correzioni tracciabili. | Ricostruire lo stesso consuntivo a parità di eventi e versione delle regole. |
| RNF-06 | Affidabilità in caso di concorrenza, retry, crash, sospensione e riavvio. | Simulare perdita di connessione locale, eventi mancanti, duplicati e arresto improvviso. |
| RNF-07 | Estensibilità e manutenzione attraverso adapter, contratti versionati e core indipendente dai fornitori. | Integrare una sorgente di test senza alterare la semantica del calcolo. |
| RNF-08 | Controllo dell'utente su monitoraggio, approvazione, conservazione e sincronizzazione. | Verificare pausa, esclusioni, cancellazione, approvazione ed esportazione. |
| RNF-09 | Progetto open source e utilizzo senza abbonamenti obbligatori. | Documentare installazione e licenza MIT. |

## Esperienza utente

### Configurazione iniziale

La CLI rileva Claude Code e Codex, propone l'installazione delle integrazioni mantenendo le configurazioni preesistenti e consente di abilitare i collettori. Il daemon viene avviato in background. I repository vengono individuati progressivamente e possono essere esclusi.

### Giornata lavorativa

La raccolta e il riconoscimento del contesto avvengono automaticamente. L'utente può consultare lo stato delle sessioni, assegnare un'issue, mettere in pausa i collettori e correggere un'associazione quando desidera.

### Revisione del consuntivo

Il riepilogo evidenzia durate umane e AI, tempi cumulativi, attività non assegnate, confidenza ed eventuali intervalli stimati. L'utente può approvare le voci attendibili in blocco e concentrarsi sui casi ambigui. Può riportare le durate su Jira manualmente.

Interfaccia CLI indicativa, da definire in dettaglio durante l'implementazione.

| Comando ipotizzato | Funzione |
|---|---|
| `wagliu-faticat today` | Riepilogo giornaliero |
| `wagliu-faticat week` / `month` | Riepiloghi periodici |
| `wagliu-faticat status` | Stato delle sessioni e dei collettori |
| `wagliu-faticat review` | Revisione, correzione e approvazione |
| `wagliu-faticat assign` | Assegnazione manuale |
| `wagliu-faticat projects` | Progetti e associazioni |
| `wagliu-faticat export` | Esportazione CSV o JSON |

## Soluzioni esistenti e differenziazione

| Soluzione | Capacità verificate e spunto |
|---|---|
| WakaTime | Usa heartbeat degli editor e timeout per ricostruire durate. Utile come riferimento per il disegno dei collettori. [FAQ ufficiali](https://wakatime.com/faq) |
| ActivityWatch | Sistema modulare di watcher per attività, finestra attiva e inattività con server locale. La copertura Wayland dipende dall'ambiente e dal watcher. [Watchers](https://docs.activitywatch.net/en/latest/watchers.html), [REST API](https://docs.activitywatch.net/en/latest/api/rest.html) |
| aw-watcher-agent | Componente community in fase alpha per gptme, Claude Code e Codex, da verificare in un prototipo prima di un eventuale riuso. [Repository upstream](https://github.com/gptme/gptme-contrib) |
| Super Productivity | Gestione local-first delle attività, integrazione Jira Cloud e Data Center, revisione e invio dei worklog. [Integrazione Jira](https://super-productivity.com/integrations/jira/) |
| Tempo Timesheets | Alimenta suggerimenti di worklog da strumenti di sviluppo, Jira e calendari. [Tempo Automation](https://help.tempo.io/timesheets/latest/what-is-tempo-automation) |

La differenziazione ipotizzata è il trattamento esplicito di sessioni AI, attività umane, attese e concorrenza, con consuntivazione per issue e tracciabilità delle inferenze. Il confronto non costituisce una verifica esaustiva delle funzionalità di tutti i prodotti.
