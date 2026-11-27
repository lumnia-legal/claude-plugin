# Lumnia for Claude

Run Lumnia legal requests from Claude. Describe the legal help you need and
Claude drafts the request in Lumnia, asks Lumnia's follow-up questions, and
shows the request on an inline card for you to review and approve. From there
you can see which law firms fit, shortlist and invite them, answer their
questions, compare proposals side by side and take a firm forward.

Nothing is sent or approved without your say-so in chat. Emailing firms and
confirming the engagement stay in Lumnia.

## Install

In Claude Code:

```
/plugin marketplace add lumnia-legal/claude-plugin
/plugin install lumnia@lumnia
```

Or from a terminal:

```
claude plugin marketplace add lumnia-legal/claude-plugin
claude plugin install lumnia@lumnia
```

Start a new session afterwards so the plugin loads.

## Requirements

- Node.js 18 or later. The MCP server is a single dependency-free script.
- A Lumnia workspace the plugin can reach.

## Configuration

The server reads these environment variables:

| Variable | Purpose |
|---|---|
| `LUMNIA_URL` | Base URL of your Lumnia workspace. Defaults to `http://127.0.0.1:3090`, a local demo. |
| `LUMNIA_EMAIL` | Email of your Lumnia account. Not needed for a local demo. |
| `LUMNIA_PASSWORD` | Password of your Lumnia account. Not needed for a local demo. |
| `LUMNIA_CARD` | `on` or `off` to force the inline card, overriding what the host advertises. |

The plugin talks only to the Lumnia workspace at `LUMNIA_URL`.

## What is in the box

- `lumnia/skills/lumnia-requests` – the skill that guides Claude through a request.
- `lumnia/server/lumnia-mcp.mjs` – the MCP server with the Lumnia tools.
- `lumnia/server/request-card.html` – the inline request card.

## Usage

Ask Claude for outside legal help, for example "I need a law firm to review our
SaaS reseller agreement", or ask about existing work: "where do my Lumnia
requests stand?"
