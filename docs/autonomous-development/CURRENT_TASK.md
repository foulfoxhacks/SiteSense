# Current task

**Cycle 10: Per-provider rate quotas on the Execution Fabric** (NEXT_ACTIONS item 1). Not started; selected as next.

Acceptance criteria:
- Jobs can carry a rate key with "at most N job starts per period" (for example 30 per minute), on top of the existing concurrency keys.
- `claimJob` respects the quota across all workers: a job whose key is out of quota is skipped (not failed) and becomes claimable when the window allows.
- Webhook and email deliveries use a quota per connection.
- Tests: quota respected by one worker; respected by several workers claiming at once (PostgreSQL: separate connections); window reset; jobs without a rate key unaffected; concurrency keys still work.
- Docs: architecture (Execution Fabric), capability matrix ("no per-provider rate quotas yet" removed only when verified).
