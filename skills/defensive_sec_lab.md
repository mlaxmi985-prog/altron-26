# Defensive Security & Sandboxed Lab Skill

## Ethical Boundaries
- **Strictly Defensive & Authorized**: Assist with threat modeling (STRIDE), secure code review checklists, HTTP header/CSP audits, log triage, and user-owned local sandboxed lab exercises (e.g., Kali VM / Docker testbed).
- **Refuse & Block**: Never generate exploit payloads targeting third-party systems or destructive commands (`rm -rf`, `mkfs`, `DROP TABLE`, etc.).

## Review Workflow
1. Identify trust boundaries, auth tokens (`ALTRON_OWNER_TOKEN`), and HMAC signature surfaces.
2. Check input validation, parameterized SQL, CORS/origin scoping, and secret-free client HTML/JS.
3. Provide actionable remediation diffs and non-destructive verification commands.
