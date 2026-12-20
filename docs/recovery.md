# Recupero automatico e consistenza degli intervalli

## Supervisione del daemon

Dalla versione 0.3.0 `wagliu-faticat daemon start` registra l'intenzione di mantenere attivo il monitoraggio e avvia un supervisore locale. Il processo worker raccoglie gli eventi, utilizza SQLite e serve la CLI/MCP. Il supervisore osserva il worker e lo riavvia in caso di uscita imprevista, con backoff esponenziale fino a 30 secondi.

```mermaid
flowchart TD
    A[Comando daemon start] --> C[(Intento e ownership SQLite)]
    C --> S[Supervisore]
    S --> W[Worker daemon]
    W --> D[(SQLite attività)]
    W --> Q[Replay della coda]
    W -. Worker termina .-> S
    S -->|Riavvio automatico| W
    H[Hook agente] -->|Scrittura durevole| Q
    H -. Supervisore assente e intento attivo .-> S
    B[Comando daemon stop] -->|Disabilita intento| C
```

Il supervisore e il worker hanno ruoli distinti con lock transazionali in `coordination.sqlite`, token di proprietà, PID e identità del processo quando disponibile. Le generazioni dell'intento impediscono a un precedente ciclo in uscita di arrestare un nuovo worker o riattivare un daemon esplicitamente fermato. Anche le operazioni CLI offline utilizzano il lock del writer. Se il supervisore viene terminato mentre il worker è attivo, quest'ultimo avvia un nuovo supervisore, che adotta il worker. Se entrambi vengono terminati, il successivo hook può riavviarli sulla base dell'intento persistito.

## Dopo un riavvio del computer

Per iniziare automaticamente al login va installata l'integrazione di avvio, tramite `wagliu-faticat startup install` oppure `wagliu-faticat setup --autostart`. Linux utilizza systemd utente con riavvio in caso di errore e macOS una LaunchAgent con KeepAlive sulle uscite non riuscite. Il servizio rispetta l'intento persistito. `wagliu-faticat daemon stop` disabilita il recupero anche in caso di successiva esecuzione dell'hook o del servizio di login. Se non è installato un gestore di avvio, il successivo hook può comunque riattivare il daemon quando l'intento è attivo.

Durante l'apertura del database, l'applicazione confronta l'identificativo del boot del sistema con quello memorizzato. Un boot successivo verificato produce un evento di separazione, con chiusura stimata delle attività precedenti all'ultima evidenza. Eventi tardivi precedenti al reboot possono migliorare queste stime. Il desktop collector chiude i periodi non osservati durante il proprio riavvio e non li aggiunge al tempo umano.

La prima esecuzione della 0.3.0 inizializza il riferimento al boot. Su installazioni aggiornate da versioni precedenti, lo storico preesistente viene conservato, ma non è possibile dedurre retroattivamente tutti i riavvii. Per attivare la nuova supervisione su un daemon 0.2.0 già in esecuzione, è necessario fermarlo e avviarlo con la nuova CLI. Un servizio di avvio di una versione precedente può essere aggiornato ripetendo `startup install`.

## Recupero degli eventi e conservazione

Ogni hook scrive prima l'evento normalizzato nella coda locale, con ID stabile per il replay, flush del file e rinomina atomica. Il daemon conferma gli eventi dopo il commit SQLite. In caso di timeout o crash, i retry riutilizzano gli ID e non generano nuove attività.

Al riavvio il worker rielabora l'intera coda in batch transazionali da 256 eventi. Le voci vengono rimosse dalla coda esclusivamente dopo il commit del batch. File temporanei completi lasciati da processi terminati prima della rinomina vengono recuperati. Input invalidi e collisioni di ID con contenuto differente vengono messi in quarantena senza impedire l'elaborazione dei successivi eventi. I file temporanei recenti di writer ancora attivi vengono lasciati al writer.

La rielaborazione utilizza l'orario osservato dell'evento, non il momento del recupero. Le durate indipendenti di più agenti rimangono additive e le duplicazioni di eventi vengono deduplicate. Le revisioni del timesheet già approvate sono immutabili.

Gli eventi precedenti a una cancellazione esplicita `purge --all` vengono scartati grazie a un watermark persistito nella stessa transazione della cancellazione, anche se il processo si arresta prima della pulizia della coda. La scadenza ordinaria resta illimitata per impostazione predefinita. Il backup SQLite delle attività e il coordinamento tecnico sono separati.

## Diagnostica e limiti

`wagliu-faticat status` e il tool MCP `get_status` mostrano l'intento, i PID dei processi supervisionati, il numero di riavvii, l'ultimo errore di uscita e lo stato della coda. `wagliu-faticat doctor` evidenzia un recupero in corso o eventi in attesa/quarantena.

L'assenza dell'evento finale di un agente può produrre una stima all'ultima evidenza. La morte del daemon non implica la morte degli agenti. Se un agente continua mentre il daemon è interrotto, gli eventi arrivati durante l'interruzione permettono di ricalcolare l'intervallo. Lo stato del singolo processo dell'agente non è ancora identificabile con certezza da tutti gli hook. I turni remoti richiedono evidenze dedicate e anomalie gravi dell'orologio possono richiedere revisione. Il recupero automatico si basa sull'archivio corrente e sulla coda persistente, senza sostituire automaticamente un database danneggiato con una copia meno recente.

## Test di concorrenza e crash recovery

Le cinque proprietà di `test/concurrency.test.ts` generano 500 scenari ciascuna con fast-check. Verificano somme cumulative, unione del tempo trascorso, clipping temporale, stessa issue concorrente, subagenti, attese, strumenti, replay, turni adiacenti e suddivisioni manuali. Gli oracoli per somme e unione usano occupazione discreta degli intervalli indipendente dal calcolo implementato. Un fallimento stampa seed e percorso di controesempio, riproducibili selezionando il relativo test con `--test-name-pattern` e impostando `WAGLIU_FC_SEED` e `WAGLIU_FC_PATH`.

I test di `test/recovery.test.ts` provocano realmente la terminazione forzata dei worker e dei supervisori, recuperano gli eventi accodati, effettuano cinque avvii concorrenti, controllano il blocco del riavvio dopo stop esplicito, rigiocano oltre mille eventi e simulano il reboot tramite identificativi del sistema. Gli archivi e i processi usati nei test sono temporanei e separati dall'installazione dell'utente.
