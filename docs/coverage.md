# Skill Coverage

Skill coverage maps assertions in your dyno files back to the exact line ranges
in `SKILL.md` (and any supporting reference docs) that require each behavior.
You can validate coverage manifests with `dynobox validate`, render a
self-contained interactive HTML explorer locally with `dynobox coverage render`,
and upload coverage alongside saved runs to view on the Dynobox dashboard.

## Manifest Format (`dyno.coverage.json`)

Place a `dyno.coverage.json` file in the same directory as the dyno files it
covers (for example `.agents/skills/my-skill/dyno/dyno.coverage.json`).

```json
{
  "version": 1,
  "title": "My Skill Coverage",
  "skillName": "my-skill",
  "docs": [
    {
      "id": "skill",
      "label": "SKILL.md",
      "subtitle": "skill instructions",
      "path": "../SKILL.md"
    }
  ],
  "mappings": [
    {
      "file": "my-skill.dyno.mjs",
      "scenarioId": "happy-path",
      "assertionIndex": 0,
      "note": "consults the skill file before acting",
      "refs": [{ "doc": "skill", "start": 1, "end": 4 }]
    }
  ]
}
```

### Fields

- `version`: must be `1`.
- `title` (optional): display title for the coverage explorer (up to 256
  characters).
- `skillName` (optional): skill identifier (up to 128 characters).
- `docs`: non-empty list of skill documents (up to 32 docs).
  - `id`: unique document slug (`[A-Za-z0-9._-]+`, up to 128 characters).
  - `path`: path to the document, resolved relative to `dyno.coverage.json`.
    Absolute paths and paths that escape the workspace root are rejected.
  - `label` and `subtitle` (optional): display metadata for the document picker.
- `mappings`: list of assertion-to-line mappings (up to 1,000 mappings).
  - `file`: dyno file path relative to the `dyno.coverage.json` directory.
  - `scenarioId`: authored scenario ID (with or without the `scenario.` prefix).
  - `assertionId` or `assertionIndex`: identifies the assertion within the
    scenario. `assertionIndex` is 0-based; at least one must be set.
  - `note` (optional): short description of what the assertion checks.
  - `refs`: non-empty list of 1-based inclusive line ranges (`{ doc, start, end }`
    with optional `quote`, up to 32 refs per mapping).

### Size Limits

- Single document snapshot: 256 KiB UTF-8 max.
- Total across all document snapshots in a manifest: 1 MiB UTF-8 max.
- Documents must be valid UTF-8 text files.

## Validating Coverage

`dynobox validate` automatically checks any `dyno.coverage.json` located next to
discovered or explicitly passed dyno files:

```bash
dynobox validate .agents/skills/my-skill/dyno
```

Validation checks the manifest schema, verifies that every referenced document
exists and is valid UTF-8 within the size limits, checks that every `file`,
`scenarioId`, and assertion reference resolves to a compiled dyno, and ensures
all line ranges stay within each document's line count.

## Rendering Locally

Generate a single self-contained HTML coverage explorer from
`dyno.coverage.json`:

```bash
dynobox coverage render .agents/skills/my-skill/dyno --open
```

Options:

- `--coverage <file>`: explicit path to `dyno.coverage.json`.
- `--out <file>`: write HTML to a specific path (defaults to `coverage.html` in
  the current working directory, or in a temporary directory when `--open` is
  set).
- `--open`: open the generated HTML file in your default browser.
- `--config <path>`: use a specific `dyno.config.json` file.

## Uploading Coverage with Runs

Pass `--upload-coverage` alongside `--save-run` to attach the `dyno.coverage.json`
mappings and UTF-8 snapshots of the declared skill documents to the saved run:

```bash
dynobox run .agents/skills/my-skill/dyno --save-run --upload-coverage
```

Or use `--save-all` as shorthand for
`--save-run --upload-transcripts --upload-coverage`:

```bash
dynobox run .agents/skills/my-skill/dyno --save-all
```

Upload behavior:

- Requires `--save-run` and Dynobox authentication (`dynobox login` or
  `DYNOBOX_TOKEN`). Cannot be used with `DYNOBOX_UPLOAD_URL`.
- With explicit `--upload-coverage`, a missing manifest or multiple manifests
  across directories fail preflight before running harnesses (exit code `1`).
- With `--save-all`, a missing manifest or multiple manifests print a warning
  and skip coverage upload, while still running and uploading the run summary
  and transcripts.
- Whenever a single `dyno.coverage.json` manifest is found, the CLI validates
  it before running harnesses so broken manifests fail fast.
- Uploaded coverage follows the run's visibility on
  [dash.dynobox.xyz](https://dash.dynobox.xyz) and is **not redacted**. Only
  upload coverage for skill documents that do not contain secrets.
- Uploads are best-effort after the run finishes: a network or server upload
  error prints a warning without changing job status or the exit code.

## Generating Manifests with Agent Skills

Install the `dyno-coverage` skill from [`dynobox/skills`](https://github.com/dynobox/skills)
to have an agent inspect your skill docs and dyno suite and produce coverage
mappings automatically. See [Agent Skills](./agent-skills.md).
