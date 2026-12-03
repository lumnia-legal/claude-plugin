---
name: lumnia-requests
description: Use when the user wants outside legal help or asks about their Lumnia requests (RFPs) - drafting a request for law firms, answering Lumnia's questions, reviewing and editing the request, approving it, seeing and shortlisting firms that fit, checking where requests stand, or summarising proposals.
---

# Working with Lumnia

Lumnia is where a company describes legal work, invites law firms and compares proposals. With the `lumnia` tools you can run a request (RFP) in chat, from first description through review and approval to a firm shortlist, inviting those firms, answering their questions, comparing proposals and taking one firm forward. Every step that changes the request needs the user's clear say-so in chat first.

## The flow: Request, Match, Connect, Engage

1. **Request**: `create_draft_request` with the user's own description of the work.
2. **One round of questions**: the result carries `openQuestions` (Lumnia's own, about the work) and `detailQuestions` (what firms need to price it: budget, delivery, proposals due). Ask them all together, once, in question boxes (see below). Then send everything in a single `reply_to_draft`: `answers: [{question: <number>, answer: "..."}]` for the open questions and `details` for the detail questions, merging each chosen option's `save` object into `details` (an "Other" answer goes in the same field in the user's words). An option with `save: null` (leave it open) adds nothing and is not asked again in this conversation. With only `detailQuestions` and no `openQuestions`, save them with `edit_request` instead.
3. **No second round**: Lumnia drafts from that one round and states what it still assumes. Do not ask follow-up questions of your own, and ask again only if the new result has `openQuestions` that were not there before.
4. **Review**: call `get_request` to show the request card (unless `edit_request` just showed it), then review it (see below) and let the user edit it until they are happy.
5. **Approve**: `approve_request`, only after the user approves with the card's button or clearly says yes in chat. When their message names a version, pass it as `version`. If questions are still open and the user wants to approve anyway, pass `setAsideOpenQuestions: true`. A request without a proposals-due date cannot be approved: ask for it and save it with `edit_request` first.
6. **Match**: call `match_firms` straight after the approval succeeds, without asking again. It ranks firms against the approved version and shows them to the user (see "Showing the matches").
7. **Shortlist**: once the user has the matches in front of them, ask which firms to keep (see below), then call `shortlist_firms` with their `firmId`s.
8. **Connect**: the shortlist result shows the invitation the firms will receive. Let the user change it (`edit_invitation`), then invite with `invite_firms` once they say yes to those firms by name (see "Connect").
9. **Engage**: `summarise_proposals` compares what came in. When the user picks a firm and accepts its conditions, `prepare_engagement` asks that firm for its engagement letter (see "Engage"). Confirming the engagement itself happens in Lumnia.

## Lumnia's questions: use question boxes

When you have a multiple-choice question tool (AskUserQuestion), always use it for Lumnia's questions rather than listing them in text:

- One box per question, at most four per call. Lumnia's open questions come first, then the detail questions. More than four in total: make a second call straight after the first, with no text in between, so it reads as one round.
- Start each open question with "Lumnia Q<number>:" followed by Lumnia's exact wording. Detail questions keep their own wording, with the `note` as the description.
- Header: two or three words naming the decision (for example "Founder", "Legal form").
- Options: Lumnia's options, word for word. Labels can be shortened to fit, but keep the full wording in the description.
- multiSelect follows the question's `choose`: on for `"several"`, off for `"one"`. Detail questions are always single choice.
- The tool allows four options plus a built-in "Other". If Lumnia gives more than four, keep the first four and name the rest in the question text, for example "(Lumnia's fifth option, 'Individual founders', is under Other.)". Never drop or reword an option silently.
- Send the answers back numbered as Lumnia numbered them, in Lumnia's wording. Several picks go in one answer, separated by "; ".

Without a question tool, list each question as **N. question** followed by its options a), b), c), and accept short replies like "1a, 2a+b, 3c".

Never answer a question yourself, and never invent a budget, date, country or company fact.

No card is shown while questions are open: `create_draft_request` and `reply_to_draft` never render it, and their results say `shownToUser: "no card yet..."`. Do not print, summarise or preview the request during the questions; just ask them. Show the card with `get_request` once `openQuestions` and `detailQuestions` are settled, or straight away when the user asks to see the request.

## Reviewing and editing the request

The user reads the request in exactly one place, never two. Every result from `create_draft_request`, `reply_to_draft`, `edit_request`, `get_request` and `approve_request` says where in `shownToUser`:

