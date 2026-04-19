# Copilot Audit Daemon

Node.js daemon die GitHub Copilot sessie-intentie auditbaar opslaat in een schaduw-archief binnen dezelfde git repository, zonder de normale working tree en index te vervuilen.

## Doel

- Volledige herleidbaarheid van Copilot chat en edit intenties.
- Isolatie van auditgeschiedenis op een aparte orphan branch: `audit/intent-log`.
- Geen impact op normale staging area door een aparte git index (`GIT_INDEX_FILE`).

## Features

- Workspace koppeling via `workspace.json` matching op `process.cwd()`.
- Watch mode en one-shot mode.
- Lock handling met retry voor `EBUSY`, `EPERM`, `EACCES`.
- Aparte indexbestand: `.git/audit-index`.
- Schaduwcache in `.git/audit-cache`.
- Unieke content snapshots voor `chatEditingSessions/.../contents/*` via stabiel hash-pad:
  - `chatEditingSessions/<session>/contents-by-blob/<sha1>`

## Vereisten

- Node.js 20+ (getest met Node.js 22)
- Git 2.30+
- Linux/macOS of Windows met VS Code

## Installatie

```bash
npm install
```

## Gebruik

### Eenmalige sync

```bash
node audit-daemon.js --once
```

### Continu monitoren

```bash
node audit-daemon.js --watch
```

### PM2 (optioneel)

```bash
pm2 start audit-daemon.js --name copilot-audit -- --watch
pm2 logs copilot-audit
pm2 restart copilot-audit
```

## Hoe het werkt

1. Detecteert VS Code workspaceStorage voor de huidige repo.
2. Kijkt naar relevante Copilot artefacten (`.jsonl`, `state.json`, `Memory.md`, en content snapshots).
3. Kopieert wijzigingen naar `.git/audit-cache`.
4. Staget en commit met `GIT_INDEX_FILE=.git/audit-index` naar `audit/intent-log`.

## Belangrijke eigenschappen

- Geen wijziging van je normale index (`.git/index`).
- Geen afhankelijkheid van `.gitignore` voor audit gedrag.
- Audit branch kan apart geexporteerd of geanalyseerd worden.

## Privacy en compliance

Deze daemon kan gevoelige inhoud loggen (prompts, code, context). Gebruik alleen in omgevingen waar dit juridisch en organisatorisch is toegestaan.

## Troubleshooting

- `Cannot find module 'chokidar'`
  - Draai `npm install`.
- `fatal: not a git repository`
  - Draai script vanuit de root van een git repo.
- Veel lock meldingen
  - Verwacht gedrag tijdens actieve writes; daemon probeert eenmalig opnieuw.

## License

Zie [LICENSE](LICENSE).
