# wagliu-faticat

Time tracking open source, local-first e pensato per lo sviluppo software con agenti AI.

## Obiettivo

Ricostruire le attività umane e degli agenti, associarle a progetti e issue e produrre consuntivi giornalieri, settimanali e mensili verificabili. L'utente può correggere e approvare i risultati prima di riportarli su Jira.

Il modello ammette sessioni concorrenti. Una giornata di otto ore può produrre sedici ore cumulative consuntivabili, anche sulla stessa issue se più agenti lavorano indipendentemente. Gli orari di inizio e fine sono conservati.

## Stato del progetto

Versione di sviluppo 0.5.0 con core MVP, server MCP locale, supervisione automatica, recupero durevole degli eventi, test property-based per la concorrenza, monitoraggio live e consuntivi raggruppati per repository o cartella. CLI e core sono verificati su Linux, con copertura automatizzata degli adapter, della persistenza e dei consuntivi. Il ciclo base dei due agenti è verificato tramite i client reali con provider simulati in locale. La rielaborazione locale dei transcript è disponibile con `replay --transcripts`; le prove dei collettori grafici su tutte le piattaforme target restano da completare.

- MVP con CLI, daemon locale, TypeScript, SQLite, Claude Code, Codex, Git, finestra attiva e rilevamento inattività.
- Raccolta locale dei soli metadati necessari e conservazione illimitata per impostazione predefinita, con scadenza opzionale configurabile.
- Piattaforme target Linux e macOS, con disponibilità del monitoraggio desktop dipendente dagli adapter di sistema.
- Jira utilizzabile sin dall'MVP come sistema di rendicontazione manuale. La sincronizzazione automatica è prevista in una fase successiva.

## Documentazione

| Documento | Contenuto |
|---|---|
| [Visione e requisiti](docs/product.md) | Visione, requisiti funzionali e non funzionali, UX, soluzioni esistenti |
| [Architettura](docs/architecture.md) | Componenti, integrazioni, stack e affidabilità |
| [Eventi e modello dati](docs/data-model.md) | Eventi, entità, intervalli, consuntivi e attribuzione |
| [Decisioni architetturali](docs/adr.md) | ADR e registro delle decisioni approvate |
| [MVP e roadmap](docs/roadmap.md) | Perimetro, fasi, criteri di verifica, rischi e questioni aperte |
| [Guida operativa](docs/usage.md) | Installazione, comandi, configurazione e backup |
| [Implementazione e review](docs/implementation.md) | Stato, verifiche, risultati delle revisioni e limitazioni |
| [Server MCP](docs/mcp.md) | Strumenti, registrazione negli agenti e accesso in sola lettura |
| [Qualità e distribuzione](docs/engineering.md) | CI, coverage, benchmark e build degli eseguibili |
| [Recupero e concorrenza](docs/recovery.md) | Supervisione, replay, reboot e verifica degli intervalli |

## Convenzioni di sviluppo

TypeScript per il nuovo codice, rientro di due spazi, stringhe tra doppi apici, punto e virgola, trailing comma nelle strutture multilinea. Organizzazione per funzionalità, composizione, dependency injection dove utile alla testabilità e responsabilità ben definite. Eventuali componenti nativi richiederanno una decisione mirata.

## Avvio rapido

Richiede Node.js 24 o superiore e Git.

```bash
npm ci
npm run build
node dist/src/cli/main.js --help
```

Le versioni pubblicate su npm sono installabili con `npm install -g wagliu-faticat`. Dal repository si può generare il pacchetto con `npm pack` e installare il tarball tramite `npm install -g ./wagliu-faticat-0.5.0.tgz`. La configurazione degli agenti e l'avvio del monitoraggio sono operazioni esplicite tramite `wagliu-faticat setup`. Vedere la [guida operativa](docs/usage.md).

Verifica dello sviluppo con `npm run check`, `npm run lint`, `npm test` e `npm run coverage`. I test dei client nativi installati si eseguono esplicitamente con `npm run test:agents` e impiegano provider simulati su loopback.

## MCP e diagnostica

`wagliu-faticat mcp` avvia il server locale stdio. Consultare [Server MCP](docs/mcp.md) per la registrazione in Claude Code e Codex. `wagliu-faticat doctor` verifica disponibilità e configurazione dei componenti senza avviare il monitoraggio.

## Licenza

[MIT](LICENSE).
