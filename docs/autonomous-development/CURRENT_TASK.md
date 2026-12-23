# Current task

Phase C, cycle 22: **PublishPilot approval workflow** (roadmap item 16).

Acceptance criteria:
- Drafts for social posts go to a review queue.
- Explicit human approval by a role that may publish. Nothing is published without an approval record, and this is checked again when the job runs.
- An approved post is a scheduled publish job on the Execution Fabric, with an audit log, cancel, and per-provider quotas.
- Then one social provider (Mastodon or Bluesky AT Protocol), tested against a local mock of its documented API, marked "blocked on official API access / credentials". Never post to real accounts.
- Docs, capability matrix and INTEGRATION_STATUS updated.