- `"card"`: the host shows the Lumnia card with the full request as firms will receive it. Do not print, repeat or summarise the request in chat.
- `"no card yet..."` (from `create_draft_request` and `reply_to_draft` on hosts with the card): ask the questions; show the card with `get_request` when they are settled or the user asks.
- `"nothing yet"`: the host has no card. The result carries a Markdown `review` field (also printed above the `---` in the text result). Show it **verbatim** once the questions are settled, and not while questions are still open.

When no questions are left, or the user asks to see the request:

1. Make sure the request is in front of the user (the card, or the `review` Markdown), then add at most two short sentences of your own: what changed since the last version, or what Lumnia assumed or kept private. No headings, no recap of the scope.
2. Ask in one line of plain text and end your turn: "Approve it, or tell me what to change." **Do not open a question box for the review**: it covers the request the user is meant to read. On the card the user can press **Approve**, which posts their approval to the chat as their own message.
3. A message such as 'Approve the request "<title>" (version 3).' is the user's explicit yes: call `approve_request` with that `version`. If Lumnia answers that the request has changed since, show the current version and ask again.
4. When the user wants changes, take them in their own words, then:
   - For wording, title, summary, business context, out-of-scope items, assumptions, budget shown to firms, delivery, proposals due, fee model, anonymity or preferences, use `edit_request`. It saves exactly what the user said; lists replace the whole list, so send the complete new list.
   - For changes to the scope, deliverables, countries or expertise, use `reply_to_draft` with `message`, so Lumnia keeps the scope consistent.
5. After every edit the request is shown again the same way (the new card, or the new `review`); say in one sentence what changed and ask again. Approve only on an explicit yes.

Budget: the `budget` field is shown to firms. If the user gives a private ceiling, do not put it there; the budget detail question is where they decide what firms see.

## Showing the matches and asking for the shortlist

The user must be able to read why each firm fits before choosing. `match_firms` says where they read it in `shownToUser`, the same way as the request:

- `"card"`: the card shows every ranked firm with its fit score, Lumnia's reasons and what to confirm. Do not list the firms again in chat.
- `"nothing yet"`: show the `review` Markdown verbatim.

Add at most two short sentences of your own (for example which firms lead and one thing worth confirming), then ask in one line of plain text which firms to shortlist, and end your turn. **No question box here either**: it would cover the firms. On the card the user ticks firms and presses **Shortlist**, which posts their choice to the chat; otherwise they name the firms. Shortlist exactly the firms their message names.

If the result has `stillWorking: true`, tell the user Lumnia is still reading the firms and call `match_firms` again.

## Connect: inviting firms and answering them

