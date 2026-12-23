# Server MCP locale

Dalla versione 0.2.0 wagliu-faticat espone un server MCP tramite stdin/stdout, utilizzabile sia con il daemon in esecuzione sia con il database locale a daemon fermo. L'implementazione utilizza l'[SDK TypeScript ufficiale MCP v1](https://ts.sdk.modelcontextprotocol.io/server). Il server non apre una porta di rete e non avvia il monitoraggio quando viene interrogato.

## Registrazione negli agenti

Dopo l'installazione della CLI, aggiungere il server esplicitamente al client desiderato.

```bash
claude mcp add --scope user --transport stdio wagliu-faticat -- wagliu-faticat mcp
codex mcp add wagliu-faticat -- wagliu-faticat mcp
```

Il server è locale. Per un archivio personalizzato o un ambiente nel quale il comando globale non è nel PATH, `wagliu-faticat mcp config` restituisce una configurazione JSON contenente il percorso assoluto di esecuzione e `WAGLIU_HOME`. Per limitare l'accesso alla consultazione utilizzare `wagliu-faticat mcp --read-only` oppure generare la configurazione con `wagliu-faticat mcp config --read-only`.

La registrazione è separata dall'installazione degli hook e mantiene i normali controlli del client MCP. L'installazione del pacchetto da sola non modifica i file personali degli agenti.

## Strumenti disponibili

| Tool | Funzione |
|---|---|
| `get_timesheet` | Riepilogo giornaliero, settimanale o mensile, anche filtrato per issue e organizzazione. Con `groupBy: "project"` aggrega per repository/cartella. Può recuperare la revisione approvata. |
| `list_activities` | Elenco paginato degli intervalli, delle associazioni e delle evidenze. Restituisce gli ID utilizzabili per le correzioni. |
| `list_sessions` | Elenco paginato delle sessioni Claude Code e Codex, con identificativi e assegnazioni di sessione. |
| `get_status` | Stato del daemon, monitoraggio, pausa, attività correnti e retention. |
| `assign_activity` | Assegna un intervallo esistente a un progetto o issue. |
| `assign_session` | Imposta un'associazione esplicita per una sessione esistente e i turni futuri della medesima sessione. |
| `clear_session_assignment` | Elimina l'associazione di sessione, ripristinando l'inferenza automatica. |
| `approve_timesheet` | Registra una revisione immutabile del consuntivo del periodo su esplicita richiesta dell'utente. |

La modalità di sola lettura espone i primi quattro strumenti. Le assegnazioni manuali di singoli intervalli prevalgono su quelle di sessione, che a loro volta prevalgono sulle inferenze automatiche. Le revisioni approvate in precedenza restano disponibili con i valori originali. I tool di scrittura descrivono esplicitamente la necessità di una richiesta dell'utente. L'approvazione è locale, senza invio di worklog a Jira.

Le durate restituite utilizzano millisecondi, con intervalli indicati in timestamp ISO UTC. Le aggregazioni utilizzano la timezone locale del server. Il campo `projectName` identifica il progetto locale raggruppando le cartelle di lavoro correlate. `totalMs` è il tempo attribuito a issue, `unassignedMs` il tempo selezionato senza issue, `cumulativeMs` la loro somma. `selectedElapsedMs` rappresenta l’unione temporale degli intervalli selezionati; `elapsedMs` comprende anche le osservazioni escluse dalla policy. `relatedIssues` indica le task condivise lasciate da revisionare. I risultati contengono i metadati necessari e omettono percorsi di repository, titoli di finestre e testi integrali dei prompt.

## Esempi di richieste agli agenti

- «Quanto ho lavorato oggi su APP-123?»
- «Prepara un riepilogo della settimana e mostrami il tempo cumulativo degli agenti.»
- «Mostrami le attività ancora da classificare.»
- «Elenca le sessioni attive e assegna quella di Codex con questo identificativo a APP-456.»
- «Approva esplicitamente il consuntivo giornaliero dopo le correzioni che abbiamo fatto.»

Il server non presume l'identità della sessione chiamante. L'agente può usare `list_sessions` per individuare l'identificativo esatto prima di assegnarla.

## Verifica

`npm test` include test con un client MCP reale tramite stdio, in particolare la consultazione a daemon spento, la comunicazione con il daemon in esecuzione, le assegnazioni, le revisioni immutabili, la paginazione e l'assenza degli strumenti di scrittura in modalità read-only. I test del pacchetto npm e del binario standalone verificano a loro volta l'avvio del server MCP distribuito.
