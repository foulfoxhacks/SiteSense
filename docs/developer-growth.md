# Developer growth and chat notifications

Status: **built, needs a token to connect.** Everything below is tested against local copies of the documented GitHub, Discord and Telegram APIs (`tests/fixtures/github-mock.ts`, `tests/fixtures/chat-mock.ts`). None of it has talked to the real services.

## GitHub (Developer growth page)

SiteSense reads, and never writes, up to 10 repositories per connection. Each reading is stored as a dated row (`github_repo_snapshots`), so "stars over time" is a series of real observations. Nothing is interpolated.

Each reading records:
- stars, forks, watchers (`subscribers_count`) and `open_issues_count`. GitHub counts open pull requests in that last number, and the page says so.
- the number of published releases, not counting drafts. Up to 100 are counted; above that the count is shown as "100+". The latest stable release is shown, or the latest pre-release when there is no stable one.
- issues opened and issues closed in the 7 days before the reading. These come from the search API (`is:issue created:>=` and `closed:>=`), so pull requests are excluded.

Each repository costs 4 requests. Readings run as the `github.collect` operation on the Execution Fabric:
- once a day per connection (at most every 20 hours, and 6 a day in total);
- or when you choose **Read now**.

Each run is charged to the `api_calls` budget. New workspaces get a policy rule that lets this read-only operation run without approval, and migration 0014 adds the same rule to existing workspaces. An interrupted run picks up where it stopped.

**Token.** Use a fine-grained personal access token for the chosen repositories, with read-only **Metadata** and **Issues** permissions. Classic and OAuth tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`) are accepted too. The token is encrypted (AES-256-GCM) and never shown again. **Remove** erases it from SiteSense; revoke it on GitHub as well.

**Check connection** calls `GET /rate_limit`, which GitHub does not count against the limit, plus one `GET /repos/{owner}/{repo}` for each repository. It reports the requests left this hour.

**Rate limits.** Requests send `X-GitHub-Api-Version: 2026-03-10`.
- A 429, or a 403 with `x-ratelimit-remaining: 0`, a `retry-after` header or a rate-limit message, counts as rate-limited.
- The job is then retried no earlier than `retry-after`, or `x-ratelimit-reset`, or one minute when neither is sent.
- A 401 marks the connection as failing until a check passes.
- A 403 or 404 for a single repository is reported as "cannot read".

## Discord and Telegram (Settings → Discord and Telegram)

These post SiteSense notifications to a channel you choose. Each connection subscribes to events in the same way as webhooks: all notifications, AutoPilot results, approvals, or Search Console drops.
- **Discord**: paste a channel's webhook URL. It must be `https://discord.com/api/webhooks/{id}/{token}`; `ptb.`, `canary.` and `discordapp.com` are also accepted. The URL holds the secret and is stored encrypted.
- **Telegram**: enter a bot token from @BotFather and a chat ID (for example `-100…`) or an `@channel` name. Add the bot to that chat first; for channels it must be an admin. The token is stored encrypted.

**Posts.**
- Posts are plain text: `SiteSense: <title>`, then the body, the severity and a link.
- Discord posts are sent with `allowed_mentions: {parse: []}`, so text such as `@everyone` in a notification pings nobody.
- Telegram posts are sent without a `parse_mode` and with link previews turned off.
- Messages are cut to 2,000 characters for Discord and 4,096 for Telegram.

**Check connection** never posts:
- Discord: `GET` on the webhook, which reports its name and channel.
- Telegram: `getMe`, then `getChat`, to confirm the bot can see the chat.

**Send test message** queues one post to that connection only.

**Delivery** runs as `chat.deliver` jobs, at most 20 a minute per connection.
- Rate limits: a 429 is retried no earlier than the service's `retry_after` (Discord's body or `Retry-After` header; Telegram's `parameters.retry_after`).
- Other failures back off exponentially, up to 6 attempts.
- If the service rejects the request (a 4xx other than 408 or 429, such as a deleted webhook, a revoked token or a bot removed from the chat), the post is not retried and the connection is marked failing. This avoids Discord's ban on repeated invalid requests. A passing **Check connection** turns the connection back on.
- After 20 consecutive final failures of any kind, the connection is switched off.

**Digests are not built.** Each notification is posted on its own.

## Trying it locally

`node --import tsx scripts/growth-mocks-server.ts` starts the local mocks and prints the settings to start SiteSense with, along with test credentials that only the mocks accept:
- `SITESENSE_GITHUB_API_BASE`
- `SITESENSE_DISCORD_API_BASE`
- `SITESENSE_TELEGRAM_API_BASE`

When any of these is set, the pages show where calls are going. Credentials are sent to these addresses, so only the server operator can set them; a workspace cannot.

## To verify against the real services

You would need to provide:
1. **GitHub:** a fine-grained token with read-only Metadata and Issues access to a test repository. Connect it on Developer growth, then choose Check connection and Read now.
2. **Discord:** a webhook on a test channel. Connect it, then choose Check connection and Send test message.
3. **Telegram:** a test bot added to a test chat. Connect it, then choose Check connection and Send test message.
