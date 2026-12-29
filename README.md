# kvitteringsarkivet-models

Offentlig modell- og priskatalog (`models.json`) for Android-appen **Kvitteringsarkivet**.
Appen leser denne filen direkte fra `main` (maks én gang per 24 timer i bakgrunnen, samt umiddelbart når du trykker **«Oppdater modelliste»**), mens selve kildekoden til appen ligger i det private hovedrepoet.

## Oppsett første gang

1. **Kopier filene til dette repoet:**
   Kopier hele innholdet i `models-repo-export/` til roten av `rtwice001-netizen/kvitteringsarkivet-models` slik at strukturen blir:
   - `models.json`
   - `scripts/update-models.mjs`
   - `.github/workflows/update-models.yml`
   - `README.md`
   Push deretter filene til `main`.

2. **Legg inn API-nøkkel i GitHub Secrets:**
   - Gå til **Settings → Secrets and variables → Actions → New repository secret**.
   - Opprett **`GEMINI_API_KEY`** med nøkkelen fra Google AI Studio (brukes kun i GitHub Actions, og skrives aldri til filer eller logger).
   - *(Valgfritt alternativ/fallback)*: Du kan også legge inn **`OPENROUTER_API_KEY`** hvis du vil at agenten skal bruke OpenRouter dersom Gemini-nøkkel ikke er satt.

3. **Gi GitHub Actions lov til å opprette Pull Requests:**
   - Gå til **Settings → Actions → General**.
   - Under **Workflow permissions**, velg **Read and write permissions**.
   - Kryss av for **«Allow GitHub Actions to create and approve pull requests»** og trykk **Save**.

4. **Kjør første manuelle test:**
   - Gå til **Actions → Oppdater AI-modellkatalog → Run workflow → Run workflow**.
   - Workflow-en kjører `scripts/update-models.mjs` og validerer resultatet med `--validate-only`.
   - Hvis det finnes reelle endringer, opprettes en Pull Request mot `main` på grenen `chore/weekly-models-update` – det pushes **aldri** direkte til `main`.
   - Etter at du har kontrollert og merget PR-en, henter appen automatisk ny katalog innen 24 timer (eller med én gang du trykker **«Oppdater modelliste»**).

## Lokal validering

```bash
node scripts/update-models.mjs --validate-only
```

For tørrkjøring uten å skrive til `models.json`:

```bash
GEMINI_API_KEY=... node scripts/update-models.mjs --dry-run
```

## Sikkerhetsprinsipper

- `models.json` inneholder aldri API-nøkler, URL-overstyringer eller kjørbar kode.
- `scripts/update-models.mjs` har en hard **verifikasjonslås** i kode: AI-agenten kan aldri oppgradere nye modeller til `functionalityStatus: "verified"`. Kun menneskelig testing i appen etterfulgt av manuell redigering gir `verified`.
- OpenRouter-priser kryssjekkes direkte mot numeriske verdier fra `https://openrouter.ai/api/v1/models`.
- Hvis filen skulle være utilgjengelig eller feile skjemavalidering i appen, faller Kvitteringsarkivet stille tilbake på forrige gyldige cache eller den innebygde listen.
