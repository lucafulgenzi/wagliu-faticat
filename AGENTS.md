# wagliu-faticat

## General guidelines

- Use TypeScript for all new code.
- Follow consistent naming conventions and use clear, self-documenting names.
- Prefer composition over inheritance and meaningful comments for complex business logic.
- Organize files by feature, keep related code close together and follow single responsibility.
- Use dependency injection where useful for testability and implement proper error handling.

## Code style

- Two spaces for indentation.
- Semicolons, double quotes for strings, trailing commas in multiline objects and arrays.

## Project decisions

- See `docs/adr.md`, `docs/architecture.md`, `docs/data-model.md`, and `docs/roadmap.md`.
- Preserve independent human and AI intervals, including concurrent sessions on the same issue. Deduplicate observations of the same activity, not legitimate concurrent work.
- Local-first, no mandatory external services, unlimited retention by default. Persist only the necessary metadata. Never store full prompts, source code, or window titles by default.
- The user has authorized autonomous implementation and routine technical decisions. Ask only for significant changes of architecture, scope, product semantics, or public release decisions.

## Engineering workflow

At each meaningful implementation increment:

1. Review the changed code for correctness, data integrity, privacy, security, and maintainability.
2. Address actionable findings, add focused regression tests and rerun `npm run check`, `npm run lint`, `npm test` and the `npm run coverage` quality gate.
3. Record meaningful review findings and remaining validation limits in `docs/implementation.md`.
4. Check the normal CLI and MCP paths, dependency audit, native integration tests where available, packaging and binary smoke tests before declaring a release ready. The CI workflow runs cross-platform verification and a weekly dependency audit.

Do not change the user's personal agent configuration or activate monitoring implicitly during development tests. Test against an isolated `WAGLIU_HOME` and fixture settings. The CLI provides explicit setup and startup commands.
