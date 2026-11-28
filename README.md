# Lumnia for Claude

Run Lumnia legal requests from Claude. Describe the legal help you need and
Claude drafts the request in Lumnia, asks Lumnia's follow-up questions, and
shows the request on an inline card for you to review and approve. From there
you can see which law firms fit, shortlist and invite them, answer their
questions, compare proposals side by side and take a firm forward.

You choose the firms and approve the invitation before it goes out. Send it
through Lumnia, send it yourself, or ask Claude to use your connected mail
tool. You review and confirm the final engagement in Lumnia.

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

## Sign in

The first time Claude uses Lumnia, your browser opens Lumnia's sign-in page.

- **Have an account?** Sign in and allow Claude to use it.
- **New to Lumnia?** Create an account on the same page. Lumnia emails you a
  6-digit code to confirm your address, and you get your own private workspace.

There are no keys or passwords to configure. Claude receives a token that acts
as you, with your access, and you can sign in to the same account at
https://app.lumnia.com.

## What is in the box

- `lumnia/skills/lumnia-requests` – the skill that guides Claude through a request.
- `lumnia/.mcp.json` – connects Claude to Lumnia's MCP server at
  `https://mcp.lumnia.com/mcp`, which provides the tools and the inline card.

The bundled connector uses `mcp.lumnia.com` and `app.lumnia.com`. If you
choose a separately connected mail tool such as Outlook, Claude passes it
each approved recipient address, subject and message, including any Lumnia
request link in the invitation. Your mail provider delivers the message.
After delivery, Claude records which firms were invited in Lumnia.

## Usage

Ask Claude for outside legal help, for example "I need a law firm to review our
SaaS reseller agreement", or ask about existing work: "where do my Lumnia
requests stand?"

## Without the plugin

Any MCP host can connect to the same server:

```
claude mcp add --transport http lumnia https://mcp.lumnia.com/mcp
```

## Privacy, terms and support

Lumnia is a product of Lab 42 B.V., Amsterdam, the Netherlands (KvK 93066880).

- [Privacy policy](https://lumnia.com/privacy)
- [Terms of use](https://lumnia.com/terms)
- [Cookie policy](https://lumnia.com/cookies)
- [Support](https://lumnia.com/support) · info@lumnia.com
