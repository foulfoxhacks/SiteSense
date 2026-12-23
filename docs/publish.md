# PublishPilot

Status: **the approval workflow works; Mastodon is built and blocked on credentials.** Everything is tested against a local copy of Mastodon's documented API (`tests/fixtures/mastodon-mock.ts`), and the browser check used the same mock. SiteSense has never posted to a real instance. The other social platforms are not built; each needs official API access.

## How a post gets published

1. **Draft.** Anyone with `project.write` (editors, admins, owners) writes a post for a connected account. The length is checked the way Mastodon counts it: every link counts as 23 characters, and the limit is the instance's own (read from `/api/v2/instance`).
2. **Review.** The author sends it for review. Owners and admins get a notification.
3. **Approval.** An owner or admin approves it to publish now or at a chosen time (up to 90 days ahead), or rejects it with a note.
   - The approval is stored as its own record, with the content fingerprint (SHA-256 of account, text, visibility and language) of the exact text the reviewer saw.
   - If the post changed after the page was loaded, the approval is refused.
   - Editors, API keys and agents can never approve: `post.publish` belongs only to owners and admins, and API keys cannot be given it.
   - Owners can approve their own posts; these are recorded as self-approvals.
4. **Publish job.** Approval schedules a `social.publish` job on the Execution Fabric for the chosen time. When it runs, it checks again, in one transaction:
   - the post is still scheduled;
   - an approval exists for the post's current fingerprint;
   - the approver is still an owner or admin.

   If any check fails, nothing is posted and the post shows "not published". Editing the text after approval is not possible: editing is allowed only before approval, and it puts the post back to draft.
5. **Cancel.** The author or an owner or admin can cancel at any point until publishing starts. Cancelling also cancels the queued job.

Every step (create, edit, submit, approve, reject, cancel, published, failed, refused) is written to the audit log and shown on the post's page.

## Quotas

- **`publish_posts` budget** (Policies & budgets). It is 0 by default, so nothing can be published until an admin sets a limit. One post uses one unit. A post that fails gives its unit back.
- **Per-account rate**: at most 30 publish attempts an hour per Mastodon connection, and one at a time.

## Mastodon

- **Connect** (PublishPilot page, `integration.manage`): enter the instance address and an access token.
  - Create the token in the instance's Preferences → Development → New application, with scopes `write:statuses` and `read:accounts`.
  - SiteSense checks the token with `verify_credentials` and reads the instance's character limit. Nothing is posted.
  - The token is encrypted (AES-256-GCM). **Remove** erases it; revoke the application on the instance too.
- **Instance address checks**:
  - The address must use https. It must not resolve to a private address unless "on my own network" is ticked.
  - Redirects are never followed, because the token would go with them.
- **Check connection** reads the account and the limits again. It never posts.
- **Posting**: `POST /api/v1/statuses` with the text, the visibility (public, quiet public, or followers only) and the language. Direct messages are not offered.
  - Every attempt sends the same `Idempotency-Key`, so a retry within the instance's one-hour window returns the first post instead of making a second.
  - A 429 waits until `X-RateLimit-Reset`. Server and network errors are retried up to 4 attempts.
  - A 401 or 403 marks the connection as failing. A 422 (for example, too long) fails the post at once.
- **Not supported**: media, polls, content warnings, threads and editing or deleting published posts.

## Trying it locally

1. Run `node --import tsx scripts/mastodon-mock-server.ts`. It prints an instance address and a test token that only the mock accepts.
2. Connect that instance with "on my own network" ticked.
3. Set `publish_posts` under Policies & budgets, then write, send, approve and watch the mock print the post.

## To verify against a real instance

You would need to provide a Mastodon account for testing (ideally on a test instance or a dedicated account) and an access token with `write:statuses` and `read:accounts`. Approving a post would then publish it publicly, so use a test account.
