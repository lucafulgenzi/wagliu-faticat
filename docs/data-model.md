# Eventi e modello dati

## Concetti fondamentali

| Concetto | Significato |
|---|---|
| Evento osservato | Segnale puntuale acquisito da una fonte locale. |
| Sessione | Contesto persistente di attività, per esempio una conversazione Claude Code o Codex. |
| Turno | Esecuzione delimitata all'interno di una sessione. |
| Intervallo | Periodo temporale ricostruito da uno o più segnali. |
| Associazione | Evidenza, proposta o scelta confermata di un progetto o issue. |
| Consuntivo | Voce calcolata applicando una politica di conteggio a intervalli attribuiti. |
| Approvazione | Revisione del consuntivo accettata esplicitamente dall'utente. |

## Contratto concettuale degli eventi

Il contratto è indipendente dai formati proprietari degli agenti. Si tratta di una proposta di schema, da validare con gli eventi reali prima di implementare la persistenza.

| Campo | Descrizione |
|---|---|
| `eventId` | ID stabile, generato una volta e riutilizzato nei retry. |
| `schemaVersion` | Versione del formato normalizzato. |
| `source` | Collettore o fornitore che ha emesso l'evento. |
| `eventType` | Tipo normalizzato. |
| `occurredAt` | Timestamp di osservazione in UTC, con precisione sufficiente. |
| `receivedAt` | Momento di ingestione nel daemon. |
| `deviceId` | Identificativo locale del dispositivo, utile per correlazione e future estensioni. |
| `sessionId` | Identificativo normalizzato della sessione quando disponibile. |
| `turnId` | Identificativo del turno, ricavato dal fornitore o dal collettore. |
| `agentId` | Attore AI, identificativo del subagente quando disponibile. |
| `repositoryId`, `worktreeId`, `branch` | Contesto Git opzionale. |
| `issueCandidates` | Riferimenti estratti, privi dei contenuti originari quando possibile. |
| `metadata` | Attributi ammessi dal tipo di evento, privi di payload integrali non necessari. |

Le famiglie previste comprendono `session.started`, `session.ended`, `turn.started`, `turn.completed`, `turn.interrupted`, `turn.failed`, `tool.started`, `tool.completed`, `permission.requested`, `activity.resumed`, `agent.started`, `agent.completed`, `context.changed`, `human.active`, `human.idle`, `system.suspended` e `system.resumed`. L'adapter emette soltanto gli eventi effettivamente supportati oppure un intervallo esplicitamente inferito.

## Ciclo di vita

```mermaid
stateDiagram-v2
    [*] --> Inattiva
    Inattiva --> Esecuzione: Avvio turno
    Esecuzione --> Attesa: Richiesta intervento
    Attesa --> Esecuzione: Evidenza di ripresa
    Esecuzione --> Inattiva: Turno completato
    Attesa --> Interrotta: Interruzione
    Esecuzione --> Interrotta: Interruzione o errore
    Interrotta --> Esecuzione: Nuovo turno
    Inattiva --> Terminata: Fine sessione
    Interrotta --> Terminata: Fine sessione
    Terminata --> [*]
```

Una sessione aperta per 60 minuti può contenere tre turni di 10, 15 e 10 minuti. La durata cumulativa dei turni è di 35 minuti e i restanti 25 minuti sono intervalli tra turni. Le attività indipendenti in background hanno un proprio intervallo se osservabili. La macchina a stati illustra il modello logico e non garantisce che ogni transizione sia disponibile come evento nativo.

## Modello relazionale concettuale

