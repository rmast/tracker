# Contributing

Bedankt voor je bijdrage.

## Development setup

1. Fork of clone de repository.
2. Installeer dependencies:

```bash
npm install
```

3. Test lokaal:

```bash
node --check audit-daemon.js
node audit-daemon.js --once
```

## Richtlijnen

- Houd wijzigingen klein en gericht.
- Voeg logging alleen toe als die operationele waarde heeft.
- Behoud isolatie van de audit index (`GIT_INDEX_FILE`).
- Vermijd wijzigingen die de normale git staging area raken.

## Pull requests

- Beschrijf probleem, oplossing en risico.
- Voeg teststappen toe.
- Vermeld impact op audit branch gedrag.
