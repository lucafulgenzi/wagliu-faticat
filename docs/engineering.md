# Qualità ingegneristica e distribuzione

## Controlli ripetibili

| Comando | Verifica |
|---|---|
| `npm run check` | TypeScript strict, controlli per simboli inutilizzati e return mancanti |
| `npm run lint` | ESLint con regole raccomandate TypeScript |
| `npm test` | Test unitari e integrazione CLI, daemon, MCP, diagnostica, crash recovery e proprietà degli intervalli concorrenti |
| `npm run coverage` | Coverage del JavaScript prodotto da TypeScript, report LCOV in `coverage/lcov.info` e soglie minime 80% linee, 65% diramazioni, 80% funzioni |
| `npm run test:agents` | Test nativi opzionali Claude Code e Codex contro provider simulati su loopback |
| `npm audit` | Controllo delle vulnerabilità note delle dipendenze runtime e sviluppo |
| `npm run benchmark` | Misura riproducibile di latenza degli hook, memoria del worker e del supervisore, CPU del worker inattivo, dimensione del database e WAL |
| `wagliu-faticat doctor --json` | Diagnosi locale di runtime, agenti, hook, database, daemon e candidati monitor desktop |

I test e il benchmark impiegano dati sintetici e directory temporanee. Il benchmark include il contesto Git e disattiva il monitoraggio desktop. `doctor` verifica i componenti disponibili e segnala le capacità osservate dal daemon, quando esso è in esecuzione. L'esistenza di un programma di rilevamento idle o finestra su Wayland o macOS è un'indicazione di disponibilità e richiede una verifica reale della sessione grafica. Il comando non avvia il daemon.

Le istruzioni in `AGENTS.md` impongono revisioni a ogni incremento significativo e controllo delle regressioni. Il report [Implementazione e review](implementation.md) conserva i risultati delle revisioni.

## CI multipiattaforma

La pipeline [GitHub Actions](../.github/workflows/ci.yml) verifica Linux e macOS sulle linee Node.js 24 e 26, esegue lint, compilazione, test, gate di coverage, audit, benchmark, verifica dei pacchetti ed eseguibili. Il controllo si esegue su push, pull request, avvio manuale e schedulazione settimanale.

Le azioni di CI sono vincolate a commit specifici e la pipeline non dispone di permessi di scrittura sul repository. I risultati vengono conservati come artifact di CI. La validazione sintattica locale è effettuata con actionlint. La pipeline è predisposta per una futura repository GitHub e la sua effettiva esecuzione sulle macchine hosted richiede l'attivazione su un remote GitHub.

## Pacchetto npm

```bash
npm ci
npm run build
mkdir -p artifacts
npm pack --pack-destination artifacts
npm run test:package
```

Il test installa il tarball in un prefisso temporaneo e verifica la CLI e il server MCP risultanti. La licenza è MIT. La pubblicazione sul registry non è eseguita dalla pipeline.

## Eseguibili standalone

L'applicazione npm usa Node.js 24 o superiore. Per generare il binario standalone viene utilizzata la funzionalità [Single Executable Applications di Node.js 26](https://nodejs.org/api/single-executable-applications.html), usando esbuild per raggruppare il codice e le dipendenze. È raccomandato un runtime ufficiale Node.js distribuito con il proprio file LICENSE, così da ottenere un eseguibile adatto alla piattaforma con i relativi avvisi di licenza.

```bash
npm run build:binary
npm run test:binary
```

Il builder genera in `artifacts` un eseguibile `wagliu-faticat-<versione>-<piattaforma>-<architettura>`, il suo checksum SHA-256 e il file `NOTICES.txt` con licenze di Node.js e dei pacchetti inclusi. Lo smoke test verifica CLI, avvio del processo daemon, installazione ed esecuzione di un hook, SQLite e avvio del server MCP. Il binario include il runtime Node.js e non richiede un'installazione Node separata. Gli strumenti di monitoraggio della piattaforma e le normali librerie di sistema restano dipendenze ambientali.

I build vengono eseguiti nativamente per architettura. Su macOS il builder produce una firma ad hoc, mentre eventuale firma di distribuzione/notarizzazione è un'attività futura. Gli artifact CI includono binario, checksum e avvisi di licenza in un archivio compresso.