| Entità | Dati e relazioni principali |
|---|---|
| `events` | Contratto normalizzato, ID univoco, informazioni temporali, sorgente e correlazione. |
| `sessions` | Fonte, provider, identificativo nativo/localizzato, dispositivo, attore, relazione con eventuale sessione o agente padre. |
| `turns` | Sessione, identificativo, stato, inizio e fine proposti. |
| `activity_intervals` | Attore, sessione/turno opzionali, tipo, inizio, fine, qualità (osservato, stimato, manuale), versione delle regole. |
| `interval_evidence` | Relazione tra intervalli ed eventi che li giustificano. |
| `organizations` | Contesto locale per cliente/organizzazione, eventuale istanza Jira. |
| `projects` | Organizzazione, chiave e nome locale. |
| `repositories` | Identità locale del repository e riferimenti Git sanitizzati. |
| `worktrees` | Repository, contesto del checkout, branch quando noto. |
| `project_repository_links` | Relazioni molti-a-molti, anche con regole per sottodirectory di monorepo. |
| `issues` | Progetto, chiave rilevata, eventuale identità Jira stabile quando disponibile. |
| `issue_associations` | Intervallo o contesto, candidato progetto/issue, fonte, confidenza, stato di conferma. |
| `association_rules` | Regole confermate dall'utente e suggerimenti ricorrenti. |
| `session_assignments` (schema 4) | Associazione esplicita tra provider, sessione e progetto/issue, con storico delle modifiche. |
| `counting_policies` | Configurazione e versione delle regole applicate. |
| `timesheet_entries` | Periodo, issue o progetto, tipo di tempo, durata, stato e revisione. |
| `entry_intervals` | Collegamenti agli intervalli utilizzati, porzioni attribuite ed evidenze del calcolo. |
| `timesheet_revisions` | Snapshot/versione approvata, modifiche, motivazioni e data di approvazione. |
| `worklog_sync` (futuro) | Relazione tra revisione locale, istanza/issue Jira, ID remoto e stato del tentativo. |

