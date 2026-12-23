# Current task

**Cycle 11: Nonce-based CSP** (NEXT_ACTIONS item 1). Not started; selected as next. Last cycle of Phase A.

Acceptance criteria:
- `script-src` no longer contains `'unsafe-inline'`: each request gets a fresh nonce (Next.js `proxy.ts`), and Next.js applies it to its own scripts.
- Every page still renders and hydrates with no CSP violations, checked in the built app (headers and a browser).
- If `style-src` cannot drop `'unsafe-inline'`, the reason is documented.
- Closes SECURITY_REVIEW S-2 and KNOWN_ISSUES 4.
