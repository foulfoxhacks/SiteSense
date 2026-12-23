/**
 * Runs the local GitHub, Discord and Telegram mocks for trying the Developer growth and chat pages
 * without real accounts. Prints the environment variables to start SiteSense with. Never contacts the real services.
 */
import { startGithubMock } from "../tests/fixtures/github-mock";
import { DISCORD_ID, DISCORD_TOKEN, startChatMock, TELEGRAM_CHAT, TELEGRAM_TOKEN } from "../tests/fixtures/chat-mock";

const gh = await startGithubMock();
gh.repos.set("acme/widgets", { full_name: "acme/widgets", stargazers_count: 120, forks_count: 9, subscribers_count: 7, open_issues_count: 5, opened: 4, closed: 3, releases: [{ tag_name: "v1.0.0", name: "First", published_at: "2026-12-01T00:00:00Z" }] });
const chat = await startChatMock();
setInterval(() => { for (const p of chat.posts.splice(0)) console.log(`POST ${p.service}: ${JSON.stringify(p.body)}`); }, 500);
console.log(`READY SITESENSE_GITHUB_API_BASE=${gh.origin} SITESENSE_DISCORD_API_BASE=${chat.origin}/discord SITESENSE_TELEGRAM_API_BASE=${chat.origin}/telegram`);
console.log(`GitHub token ${gh.token}; repository acme/widgets`);
console.log(`Discord webhook URL https://discord.com/api/webhooks/${DISCORD_ID}/${DISCORD_TOKEN}`);
console.log(`Telegram bot token ${TELEGRAM_TOKEN}; chat ${TELEGRAM_CHAT}`);