La struttura supporta un progetto con più repository, un repository associato a più progetti e attività prive di issue. La chiave Jira è contestualizzata nell'istanza o nell'organizzazione per evitare collisioni tra clienti. Atlassian documenta la composizione della chiave a partire dal progetto e da un numero. [Documentazione Jira](https://support.atlassian.com/jira-service-management-cloud/docs/work-with-requests-and-issues-in-jira-cloud-products/)

Nella proiezione 0.4.0, l'identità di progetto locale usa il repository comune Git o la cartella di lavoro normalizzata per attività senza Git. I consuntivi possono essere aggregati per tale identità, anche in presenza di issue differenti. Il campo `projectName` contiene il nome locale per la visualizzazione. La chiave di progetto Jira resta facoltativa; gli snapshot approvati conservano i dati e i totali della revisione originale.

Il dettaglio di chiavi esterne, indici, migrazioni e serializzazione viene completato dopo lo spike tecnico. L'ID degli eventi è univoco. Le relazioni devono permettere di ricostruire l'origine delle durate e conservare una revisione approvata anche in seguito alla rielaborazione degli intervalli.

## Politica temporale

### Tipi di tempo

- Tempo umano osservato o inferito.
- Tempo di esecuzione AI per ogni agente e sessione.
- Tempo di attesa di intervento o autorizzazione, separato dall'esecuzione.
- Tempo dei subagenti, con relazione gerarchica e conteggio configurabile.
- Tempo manuale corretto o aggiunto dall'utente.

### Regole di contabilizzazione approvate

1. Due attività indipendenti possono sovrapporsi e produrre durate cumulative. Una giornata di otto ore può generare sedici ore di consuntivo.
2. Lo stesso vale per due agenti indipendenti sulla stessa issue. Se lavorano contemporaneamente per un'ora, il totale delle rispettive esecuzioni è due ore. Inizio e fine di entrambi gli intervalli restano disponibili.
3. I diversi segnali di una medesima attività vengono correlati, evitando di conteggiare due volte il lavoro di un singolo attore solo perché rilevato da più fonti.
4. Attesa, esecuzione principale e subagenti rimangono distinguibili. L'utente può configurare quali metriche partecipano al consuntivo.
5. Il tempo umano viene proposto automaticamente e il tempo AI autonomo è disponibile per l'approvazione. La composizione della voce e il trattamento dei subagenti annidati sono parametri della politica.
6. Le attività prive di una issue vengono mantenute a livello di progetto quando possibile, con suggerimenti correggibili.

### Esempi

| Intervallo | Attore | Issue | Durata |
|---|---|---|---:|
| 09:00–10:00 | Claude Code | APP-123 | 1h |
| 09:00–10:00 | Codex | APP-123 | 1h |
| 09:00–10:00 | Claude Code (sessione diversa) | APP-456 | 1h |

Il totale AI cumulativo è di 3 ore, di cui 2 su APP-123 e 1 su APP-456. Il tempo trascorso coperto dagli eventi è 1 ora. Se l'utente approva tutte e tre le attività come rendicontabili, il consuntivo è di 3 ore.

Un turno con 10 minuti di esecuzione, 20 di attesa e 10 di esecuzione produce 20 minuti di attività AI e 20 di attesa. Il consuntivo risultante dipende dalla politica selezionata.

### Dettagli operativi proposti

Gli intervalli utilizzano inizio incluso e fine esclusa, timestamp UTC e un riferimento alla timezone di rendicontazione. I riepiloghi periodici suddividono le durate ai confini dei giorni locali, compresi i cambi dell'ora legale. Dove disponibile, un riferimento temporale monotono e l'identità di avvio del sistema aiutano a riconoscere anomalie dell'orologio. Le durate negative o implausibili vengono evidenziate per la revisione.

La revisione approvata registra la politica applicata, i totali e il riferimento alla derivazione. Un successivo cambiamento delle regole può generare una nuova proposta, da approvare separatamente. La politica esatta di inclusione iniziale dell'attesa e dei subagenti è ancora da impostare. Anche la soglia d'inattività e il trattamento dei periodi umani senza segnali richiedono convalida attraverso l'uso reale.

## Riconoscimento di issue e progetto

Il motore deterministico produce candidati con evidenze esplicite e confidenza qualitativa. La scelta manuale prevale e può essere trasformata, dopo conferma, in una regola riutilizzabile.

| Evidenza | Indicazione iniziale |
|---|---|
| Selezione esplicita | Certa |
| URL Jira specifico | Alta |
| Riferimento nel prompt corrente | Alta, con precedenza su branch e commit se la chiave è unica |
| Riferimento ereditato dalla stessa chat | Media, se il contesto Git/cartella coincide |
| Branch Git | Alta, soggetta a conflitto con altre fonti |
| Commit | Medio-alta, da correlare nel tempo |
| Issue precedente della sessione | Media, con possibile cambio di contesto |
| Finestra attiva | Media, compatibile con sola consultazione |
| Mappatura repository | Progetto, eventuale suggerimento di issue |

Le chiavi univoche nel prompt prevalgono sul contesto Git. Più chiavi presenti nello stesso prompt richiedono revisione. Si cerca di distinguere gli intervalli tramite evidenze specifiche, altrimenti l'utente può suddividerli. Gli intervalli di sessioni indipendenti mantengono la loro sovrapposizione legittima.

## Conservazione e cancellazione

La conservazione iniziale di eventi normalizzati, intervalli, regole e consuntivi è **illimitata**. La configurazione prevede un valore esplicito senza scadenza, ripristinabile dall'utente dopo l'eventuale impostazione di un periodo finito. I contenuti transitori come prompt integrali e futuro OCR seguono la politica di minimizzazione e non entrano nell'archivio ordinario.

Se l'utente sceglie una scadenza finita, la cancellazione deve rispettare le relazioni e il significato dei dati. I consuntivi approvati possono conservare lo snapshot delle durate e della politica applicata anche dopo una rimozione volontaria degli eventi di origine. Un consuntivo senza eventi originari ha capacità di ricalcolo limitata. La cancellazione manuale di storico e consuntivi deve essere possibile e gestita in modo coerente.

Dalla versione 0.2.0 un’associazione esplicita di sessione si applica ai turni passati e futuri fino alla sua rimozione. Le correzioni esplicite del singolo intervallo mantengono priorità. Le revisioni già approvate sono snapshot immutabili. La migrazione dalla versione 3 alla versione 4 conserva lo storico.

Lo schema 5 registra `runtime_metadata`, che contiene l’identità dell’ultimo boot osservato e il watermark di una cancellazione esplicita, senza modificare le revisioni approvate. L’evento `system.rebooted` separa l’esecuzione locale precedente dal boot seguente e permette di mantenere le stime conservative anche dopo il replay di eventi tardivi.

Lo schema 6 registra il limite temporale dell'attribuzione precedente e gli identificativi degli intervalli rielaborati in `attribution_replay`. La migrazione conserva tutte le evidenze e le revisioni approvate. Il nuovo criterio viene usato sulle attività successive al limite e sugli intervalli storici rielaborati esplicitamente.

Lo schema 7 introduce `transcript_attribution` con identificativo dell’intervallo e dell’evento originario, associazione di progetto e issue, eventuali riferimenti a task congiunte, confidenza e timestamp del replay. La lettura dei transcript è esplicita, locale e limitata alle sessioni osservate. Nessun prompt, risposta, payload di tool o titolo di finestra viene archiviato. Gli intervalli e le revisioni approvate conservano inizio, fine e identità; le correzioni dell’utente prevalgono sulle nuove evidenze. `human.unavailable` distingue un’interruzione della raccolta dall’inattività osservata.
