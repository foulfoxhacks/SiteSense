# Current task

**Cycle 9: Key rotation command** (NEXT_ACTIONS item 1). Not started; selected as next.

Acceptance criteria:
- `sitesense secrets rotate` re-encrypts every stored credential from the old key to a new key in one transaction: webhook secrets (`webhooks.secret_envelope`) and integration credentials (`integrations.credential_envelope`, which now include SMTP passwords).
- The old key comes from `SITESENSE_SECRET_KEY`; the new key from a flag or environment variable, never echoed. A dry-run mode decrypts everything with the old key and reports counts without writing.
- If any credential cannot be decrypted with the old key, nothing is changed and the command says which records failed.
- A test rotates real records and proves they decrypt with the new key only; a test proves a bad old key changes nothing.
- docs/configuration.md documents the procedure (closes KNOWN_ISSUES 9).