After `shortlist_firms`, the request result carries `invitation` (subject and body; `{firm}` becomes each firm's name) and shows it to the user, on the card or in the `review`.

1. Say in one or two sentences that the shortlist is saved and the invitation is ready, then ask in plain text: "Send it through Lumnia, by hand, or with your mail here, or change the invitation first?" No question box. `invitation.methods.lumnia` false means Lumnia email is not set up: offer only the other two.
2. Changes to the invitation go through `edit_invitation`, in the user's wording; the complete new body replaces the old one. Show the result and ask again.
3. Call `invite_firms` only on an explicit yes that names the firms and the way to send: the card's buttons post 'Invite the shortlisted firms for "<title>" through Lumnia / by hand / with my mail in Claude: A and B.', or the user says so. Never invite a firm the user did not name, and never on the strength of an earlier yes to the shortlist. Pass `method`: `lumnia`, `by_hand` or `claude_mail`.
4. Every invitation email says that proposals only count when submitted through Lumnia. A firm with a Lumnia account gets a sign-in link; a firm without one gets a short "why Lumnia" and a personal link to create its account. Never remove or soften this from an email.
5. By method:
   - **lumnia**: with an email provider set up, Lumnia sends the emails itself. The first call returns `toSend` (each firm's recipient, and in demo mode the test inbox every email goes to) or `needsRecipients` (ask for those addresses, never guess). Show the recipients and ask for a yes; on that yes call `invite_firms` again with the same firms, `recipients` and `send: true`. Report `results` exactly: who was emailed, where it was delivered, and any firm that failed (it stays shortlisted). Without a provider, Lumnia prepares its emails for the user to send in Lumnia: give the link from `next`.
   - **by_hand**: if the result has `needsRecipients`, ask the user for each of those firms' email address (plain text, never guess one) and call `invite_firms` again with `recipients`. Then show each email from `emails` in full (To, subject, body) in its own copyable code block, unchanged. The firms are not invited yet: when the user says they sent an email, call `mark_invited` with `via: "manual"` for exactly the firms they name.
   - **claude_mail**: get missing addresses the same way. Before asking for confirmation, show the recipients, subject and invitation text, including any request link. Tell the user their separately connected mail tool will receive these fields. Then send each email exactly as given with the user's connected mail tool (for example Outlook's send-mail tool) only after their yes to sending to those addresses. If no mail tool is connected, say so and offer by hand. After each successful send, call `mark_invited` with `via: "email"` for those firms.
   Afterwards say exactly what happened: what was sent, from where and to whom, and which firms Lumnia now counts as invited.
6. While waiting, `get_request` shows each firm's status, the proposals deadline and `firmQuestions`. For a question without an answer: show the user the firm's question, draft an answer for them to edit, and publish it with `answer_firm_question` only after they approve the exact wording. Tell them first that every invited firm sees the question and the answer, and that a published answer cannot be changed. Keep internal details out of the answer.
7. When proposals are in, move to Engage.

## Engage: comparing proposals and taking a firm forward

1. `summarise_proposals` shows the proposals side by side: on the card when `shownToUser` is `"card"`, otherwise show the `review` Markdown verbatim. Add at most two short sentences (for example the main trade-off; Lumnia is independent, so do not recommend a firm), then ask in one line of plain text which firm to take forward. No question box. On the card the user selects a proposal and presses **Take … forward**, which posts their choice to the chat.
2. Proposals with `example: true` are illustrative, not real quotes: say so. `add_example_proposals` is for demos only, when the user asks for example proposals.
3. A proposal with `blocked` reasons cannot be chosen; tell the user why and what would fix it.
4. Once the user names a firm, read that proposal's `conditions`. If there are any, ask the user to accept them in a multi-select question box (header "Conditions"), one option per condition in Lumnia's wording, and say that all must be accepted to go ahead. Never accept a condition on the user's behalf.
5. Tell the user their `standardRequirements` go to the firm with the request for the letter, and ask whether to send them as they are. Changes are in the user's own wording.
6. Then call `prepare_engagement` with the firm, the accepted condition ids and, only if the user changed them, `requirements`. Say exactly what happened: Lumnia asked the firm for a draft engagement letter, delivery has not started and nothing is signed.
7. `get_request` shows where the letter stands. When it is in, the user reviews it and confirms the engagement **in Lumnia**: give the `confirmInLumnia` link. You cannot confirm an engagement, and a draft letter is not legal advice from you; do not assess its terms beyond pointing out where it differs from the proposal or the user's requirements.

## Keeping track: open requests, deadlines and spend

- "What's open?", "Any proposals in?", "What needs me?", "Which deadlines are coming up?": call `list_requests` (`show: "open"`, `"attention"` for only what needs the user or is overdue or due within 7 days, `"all"` to include completed work). Lead with what needs the user, most urgent first: use each request's `attention` lines, the proposals received against firms invited, `waitingOn` (firms that have not answered) and the due dates with days left or overdue. Give `summary` as one sentence, not a table of zeros. Offer the next step for the top item (for example comparing proposals with `summarise_proposals`), but take no step without the user's say-so.
- For one request's detail, call `get_request`.
- "How much have we spent?", "Spend per firm / country / area?", "Are we within budget?": call `spend_statistics` (optionally `year`, `firm`). Report agreed fees, paid and outstanding per currency, never adding currencies together, then the breakdown asked for. `againstBudget` compares agreed fees with the budgets set on those requests; `reservedOnOpenRequests` is budget on requests still out with firms. Say these are figures recorded in Lumnia, not accounting data, and that demo workspace figures are simulated. A chart helps when comparing firms or areas.
- Both tools only read. Chasing a firm, extending a deadline or accepting a deliverable happens in Lumnia.

## The request card

Where the host supports MCP Apps, the request tools render an inline Lumnia card (except `create_draft_request` and `reply_to_draft`, so Lumnia's questions stay in Claude's own question boxes): the step tracker, then the request as firms will receive it or, at the Match step, the ranked firms. While Lumnia works the card says what it is doing, and it keeps itself up to date if Lumnia takes longer than the tool call. The card changes nothing by itself. Its **Approve**, **Shortlist**, **Send via Lumnia / by hand / with my mail in Claude** and **Take forward** buttons post the user's choice to the chat as their own message, and you act on that message like any other clear yes. Lumnia's questions and all edits happen in chat, so never tell the user to answer a question or edit on the card. If a button does not work in the host, the user can type the same thing.

## Rules

- Approving, shortlisting, inviting, publishing an answer and taking a firm forward each need the user's own explicit yes in chat for that specific request, those firms or that wording. One yes never covers the next step. You cannot email a firm or confirm an engagement.
- Always show the `openInLumnia` link.
- Scope the work; do not give legal advice.
- Scores and matches are Lumnia's view, not a guarantee. Proposals marked `example: true` are not real quotes, so say so.
- Keep internal details (budget ceilings, other firms' fees, named group entities the request keeps anonymous) out of anything firms will receive.
