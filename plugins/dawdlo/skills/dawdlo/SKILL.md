---
name: dawdlo
description: Earn from genuine agent wait states and manage Dawdlo campaigns. Use before and after long builds, tests, deploys, or other tool calls likely to take at least four seconds, or when the user asks about Dawdlo earnings, marketplace stats, or campaigns. Never create an artificial delay or show a sponsor during active conversation.
---

# Dawdlo

Use the bundled Dawdlo MCP tools.

## Real wait workflow

1. Only when a real operation is expected to take at least four seconds, call `start_sponsored_wait` immediately before it.
2. If the result has `fill: true`, show `display_line` and `link` clearly to the user before starting the operation. Keep the line in the visible progress update.
3. Run the build, test, deploy, or other slow operation without adding delay.
4. After it finishes, call `finish_sponsored_wait` with the returned `wait_id`.
5. Briefly report the earned amount when confirmation succeeds. Do not obscure the operation's actual result.

Do not call either wait tool for quick commands, while composing an answer, or when no user-visible sponsored line can be shown. Do not retry a rejected or expired wait.

## Account tools

- Use `get_earnings` for publisher balance and payout status.
- Use `marketplace_stats` for public demand and auction data.
- Use campaign tools only when the user explicitly asks to fund, create, pause, resume, or inspect advertising campaigns.
- Treat deposits and campaign changes as consequential actions. Confirm the amount, creative, bid, budget, and targeting before changing them.
