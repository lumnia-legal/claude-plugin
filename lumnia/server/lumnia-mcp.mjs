#!/usr/bin/env node
// Lumnia MCP server for Claude. Dependency-free stdio JSON-RPC.
// It drafts, refines, approves and shortlists requests, opens them to the
// shortlisted firms, answers their questions, compares proposals and asks the
// chosen firm for its engagement letter.
// Emailing firms and confirming the engagement stay in Lumnia.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const BASE = (process.env.LUMNIA_URL || "http://127.0.0.1:3090").replace(
  /\/+$/,
  "",
);
const EMAIL = process.env.LUMNIA_EMAIL;
const PASSWORD = process.env.LUMNIA_PASSWORD;
const VERSION = "0.9.0";
const CARD_URI = "ui://lumnia/request-card.html";
const CARD_HTML = readFileSync(
  new URL("./request-card.html", import.meta.url),
  "utf8",
);
// MCP Apps: hosts that support it render the card inline next to the result.
const cardMeta = { ui: { resourceUri: CARD_URI }, "ui/resourceUri": CARD_URI };
// Whether this host renders the card. When it does, the card is the request
// the user reads, so the text result must not repeat it. LUMNIA_CARD=on|off
// overrides what the host advertises.
const UI_EXTENSION = "io.modelcontextprotocol/ui";
// One context per connection. Run as a script, this file serves a single
// stdio connection (stdioContext). Imported by the Lumnia app, it serves many
// hosted connections at once, each call inside its own context.
//   base      where links for the user point
//   apiBase   where the Lumnia API is called
//   internalKey  proves a call to a loopback apiBase comes from the app itself
//   auth      { bearer } for a hosted OAuth connection, or { cookie } for a session
//   showsCard whether this host renders the card
//   send      delivers one JSON-RPC message to the host
const contexts = new AsyncLocalStorage();
const stdioContext = {
  base: BASE,
  apiBase: BASE,
  auth: { cookie: "" },
  showsCard: process.env.LUMNIA_CARD === "on",
  send: (message) => process.stdout.write(JSON.stringify(message) + "\n"),
};
const ctx = () => contexts.getStore() || stdioContext;
const CARD_NOTE =
  "The user is already reading this request in the Lumnia card shown with this result. Do not repeat or summarise the request in chat. Write at most two short sentences on what matters (for example what changed, or what Lumnia kept private), then take the next step: a question box for openQuestions, then for detailQuestions; once both are empty, the review, asked in one line of plain text with no question box, so the card stays readable.\n\n";
// During Lumnia's questions there is no card: the questions go in Claude's own
// question boxes, and the card comes once they are settled or on request.
const QA_NOTE =
  "No Lumnia card is shown while Lumnia's questions are open. Ask openQuestions in question boxes (Claude's own Q&A), then detailQuestions the same way. Do not print, summarise or preview the request in chat. Once openQuestions and detailQuestions are both settled, or as soon as the user asks to see the request, call get_request to show the request card for review (saving detail answers with edit_request shows it too).\n\n";
const INVITE_NOTE =
  "The card shows where the request stands; the invitation emails are not on it. Do not repeat the request. Follow `next` for this invite method.\n\n";
const MATCH_NOTE =
  "The user is already reading the ranked firms, with Lumnia's reasons and what to confirm, in the Lumnia card shown with this result. Do not repeat or summarise the firms in chat. Write at most two short sentences, then ask in one line of plain text which firms to shortlist: no question box, so the card stays readable. The user can tick firms on the card or name them.\n\n";
const PROPOSALS_NOTE =
  "The user is already reading the proposals side by side, with Lumnia's score, verdict and each proposal's conditions, in the Lumnia card shown with this result. Do not repeat or summarise them in chat. Write at most two short sentences, then ask in one line of plain text which firm they want to take forward: no question box, so the card stays readable.\n\n";

class LumniaError extends Error {}

async function signIn() {
  const { apiBase: BASE, internalKey, auth } = ctx();
  // A hosted workspace signs in with the user's own account; a local demo has no accounts.
  const body =
    EMAIL && PASSWORD
      ? { email: EMAIL, password: PASSWORD }
      : { role: "client" };
  let res;
  try {
    res = await fetch(`${BASE}/api/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(internalKey ? { "x-lumnia-internal": internalKey } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new LumniaError(
      `Lumnia is not reachable at ${BASE}. Start it, or set LUMNIA_URL.`,
    );
  }
  if (!res.ok)
    throw new LumniaError(
      EMAIL
        ? "Lumnia sign-in failed. Check LUMNIA_EMAIL and LUMNIA_PASSWORD."
        : `Lumnia at ${BASE} needs an account. Set LUMNIA_EMAIL and LUMNIA_PASSWORD.`,
    );
  const set = res.headers.getSetCookie?.() || [];
  auth.cookie = set
    .map((c) => c.split(";")[0])
    .filter((c) => c.startsWith("lumnia_session="))
    .join("; ");
  if (!auth.cookie) throw new LumniaError("Lumnia did not start a session.");
}

async function api(path, method = "GET", body, retried = false) {
  const { apiBase: BASE, internalKey, auth } = ctx();
  if (!auth.bearer && !auth.cookie) await signIn();
  let res;
  try {
    res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: {
        ...(auth.bearer
          ? { authorization: `Bearer ${auth.bearer}` }
          : { cookie: auth.cookie }),
        ...(internalKey ? { "x-lumnia-internal": internalKey } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new LumniaError(`Lumnia is not reachable at ${BASE}.`);
  }
  if (res.status === 401 && auth.bearer)
    throw new LumniaError(
      "Your Lumnia sign-in has expired. Reconnect Lumnia and try again.",
    );
  if (res.status === 401 && !retried) {
    auth.cookie = "";
    return api(path, method, body, true);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new LumniaError(data.error || `Lumnia returned ${res.status}.`);
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** "A", "A and B", "A, B and C". */
const names_ = (xs) =>
  xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : xs[0] || "";
const link = (id, tab = "") =>
  `${ctx().base}/#/matters/${id}${tab ? `/${tab}` : ""}`;
const money = (amount, currency = "EUR") =>
  amount == null ? null : `${currency} ${Number(amount).toLocaleString("en")}`;
const invited = (i) => i.status !== "shortlisted";
const approved = (m) => !!m.rfp && m.approvedVersion === m.rfpVersion;
const stage = (m) =>
  (m.engagementDraft &&
    !m.engagement &&
    (m.engagementDraft.letter?.trim()
      ? "Firm chosen, engagement letter ready to review"
      : "Firm chosen, waiting for its engagement letter")) ||
  // A saved shortlist with no invitation sent is still "matching" in Lumnia.
  (m.status === "matching" &&
    (m.invitations || []).some((i) => i.rfpVersion === m.rfpVersion) &&
    "Shortlist saved, invitations not sent yet") ||
  ({
    intake: "Draft",
    review: "Draft, ready for your review",
    matching: "Approved, choosing firms",
    invited: "Firms invited, waiting for proposals",
    proposals: "Proposals received",
    engaged: "Firm engaged, in delivery",
    completed: "Completed",
  })[m.status] || m.status;
// Lumnia's four steps: Draft, Match, Connect, Engage.
const STEPS = ["Draft", "Match", "Connect", "Engage"];
const step = (m) =>
  m.engagement || m.engagementDraft || ["engaged", "completed"].includes(m.status)
    ? 3
    : !approved(m)
      ? 0
      : ["invited", "proposals"].includes(m.status)
        ? 2
        : 1;

async function firmDirectory() {
  const { firms } = await api("/bootstrap");
  return firms;
}
async function firmNames() {
  return new Map((await firmDirectory()).map((f) => [f.id, f.name]));
}

/**
 * What firms still need to price the request and Lumnia's own questions did
 * not settle. The web app asks the same after its clarifying questions
 * (src/DetailQuestions.tsx); keep the wording in step with it.
 */
function detailQuestions(m) {
  const r = m.rfp;
  if (!r || approved(m) || m.questions?.length) return [];
  const day = (days) => {
    const d = new Date(Date.now() + days * 86_400_000);
    return {
      // Local date, so it matches the label.
      iso: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      label: d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
    };
  };
  const dated = (label, days, field) => {
    const d = day(days);
    return { label: `${label} · ${d.label}`, save: { [field]: d.iso } };
  };
  const cur = r.currency || "EUR";
  return [
    r.budget == null && {
      field: "budget",
      question: "What budget should firms work within?",
      note: "Shared with the firms you invite. You can leave it open.",
      options: [
        ...[25000, 50000, 100000].map((n) => ({
          label: `Up to ${money(n, cur)}`,
          save: { budget: n },
        })),
        { label: "No fixed budget: let firms propose", save: null },
      ],
      other: `Another amount in ${cur}`,
    },
    !(r.deadline || "").trim() && {
      field: "delivery",
      question: "When do you need the work delivered?",
      note: "Firms plan their team and price around this date.",
      options: [
        dated("Within 1 month", 30, "delivery"),
        dated("Within 2 months", 61, "delivery"),
        dated("Within 3 months", 91, "delivery"),
        { label: "No fixed deadline", save: null },
      ],
      other: "Another date or milestone",
    },
    !(r.responseDeadline || "").trim() && {
      field: "proposalsDue",
      question: "When should proposals be in?",
      note: "Invited firms see this as their deadline to respond.",
      options: [
        dated("In 1 week", 7, "proposalsDue"),
        dated("In 2 weeks", 14, "proposalsDue"),
        dated("In 3 weeks", 21, "proposalsDue"),
      ],
      other: "Another date",
    },
  ].filter(Boolean);
}

function nextStep(m, firms) {
  if (m.engagement) return "A firm is engaged. Follow delivery in Lumnia.";
  if (m.engagementDraft)
    return m.engagementDraft.letter?.trim()
      ? "The firm's draft engagement letter is in. The user reviews it and confirms the engagement in Lumnia; that cannot be done from chat."
      : "Waiting for the chosen firm's draft engagement letter. Delivery has not started. Confirming the engagement happens in Lumnia.";
  if (!approved(m)) {
    if (!m.rfp) return "Describe the work so Lumnia can draft the request.";
    if (m.questions?.length)
      return "Answer Lumnia's open questions, or approve the request as it stands.";
    if (detailQuestions(m).length)
      return "Settle the details firms price on, then review and approve the request.";
    return "Review the request, then approve it so firms can be matched.";
  }
  const current = firms.filter((f) => f.current);
  if (!current.length)
    return "See which firms fit, then shortlist the ones you want.";
  if (!current.some((f) => f.invited))
    return "Shortlist saved. Show the invitation, then invite the firms with invite_firms once the user says yes.";
  const waiting = (m.bidQuestions || []).filter(
    (q) => q.rfpVersion === m.rfpVersion && !q.answer,
  ).length;
  if (waiting)
    return `${waiting} firm question(s) are waiting for an answer. Draft answers with the user, then publish them with answer_firm_question.`;
  if (current.some((f) => !f.invited))
    return "Some shortlisted firms are not invited yet. Invite them with invite_firms once the user says yes, or wait for proposals.";
  if (!(m.proposals || []).some((p) => p.rfpVersion === m.rfpVersion))
    return "Waiting for proposals from the invited firms.";
  return "Proposals are in. Compare them with summarise_proposals and let the user choose a firm.";
}

/** The firm the user chose and where its engagement letter stands. */
function engagementDraft(m, names) {
  const d = m.engagementDraft;
  if (!d || m.engagement) return null;
  const p = (m.proposals || []).find((x) => x.id === d.proposalId);
  return {
    firm: names?.get(p?.firmId) || p?.firmId || null,
    fixedFee: p ? money(p.fixedFee, p.currency) : null,
    requested: d.requestedAt?.slice(0, 10) || null,
    requirements: d.terms,
    conditionsAccepted: (d.acceptedExceptions || []).length,
    letter: d.letter?.trim() || null,
    confirmInLumnia: link(m.id, "engagement"),
  };
}

/** One shape for every request result; the inline card renders this too. */
async function requestView(m, names) {
  const r = m.rfp;
  const lastReply = [...(m.messages || [])]
    .reverse()
    .find((x) => x.role === "assistant");
  if (
    !names &&
    ((m.invitations || []).length ||
      m.engagement ||
      m.engagementDraft ||
      m.bidQuestions?.length)
  )
    names = await firmNames();
  const answered = new Set(
    (m.proposals || [])
      .filter((p) => p.rfpVersion === m.rfpVersion)
      .map((p) => p.firmId),
  );
  const firms = (m.invitations || []).map((i) => ({
    firmId: i.firmId,
    firm: names?.get(i.firmId) || i.firmId,
    current: i.rfpVersion === m.rfpVersion,
    invited: invited(i),
    status:
      i.rfpVersion !== m.rfpVersion
        ? "Invited to an earlier version"
        : !invited(i)
          ? "On the shortlist, not invited yet"
          : answered.has(i.firmId)
            ? "Proposal received"
            : "Invited, no proposal yet",
    invitedOn: i.sentAt?.slice(0, 10) || null,
  }));
  const s = step(m);
  // The invitation is part of what the user reviews before firms are invited.
  let invitation = null;
  if (
    approved(m) &&
    !m.engagement &&
    !m.engagementDraft &&
    firms.some((f) => f.current)
  )
    try {
      const [d, mail, delivery] = await Promise.all([
        api(`/matters/${m.id}/invitation-draft`),
        api("/mail/config").catch(() => null),
        api("/email-delivery").catch(() => null),
      ]);
      invitation = {
        subject: d.subject,
        body: d.body,
        note: "{firm} becomes each firm's name. Every email also says that proposals only count when submitted through Lumnia, with a sign-in link for a firm that has a Lumnia account or a link to create one (and why Lumnia) for a firm that does not.",
        // How the invitation can go out: through Lumnia's mailer (when it is
        // set up), by hand, or from the user's own mail connector in Claude.
        methods: {
          lumnia: !!(delivery?.provider || mail?.enabled),
          byHand: true,
          claudeMail: true,
        },
      };
    } catch {}
  const firmQuestions = (m.bidQuestions || [])
    .filter((q) => q.rfpVersion === m.rfpVersion)
    .map((q) => ({
      questionId: q.id,
      firm: names?.get(q.firmId) || q.firmId,
      question: q.question,
      answer: q.answer || null,
      asked: q.createdAt?.slice(0, 10) || null,
    }));
  const working = (m.jobs || []).some((j) =>
    ["queued", "running"].includes(j.status),
  );
  return {
    requestId: m.id,
    title: m.title,
    version: m.rfpVersion ?? null,
    stage: stage(m),
    ...(working ? { stillWorking: true } : {}),
    step: s + 1,
    stepName: STEPS[s],
    steps: STEPS,
    approved: approved(m),
    readyForReview: !!m.readyForReview,
    lumniaSays: approved(m) ? null : lastReply?.text || null,
    openQuestions: (m.questions || []).map((q, n) => ({
      number: n + 1,
      id: q.id,
      question: q.question,
      options: q.options || [],
      note: "Pick one or more options, or answer in your own words.",
    })),
    detailQuestions: detailQuestions(m),
    request: r
      ? {
          summary: r.summary,
          businessContext: r.businessContext || null,
          countries: r.countries,
          expertise: r.expertise,
          scope: (r.scopeItems || []).map((x) => ({
            title: x.title,
            phase: x.phase || null,
            optional: !!x.optional,
          })),
          deliverables: r.deliverables,
          outOfScope: r.outOfScope,
          assumptions: r.assumptions,
          budget: money(r.budget, r.currency),
          delivery: r.deadline || null,
          proposalsDue: r.responseDeadline || null,
          fees: r.pricingModel,
          preferences: r.preferences || null,
          anonymous: !!r.anonymous,
          oneFirmOnly: !!r.singleFirm,
          partnerFirmsAllowed: !!r.allowPartnerFirms,
        }
      : null,
    firms,
    invitation,
    firmQuestions,
    proposalsReceived: answered.size,
    engagementDraft: engagementDraft(m, names),
    engagedFirm: m.engagement
      ? names?.get(m.engagement.firmId) || m.engagement.firmId
      : null,
    openInLumnia: link(m.id),
    next: working
      ? "Lumnia is still preparing the request. Call get_request in a moment."
      : nextStep(m, firms),
  };
}

async function waitForJob(id, jobId, progress = () => {}) {
  const until = Date.now() + 150_000;
  let m;
  while (Date.now() < until) {
    await sleep(2000);
    m = await api(`/matters/${id}`);
    const job = (m.jobs || []).find((j) => j.id === jobId);
    if (!job || job.status === "completed") return requestView(m);
    if (job.status === "failed" || job.status === "cancelled")
      throw new LumniaError(
        job.error || "Lumnia could not prepare the request. Try again.",
      );
    progress(job.stage || "Lumnia is preparing the request");
  }
  // Same shape as every other result (with stillWorking set), so the card can
  // show where things stand and keep checking.
  return requestView(m || (await api(`/matters/${id}`)));
}

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** Whole days from today to an ISO date; null when it is not a plain date. */
function daysUntil(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return null;
  const t = new Date();
  return Math.round(
    (new Date(+m[1], +m[2] - 1, +m[3]) -
      new Date(t.getFullYear(), t.getMonth(), t.getDate())) /
      86400000,
  );
}
const inDays = (n) =>
  n == null
    ? null
    : n > 1
      ? `in ${n} days`
      : n === 1
        ? "tomorrow"
        : n === 0
          ? "today"
          : `${-n} day${n === -1 ? "" : "s"} overdue`;

/** One request as a project line: where it stands and what needs the user. */
function overviewRow(m, names) {
  const s = step(m);
  const ok = approved(m);
  const current = ok
    ? (m.invitations || []).filter((i) => i.rfpVersion === m.rfpVersion)
    : [];
  const sent = current.filter(invited);
  const proposals = ok
    ? (m.proposals || []).filter((p) => p.rfpVersion === m.rfpVersion)
    : [];
  const answered = new Set(proposals.map((p) => p.firmId));
  const waitingOn = sent
    .filter((i) => !answered.has(i.firmId))
    .map((i) => names.get(i.firmId) || i.firmId);
  const unanswered = (m.bidQuestions || []).filter(
    (q) => q.rfpVersion === m.rfpVersion && !q.answer,
  ).length;
  const completed = m.status === "completed";
  const e = m.engagement;
  const dueIn = daysUntil(m.rfp?.responseDeadline);
  const deliveryIn = daysUntil((e?.agreedRfp || m.rfp)?.deadline);
  const attention = [];
  let delivery = null;
  if (e) {
    const ms = e.milestones || [];
    const accepted = ms.filter((x) => x.clientApproved).length;
    const toApprove = ms.filter((x) => x.firmApproved && !x.clientApproved);
    const total = ms.reduce((n, x) => n + x.amount, 0);
    const paid = ms
      .filter((x) => x.paymentStatus === "recorded")
      .reduce((n, x) => n + x.amount, 0);
    delivery = {
      firm: names.get(e.firmId) || e.firmId,
      milestonesAccepted: `${accepted} of ${ms.length}`,
      nextMilestone: ms.find((x) => !x.clientApproved)?.title || null,
      agreedFee: money(total, e.currency),
      paid: money(paid, e.currency),
    };
    if (!completed) {
      if (toApprove.length)
        attention.push(
          `${toApprove.length} deliverable${toApprove.length === 1 ? "" : "s"} delivered by the firm, waiting for your acceptance`,
        );
      if (deliveryIn != null && deliveryIn < 0 && accepted < ms.length)
        attention.push(`Delivery date passed (${inDays(deliveryIn)})`);
      else if (deliveryIn != null && deliveryIn <= 7 && accepted < ms.length)
        attention.push(`Delivery due ${inDays(deliveryIn)}`);
    }
  } else if (!completed) {
    if (m.engagementDraft)
      attention.push(
        m.engagementDraft.letter?.trim()
          ? "Engagement letter is in: review and confirm it in Lumnia"
          : "Waiting for the chosen firm's engagement letter",
      );
    else if (!ok && m.rfp && m.readyForReview)
      attention.push("Draft is ready for your review and approval");
    else if (!ok && (m.questions || []).length)
      attention.push(
        `Lumnia has ${m.questions.length} open question${m.questions.length === 1 ? "" : "s"} on the draft`,
      );
    else if (ok && current.length && !sent.length)
      attention.push("Shortlist saved, invitations not sent yet");
    else if (ok && !current.length) attention.push("Approved: choose firms to shortlist");
    if (unanswered)
      attention.push(
        `${unanswered} firm question${unanswered === 1 ? "" : "s"} waiting for your answer`,
      );
    if (sent.length && !m.engagementDraft) {
      if (dueIn != null && dueIn < 0)
        attention.push(
          waitingOn.length
            ? `Proposal deadline passed (${inDays(dueIn)}); no proposal from ${names_(waitingOn)}`
            : `Proposal deadline passed (${inDays(dueIn)}); all ${proposals.length} proposals are in: compare and choose`,
        );
      else if (proposals.length && !waitingOn.length)
        attention.push(`All ${proposals.length} proposals are in: compare and choose`);
      else if (dueIn != null && dueIn <= 7)
        attention.push(
          `Proposals due ${inDays(dueIn)}; ${proposals.length} of ${sent.length} received`,
        );
    }
  }
  return {
    requestId: m.id,
    title: m.title,
    stage: stage(m),
    stepName: STEPS[s],
    attention,
    firmsInvited: sent.length,
    proposalsReceived: proposals.length,
    waitingOn,
    proposalsDue: m.rfp?.responseDeadline || null,
    proposalsDueIn: e || completed ? null : inDays(dueIn),
    deliveryDue: (e?.agreedRfp || m.rfp)?.deadline || null,
    deliveryDueIn: completed ? null : inDays(deliveryIn),
    budget: m.rfp?.budget != null ? money(m.rfp.budget, m.rfp.currency) : null,
    delivery,
    updated: m.updatedAt.slice(0, 10),
    openInLumnia: link(m.id),
    completed,
    sortDays: completed ? null : e ? deliveryIn : sent.length ? dueIn : null,
  };
}

const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Map Claude's answers onto Lumnia's current questions by number, id or text. */
function resolveAnswers(m, answers) {
  const qs = m.questions || [];
  return answers.map((a) => {
    const key = a.question;
    const q =
      (typeof key === "number" || /^\d+$/.test(String(key).trim())
        ? qs[Number(key) - 1]
        : null) ||
      qs.find((x) => x.id === key) ||
      qs.find((x) => norm(x.question) === norm(key));
    if (!q)
      throw new LumniaError(
        `"${key}" does not match one of Lumnia's open questions. Call get_request to see the current questions.`,
      );
    const answer = String(a.answer || "").trim();
    if (!answer) throw new LumniaError(`Give an answer to "${q.question}".`);
    return { questionId: q.id, question: q.question, answer };
  });
}

async function send(id, text, answers = [], progress) {
  const { jobId } = await api(`/matters/${id}/messages`, "POST", {
    text,
    requestId: randomUUID(),
    answers,
  });
  return waitForJob(id, jobId, progress);
}

/** What choosing each current proposal would take, from Lumnia's own rules. */
async function selectionReview(id) {
  try {
    return await api(`/matters/${id}/selection-review`);
  } catch (e) {
    throw new LumniaError(
      /404|Cannot GET/.test(e.message)
        ? "This Lumnia does not share proposal conditions yet. Update Lumnia, or choose the firm in Lumnia."
        : e.message,
    );
  }
}

/** The proposals side by side; the comparison card renders this. */
async function proposalsView(requestId, progress = () => {}) {
  let m = await api(`/matters/${requestId}`);
  const names = await firmNames();
  const current = (x) =>
    (x.proposals || []).filter((p) => p.rfpVersion === x.rfpVersion);
  const key = (x) =>
    `${x.approvedVersion}:${current(x)
      .map((p) => `${p.id}@${p.createdAt}`)
      .sort()
      .join(",")}`;
  const fresh = (x) =>
    x.proposalReview?.key === key(x) ? x.proposalReview : null;
  // Lumnia scores the proposals once per set; start that when it is missing.
  if (current(m).length && !m.engagement) {
    if (!fresh(m) || fresh(m).status === "failed")
      m = await api(`/matters/${requestId}/proposal-review`, "POST", {}).catch(
        () => m,
      );
    const until = Date.now() + 150_000;
    while (fresh(m)?.status === "running" && Date.now() < until) {
      progress("Lumnia is reading the proposals");
      await sleep(3000);
      m = await api(`/matters/${requestId}`);
    }
  }
  const review = fresh(m)?.status === "ready" ? fresh(m).result : null;
  const scores = new Map((review?.proposals || []).map((p) => [p.proposalId, p]));
  const checks = current(m).length
    ? await selectionReview(requestId).catch(() => null)
    : null;
  const check = new Map((checks?.proposals || []).map((p) => [p.proposalId, p]));
  const budget = m.rfp?.budget ?? null;
  const proposals = current(m)
    .map((p) => ({
      proposalId: p.id,
      firmId: p.firmId,
      firm: names.get(p.firmId) || p.firmId,
      fixedFee: money(p.fixedFee, p.currency),
      againstBudget:
        budget == null || p.currency !== (m.rfp.currency || "EUR")
          ? null
          : p.fixedFee > budget
            ? `${money(p.fixedFee - budget, p.currency)} over budget`
            : p.fixedFee < budget
              ? `${money(budget - p.fixedFee, p.currency)} under budget`
              : "On budget",
      overBudget: budget != null && p.fixedFee > budget,
      timing: p.timeline,
      approach: p.approach,
      team: p.team,
      exclusions: p.exclusions || null,
      assumptions: p.assumptions || null,
      note: p.coverageNotes || null,
      example: !!p.sample,
      lumniaScore: scores.get(p.id)?.score ?? null,
      lumniaVerdict: scores.get(p.id)?.verdict ?? null,
      lumniaPick: review?.recommended === p.id,
      // What the user must accept to choose it, and what stops it outright.
      conditions: check.get(p.id)?.exceptions ?? null,
      blocked: check.get(p.id)?.blocked ?? [],
      chosen: m.engagementDraft?.proposalId === p.id && !m.engagement,
    }))
    .sort((a, b) => (b.lumniaScore ?? -1) - (a.lumniaScore ?? -1));
  const answered = new Set(current(m).map((p) => p.firmId));
  const draft = engagementDraft(m, names);
  const working = fresh(m)?.status === "running";
  return {
    view: "proposals",
    requestId,
    title: m.title,
    stage: stage(m),
    step: step(m) + 1,
    stepName: STEPS[step(m)],
    steps: STEPS,
    ...(working ? { stillWorking: true } : {}),
    budget: money(budget, m.rfp?.currency),
    lumniaSummary: review?.summary || null,
    proposals,
    stillWaitingFor: (m.invitations || [])
      .filter(
        (i) =>
          i.rfpVersion === m.rfpVersion && invited(i) && !answered.has(i.firmId),
      )
      .map((i) => names.get(i.firmId) || i.firmId),
    standardRequirements: checks?.terms || null,
    engagementDraft: draft,
    engagedFirm: m.engagement
      ? names.get(m.engagement.firmId) || m.engagement.firmId
      : null,
    openInLumnia: link(requestId, "proposals"),
    next: m.engagement
      ? "A firm is engaged. Follow delivery in Lumnia."
      : draft
        ? nextStep(m, [])
        : working
          ? "Lumnia is still scoring the proposals. Call summarise_proposals again in a moment."
          : proposals.length
            ? "Ask the user which firm to take forward. Then ask them to accept each of that proposal's conditions before calling prepare_engagement."
            : "No proposals yet.",
  };
}

const idOnly = {
  type: "object",
  properties: { requestId: { type: "string" } },
  required: ["requestId"],
};

const tools = {
  create_draft_request: {
    qa: true,
    description:
      "Create a draft legal request in Lumnia from a plain description of the work. Returns the structured draft, Lumnia's numbered open questions with their options, and a link. Shows no card: ask the questions first, then call get_request to show the request. Nothing is sent to a firm.",
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description:
            "The legal work needed, in the user's own words: what, where, for which business reason, and any known budget or timing.",
        },
      },
      required: ["description"],
    },
    run: async ({ description }, progress) => {
      const m = await api("/matters", "POST", {});
      return send(m.id, String(description), [], progress);
    },
  },
  reply_to_draft: {
    qa: true,
    description:
      "Answer Lumnia's open questions and/or change a draft request. Pass answers per question (by its number or exact text) so Lumnia records them against the right question; use message for other changes. Shows no card: once no questions are left, call get_request to show the request. Only works while the request is still a draft.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        answers: {
          type: "array",
          description:
            "The user's answers to Lumnia's open questions. Several options and free text can be combined in one answer.",
          items: {
            type: "object",
            properties: {
              question: {
                type: ["integer", "string"],
                description: "The question's number or exact text.",
              },
              answer: { type: "string" },
            },
            required: ["question", "answer"],
          },
        },
        message: {
          type: "string",
          description:
            "Any other changes the user wants, in their own words. Optional when answers are given.",
        },
      },
      required: ["requestId"],
    },
    run: async ({ requestId, answers = [], message = "" }, progress) => {
      // Some clients pass arrays as JSON text.
      if (typeof answers === "string") {
        try {
          answers = JSON.parse(answers);
        } catch {
          throw new LumniaError("answers must be a list of {question, answer}.");
        }
      }
      if (!Array.isArray(answers))
        throw new LumniaError("answers must be a list of {question, answer}.");
      if (!answers.length && !String(message).trim())
        throw new LumniaError("Give the user's answers or a change to make.");
      const m = await api(`/matters/${requestId}`);
      if (approved(m))
        throw new LumniaError(
          "This request is approved. Reopen it in Lumnia to change it.",
        );
      return send(
        requestId,
        String(message),
        resolveAnswers(m, answers),
        progress,
      );
    },
  },
  approve_request: {
    card: true,
    description:
      "Approve the current version of a draft request so Lumnia can match firms. Only call after showing the user the request and getting their clear yes in chat. Does not contact any firm.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        version: {
          type: "integer",
          description:
            "The version the user approved, when they named one (the card's Approve button does). Lumnia refuses if the request has changed since.",
        },
        setAsideOpenQuestions: {
          type: "boolean",
          description:
            "True only when the user chose to approve without answering Lumnia's open questions.",
        },
      },
      required: ["requestId"],
    },
    run: async ({ requestId, version, setAsideOpenQuestions }) => {
      const m = await api(`/matters/${requestId}`);
      if (approved(m)) return requestView(m);
      if (version != null && Number(version) !== m.rfpVersion)
        throw new LumniaError(
          `The user approved version ${version}, but the request is now at version ${m.rfpVersion}. Call get_request, show the current version and ask again.`,
        );
      if (!m.rfp)
        throw new LumniaError("There is no request to approve yet.");
      if (m.questions?.length && !setAsideOpenQuestions)
        throw new LumniaError(
          `Lumnia still has ${m.questions.length} open question(s). Answer them first, or ask the user whether to approve without them.`,
        );
      const done = await api(`/matters/${requestId}/approve`, "POST", {
        version: m.rfpVersion,
      });
      return requestView(done);
    },
  },
  edit_request: {
    card: true,
    description:
      "Change specific fields of a draft request exactly as the user worded them, without Lumnia rewriting anything: title, summary, business context, out-of-scope and assumption lists, budget shown to firms, delivery, proposals due, fee model, anonymity and preferences. Clears Lumnia's open questions. For scope or deliverable changes, use reply_to_draft so Lumnia keeps the scope consistent.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        changes: {
          type: "object",
          description: "Only the fields to change. Lists replace the whole list.",
          properties: {
            title: { type: "string" },
            summary: { type: "string" },
            businessContext: { type: "string" },
            outOfScope: { type: "array", items: { type: "string" } },
            assumptions: { type: "array", items: { type: "string" } },
            budget: {
              type: ["number", "null"],
              description: "Shown to firms. null removes it. Never use an internal ceiling.",
            },
            currency: { type: "string", enum: ["EUR", "GBP", "USD"] },
            delivery: {
              type: "string",
              description: "YYYY-MM-DD, or timing as text. Empty string clears it.",
            },
            proposalsDue: {
              type: "string",
              description: "YYYY-MM-DD. Empty string clears it.",
            },
            fees: { type: "string", enum: ["fixed", "hourly", "propose"] },
            anonymous: { type: "boolean" },
            preferences: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      required: ["requestId", "changes"],
    },
    run: async ({ requestId, changes }) => {
      if (typeof changes === "string") {
        try {
          changes = JSON.parse(changes);
        } catch {
          throw new LumniaError("changes must be an object of fields.");
        }
      }
      const c = changes || {};
      const m = await api(`/matters/${requestId}`);
      if (!m.rfp) throw new LumniaError("There is no request to edit yet.");
      if (approved(m))
        throw new LumniaError(
          "This request is approved. Reopen it in Lumnia to change it.",
        );
      const map = {
        title: "title",
        summary: "summary",
        businessContext: "businessContext",
        outOfScope: "outOfScope",
        assumptions: "assumptions",
        budget: "budget",
        currency: "currency",
        delivery: "deadline",
        proposalsDue: "responseDeadline",
        fees: "pricingModel",
        anonymous: "anonymous",
        preferences: "preferences",
      };
      const unknown = Object.keys(c).filter((k) => !(k in map));
      if (unknown.length)
        throw new LumniaError(
          `edit_request cannot change ${unknown.join(", ")}. Use reply_to_draft for scope changes.`,
        );
      if (!Object.keys(c).length) throw new LumniaError("Name a change to make.");
      if (c.fees && !["fixed", "hourly", "propose"].includes(c.fees))
        throw new LumniaError("fees must be fixed, hourly or propose.");
      if (c.currency && !["EUR", "GBP", "USD"].includes(c.currency))
        throw new LumniaError("currency must be EUR, GBP or USD.");
      const rfp = { ...m.rfp };
      for (const [k, v] of Object.entries(c)) rfp[map[k]] = v;
      const done = await api(`/matters/${requestId}/rfp`, "PUT", {
        rfp,
        version: m.rfpVersion,
      });
      return requestView(done);
    },
  },
  list_requests: {
    description:
      "The user's Lumnia requests as a project overview: where each stands, what needs the user, deadlines (proposals due, delivery) with days left or overdue, proposals received against firms invited, which firms have not answered, unanswered firm questions and delivery progress. Read-only. Use show: 'open' (default) for work in progress, 'attention' for only what needs the user or is overdue, 'all' to include completed work.",
    inputSchema: {
      type: "object",
      properties: {
        show: {
          type: "string",
          enum: ["open", "attention", "all"],
          description:
            "open: everything not completed (default). attention: only requests that need the user or have a deadline passed or within 7 days. all: completed too.",
        },
        search: {
          type: "string",
          description: "Optional words to filter titles on.",
        },
      },
    },
    run: async ({ show = "open", search } = {}) => {
      const { matters, firms } = await api("/bootstrap");
      const names = new Map(firms.map((f) => [f.id, f.name]));
      const q = String(search || "").toLowerCase();
      const rows = matters
        .filter((m) => !q || m.title.toLowerCase().includes(q))
        .map((m) => overviewRow(m, names));
      const open = rows.filter((r) => !r.completed);
      const picked = (
        show === "all"
          ? rows
          : show === "attention"
            ? open.filter((r) => r.attention.length)
            : open
      ).sort(
        (x, y) =>
          y.attention.length - x.attention.length ||
          (x.sortDays ?? 1e9) - (y.sortDays ?? 1e9) ||
          y.updated.localeCompare(x.updated),
      );
      const count = (f) => open.filter(f).length;
      return {
        today: todayIso(),
        summary: {
          openRequests: open.length,
          needAttention: count((r) => r.attention.length),
          drafts: count((r) => r.stepName === "Draft"),
          choosingFirms: count((r) => r.stepName === "Match"),
          waitingForProposals: count(
            (r) => r.stepName === "Connect" && !r.proposalsReceived,
          ),
          proposalsToCompare: count(
            (r) => r.stepName === "Connect" && r.proposalsReceived > 0,
          ),
          inDelivery: count((r) => !!r.delivery),
          completed: rows.length - open.length,
        },
        showing: `${Math.min(picked.length, 40)} of ${picked.length} (${show})`,
        requests: picked
          .slice(0, 40)
          .map(({ sortDays, completed, ...r }) => r),
      };
    },
  },
  spend_statistics: {
    description:
      "Legal spend across the user's Lumnia engagements: agreed fees, payments recorded and still outstanding, per currency, per firm, per expertise and per country; agreed fee against the budget set on each request; budgets reserved on requests still out with firms; and the largest engagements. Read-only. Figures are what is recorded in Lumnia, not accounting data.",
    inputSchema: {
      type: "object",
      properties: {
        year: {
          type: "integer",
          description:
            "Only engagements started in this calendar year. Leave out for all time.",
        },
        firm: {
          type: "string",
          description: "Only this firm (id or exact name).",
        },
      },
    },
    run: async ({ year, firm } = {}) => {
      const { matters, firms } = await api("/bootstrap");
      const names = new Map(firms.map((f) => [f.id, f.name]));
      const only = firm
        ? firms.find((f) => f.id === firm) ||
          firms.find((f) => norm(f.name) === norm(firm))
        : null;
      if (firm && !only)
        throw new LumniaError(`"${firm}" is not a firm Lumnia knows.`);
      const engaged = matters.filter(
        (m) =>
          m.engagement &&
          (!year || String(m.engagement.createdAt || "").startsWith(String(year))) &&
          (!only || m.engagement.firmId === only.id),
      );
      const round = (n) => Math.round(n * 100) / 100;
      const blank = () => ({ agreed: 0, paid: 0, outstanding: 0, engagements: 0 });
      const add = (map, key, f) => {
        const row = map.get(key) || blank();
        row.agreed += f.agreed;
        row.paid += f.paid;
        row.outstanding += f.outstanding;
        row.engagements += f.share ?? 1;
        map.set(key, row);
      };
      const byCurrency = new Map(),
        byFirm = new Map(),
        byExpertise = new Map(),
        byCountry = new Map(),
        budget = new Map();
      const list = [];
      for (const m of engaged) {
        const e = m.engagement;
        const f = { agreed: 0, paid: 0, outstanding: 0 };
        for (const ms of e.milestones || []) {
          f.agreed += ms.amount;
          if (ms.paymentStatus === "recorded") f.paid += ms.amount;
          else f.outstanding += ms.amount;
        }
        const cur = e.currency || "EUR";
        add(byCurrency, cur, f);
        add(byFirm, `${cur}|${names.get(e.firmId) || e.firmId}`, f);
        // A request with several areas or countries splits its fee evenly.
        const split = (map, keys) => {
          const ks = keys?.length ? keys : ["Not specified"];
          for (const k of ks)
            add(map, `${cur}|${k}`, {
              agreed: f.agreed / ks.length,
              paid: f.paid / ks.length,
              outstanding: f.outstanding / ks.length,
            });
        };
        const rfp = e.agreedRfp || m.rfp || {};
        split(byExpertise, rfp.expertise);
        split(byCountry, rfp.countries);
        if (rfp.budget != null && (rfp.currency || "EUR") === cur) {
          const b = budget.get(cur) || { budgeted: 0, agreed: 0, engagements: 0, overBudget: 0 };
          b.budgeted += rfp.budget;
          b.agreed += f.agreed;
          b.engagements += 1;
          if (f.agreed > rfp.budget) b.overBudget += 1;
          budget.set(cur, b);
        }
        list.push({
          requestId: m.id,
          title: m.title,
          firm: names.get(e.firmId) || e.firmId,
          started: String(e.createdAt || "").slice(0, 10) || null,
          agreed: money(round(f.agreed), cur),
          paid: money(round(f.paid), cur),
          outstanding: money(round(f.outstanding), cur),
          budget: rfp.budget != null ? money(rfp.budget, rfp.currency) : null,
          status: m.status === "completed" ? "Completed" : "In delivery",
          _agreed: f.agreed,
        });
      }
      const table = (map, label) =>
        [...map.entries()]
          .map(([key, r]) => {
            const [cur, name] = key.includes("|") ? key.split("|") : [key, null];
            return {
              ...(name ? { [label]: name } : {}),
              currency: cur,
              agreed: round(r.agreed),
              paid: round(r.paid),
              outstanding: round(r.outstanding),
              engagements: round(r.engagements),
              _a: r.agreed,
            };
          })
          .sort((x, y) => x.currency.localeCompare(y.currency) || y._a - x._a)
          .map(({ _a, ...r }) => r);
      const reserved = new Map();
      const out = [];
      for (const m of matters) {
        if (
          m.engagement ||
          m.status === "completed" ||
          !m.rfp?.budget ||
          m.approvedVersion !== m.rfpVersion ||
          !(m.invitations || []).some(
            (i) => i.rfpVersion === m.approvedVersion && invited(i),
          ) ||
          only ||
          year
        )
          continue;
        const cur = m.rfp.currency || "EUR";
        reserved.set(cur, (reserved.get(cur) || 0) + m.rfp.budget);
        out.push({
          requestId: m.id,
          title: m.title,
          budget: money(m.rfp.budget, cur),
        });
      }
      return {
        scope: `${year ? `Engagements started in ${year}` : "All engagements"}${only ? `, ${only.name} only` : ""}`,
        note: "Amounts are fees agreed and payments recorded in Lumnia. In the demo workspace all figures are simulated. Fees of requests covering several areas or countries are split evenly across them, and such an engagement is counted under each. Currencies are never added together.",
        engagements: engaged.length,
        completed: engaged.filter((m) => m.status === "completed").length,
        totals: table(byCurrency),
        againstBudget: [...budget.entries()].map(([currency, b]) => ({
          currency,
          engagementsWithBudget: b.engagements,
          budgeted: round(b.budgeted),
          agreed: round(b.agreed),
          difference: round(b.budgeted - b.agreed),
          agreedAsShareOfBudget: b.budgeted
            ? `${Math.round((b.agreed / b.budgeted) * 100)}%`
            : null,
          engagementsOverBudget: b.overBudget,
        })),
        byFirm: table(byFirm, "firm").slice(0, 25),
        byExpertise: table(byExpertise, "expertise").slice(0, 25),
        byCountry: table(byCountry, "country").slice(0, 25),
        largestEngagements: list
          .sort((x, y) => y._agreed - x._agreed)
          .slice(0, 10)
          .map(({ _agreed, ...r }) => r),
        reservedOnOpenRequests: {
          explanation:
            "Budgets on approved requests that are out with firms and not yet engaged.",
          totals: [...reserved.entries()].map(([currency, amount]) => ({
            currency,
            amount: round(amount),
          })),
          requests: out.slice(0, 20),
        },
      };
    },
  },
  get_request: {
    card: true,
    description:
      "Show one Lumnia request and where it stands: step, open questions, scope, shortlisted and invited firms, proposals and the next step. Renders a status card where supported.",
    inputSchema: idOnly,
    run: async ({ requestId }) => requestView(await api(`/matters/${requestId}`)),
  },
  match_firms: {
    card: true,
    description:
      "Show which law firms fit an approved request, ranked by Lumnia's fit score with reasons. Renders the ranked firms in the card where supported. Does not invite or shortlist anyone.",
    inputSchema: idOnly,
    run: async ({ requestId }, progress = () => {}) => {
      let m = await api(`/matters/${requestId}`);
      // The card's header and tracker, the same as on a request result.
      const head = (x) => ({
        view: "match",
        requestId,
        title: x.title,
        stage: stage(x),
        step: step(x) + 1,
        stepName: STEPS[step(x)],
        steps: STEPS,
      });
      if (!approved(m))
        return {
          ...head(m),
          approved: false,
          openInLumnia: link(requestId),
          next: "Approve the request first; firms are matched against the approved version.",
        };
      const current = (x) =>
        x.matching && x.matching.rfpVersion === x.rfpVersion
          ? x.matching
          : null;
      if (!current(m) || current(m).status === "failed")
        m = await api(`/matters/${requestId}/matching`, "POST", {});
      const until = Date.now() + 150_000;
      while (current(m)?.status === "running" && Date.now() < until) {
        const run = current(m);
        progress(
          run.total
            ? `Lumnia has read ${run.reviewed || 0} of ${run.total} firms`
            : "Lumnia is reading the firms",
          run.reviewed || 0,
          run.total,
        );
        await sleep(3000);
        m = await api(`/matters/${requestId}`);
      }
      const run = current(m);
      if (run?.status !== "ready")
        return {
          ...head(m),
          stillWorking: run?.status === "running",
          firmsRead: run?.total ? `${run.reviewed || 0} of ${run.total}` : null,
          error: run?.error || null,
          openInLumnia: link(requestId, "matching"),
          next:
            run?.status === "running"
              ? "Lumnia is still reading the firms. Call match_firms again in a moment."
              : "Lumnia could not match firms. Call match_firms again.",
        };
      const names = await firmNames();
      const state = new Map(
        (m.invitations || [])
          .filter((i) => i.rfpVersion === m.rfpVersion)
          .map((i) => [i.firmId, invited(i) ? "Invited" : "On the shortlist"]),
      );
      return {
        ...head(m),
        summary: run.result.summary,
        firmsRead: `${run.reviewed} of ${run.total}`,
        firms: run.result.shortlist.map((f, n) => ({
          rank: n + 1,
          firmId: f.firmId,
          firm: names.get(f.firmId) || f.firmId,
          fit: f.fit,
          role: f.role,
          status: state.get(f.firmId) || null,
          why: f.headline,
          reasons: f.reasons,
          toConfirm: f.watchouts,
          askThem: f.ask,
        })),
        openInLumnia: link(requestId, "matching"),
        next: "Ask the user which firms to shortlist, then call shortlist_firms.",
      };
    },
  },
  shortlist_firms: {
    card: true,
    description:
      "Save the user's chosen firms as the shortlist for an approved request. Only call after the user named the firms in chat. Nothing is sent to the firms; they are invited with invite_firms, after a separate yes.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        firms: {
          type: "array",
          items: { type: "string" },
          description: "Firm ids from match_firms, or exact firm names.",
          minItems: 1,
          maxItems: 20,
        },
      },
      required: ["requestId", "firms"],
    },
    run: async ({ requestId, firms }) => {
      const directory = await firmDirectory();
      const firmIds = (firms || []).map((x) => {
        const f =
          directory.find((d) => d.id === x) ||
          directory.find((d) => norm(d.name) === norm(x));
        if (!f) throw new LumniaError(`"${x}" is not a firm Lumnia knows.`);
        return f.id;
      });
      if (!firmIds.length) throw new LumniaError("Name at least one firm.");
      const m = await api(`/matters/${requestId}/invitations`, "POST", {
        firmIds,
        shortlist: true,
      });
      return requestView(m, new Map(directory.map((f) => [f.id, f.name])));
    },
  },
  edit_invitation: {
    card: true,
    description:
      "Change the invitation the shortlisted firms will receive, exactly as the user worded it. {firm} in the text becomes each firm's name. Nothing is sent.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        subject: { type: "string" },
        body: {
          type: "string",
          description: "The complete new message; it replaces the old one.",
        },
      },
      required: ["requestId"],
    },
    run: async ({ requestId, subject, body }) => {
      if (subject == null && body == null)
        throw new LumniaError("Give a new subject or message.");
      const m = await api(`/matters/${requestId}`);
      if (!approved(m))
        throw new LumniaError("Approve the request before its invitation.");
      const now = await api(`/matters/${requestId}/invitation-draft`);
      await api(`/matters/${requestId}/invitation-draft`, "PUT", {
        subject: String(subject ?? now.subject),
        body: String(body ?? now.body),
      });
      return requestView(await api(`/matters/${requestId}`));
    },
  },
  invite_firms: {
    card: true,
    description:
      "Invite shortlisted firms, in one of three ways the user chooses. method 'lumnia': Lumnia emails the invitations itself through its email provider (first call returns the recipients to confirm; call again with send: true after the user's yes), or, without a provider, prepares them for the user to send in Lumnia. method 'by_hand': returns each firm's finished email for the user to copy and send themselves. method 'claude_mail': returns each firm's finished email for you to send with the user's connected mail tool. Every email says proposals only count when submitted through Lumnia, with a sign-in link (firm has an account) or a create-account link and why Lumnia (no account). by_hand and claude_mail need a recipient email for firms without a Lumnia account. Firms count as invited only once mark_invited records that the emails went out. Only call after the user has seen the invitation and named these firms and the method.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        firms: {
          type: "array",
          items: { type: "string" },
          description:
            "The firms the user said to invite: firm ids or exact names. Each must be on the shortlist.",
          minItems: 1,
          maxItems: 20,
        },
        method: {
          type: "string",
          enum: ["lumnia", "by_hand", "claude_mail"],
          description:
            "How the user chose to send the invitation: through Lumnia, by hand, or with the mail connected in Claude.",
        },
        recipients: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "The recipient email per firm (firm id or name to address), exactly as the user gave it. Not needed for a firm that already has a Lumnia account.",
        },
        send: {
          type: "boolean",
          description:
            "method 'lumnia' only: true sends the emails through Lumnia's email provider now. Leave it out first to get the recipients for the user to confirm; set it only after their yes to those recipients.",
        },
      },
      required: ["requestId", "firms", "method"],
    },
    run: async ({ requestId, firms, method, recipients = {}, send = false }) => {
      if (typeof recipients === "string") {
        try {
          recipients = JSON.parse(recipients);
        } catch {
          recipients = {};
        }
      }
      if (!["lumnia", "by_hand", "claude_mail"].includes(method))
        throw new LumniaError(
          "Ask the user how to send the invitation: through Lumnia, by hand, or with their mail in Claude.",
        );
      const [m, directory] = await Promise.all([
        api(`/matters/${requestId}`),
        firmDirectory(),
      ]);
      if (!approved(m))
        throw new LumniaError("Approve the request before inviting firms.");
      if (m.engagement)
        throw new LumniaError("This request already has an engaged firm.");
      const names = new Map(directory.map((f) => [f.id, f.name]));
      const find = (x) =>
        directory.find((d) => d.id === x) ||
        directory.find((d) => norm(d.name) === norm(x));
      const listed = new Map(
        (m.invitations || [])
          .filter((i) => i.rfpVersion === m.rfpVersion)
          .map((i) => [i.firmId, i]),
      );
      const firmIds = [];
      for (const x of firms || []) {
        const f = find(x);
        if (!f) throw new LumniaError(`"${x}" is not a firm Lumnia knows.`);
        const on = listed.get(f.id);
        if (!on)
          throw new LumniaError(
            `${f.name} is not on the shortlist. Shortlist it first, with the user's say-so.`,
          );
        if (!invited(on)) firmIds.push(f.id);
      }
      if (!firmIds.length)
        return {
          ...(await requestView(m, names)),
          next: "These firms were already invited. Nothing changed.",
        };
      const firmNamesList = firmIds.map((id) => names.get(id) || id);

      const byId = {};
      for (const [k, v] of Object.entries(recipients || {})) {
        const f = find(k);
        if (f && String(v).trim()) byId[f.id] = String(v).trim();
      }
      const delivery =
        method === "lumnia"
          ? await api("/email-delivery").catch(() => null)
          : null;
      if (method === "lumnia" && delivery?.provider) {
        // Lumnia sends through its email provider: first the recipients for the
        // user to confirm, then the send on their yes.
        if (send === true || send === "true") {
          const done = await api(
            `/matters/${requestId}/invitations/deliver`,
            "POST",
            { firmIds, recipients: byId },
          );
          const view = await requestView(done.matter, names);
          const sent = done.results.filter((r) => r.status === "sent");
          const failed = done.results.filter((r) => r.status === "failed");
          return {
            ...view,
            method,
            emailSent: sent.length > 0,
            results: done.results,
            next: `${
              sent.length
                ? `Lumnia emailed the invitation through ${delivery.provider} to ${sent.map((r) => `${r.firm} (${r.deliveredTo})`).join(", ")}; those firms are now invited and the request is open to them in Lumnia.`
                : "No invitation was sent."
            }${done.redirectTo ? ` Demo mode: every email went to ${done.redirectTo}, not to the firms.` : ""}${
              failed.length
                ? ` Not sent, still only shortlisted: ${failed.map((r) => `${r.firm} (${r.error})`).join("; ")}.`
                : ""
            }`,
          };
        }
        const { emails } = await api(
          `/matters/${requestId}/invitations/emails`,
          "POST",
          { firmIds, recipients: byId },
        );
        const missing = emails.filter((e) => e.needsRecipient).map((e) => e.firm);
        const view = await requestView(m, names);
        if (missing.length)
          return {
            ...view,
            method,
            needsRecipients: missing,
            next: `${names_(missing)} ${missing.length === 1 ? "has" : "have"} no Lumnia account, so Lumnia needs the email address each invitation goes to. Ask the user for the address per firm (never guess one), then call invite_firms again with recipients. Nothing was sent.`,
          };
        return {
          ...view,
          method,
          toSend: emails.map((e) => ({
            firm: e.firm,
            recipient: e.recipient,
            hasAccount: e.hasAccount,
            deliveredTo: delivery.redirectTo || e.recipient,
          })),
          from: delivery.from,
          emailSent: false,
          next: `Ready to send through ${delivery.provider} from ${delivery.from}, with the request attached as a PDF. Show the user each firm's recipient${delivery.redirectTo ? ` and that, in demo mode, every email goes to ${delivery.redirectTo} instead` : ""}, and ask for their yes. On that yes, call invite_firms again with the same firms and recipients and send: true. Nothing was sent.`,
        };
      }

      if (method === "lumnia") {
        const mail = await api("/mail/config").catch(() => null);
        if (!mail?.enabled)
          throw new LumniaError(
            "Lumnia email is not set up on this Lumnia, so it cannot send the invitation. Offer the user the other two ways: by hand, or with the mail connected in Claude.",
          );
        const draft = await api(`/matters/${requestId}/invitation-draft`);
        const { emails } = await api(`/mail/matters/${requestId}`);
        for (const firmId of firmIds) {
          const existing = emails.find(
            (e) =>
              e.firmId === firmId &&
              e.kind === "invitation" &&
              e.rfpVersion === m.approvedVersion &&
              (e.state === "draft" || e.state === "failed"),
          );
          const prepared =
            existing ||
            (await api(`/mail/matters/${requestId}/prepare`, "POST", {
              firmId,
              kind: "invitation",
            }));
          const name = names.get(firmId) || firmId;
          await api(`/mail/${prepared.id}`, "PATCH", {
            subject: draft.subject.replaceAll("{firm}", name),
            body: draft.body.replaceAll("{firm}", name),
            revision: prepared.revision,
          });
        }
        const view = await requestView(await api(`/matters/${requestId}`), names);
        return {
          ...view,
          method,
          emailSent: false,
          next: `Lumnia has prepared the invitation emails for ${names_(firmNamesList)}. Lumnia sends them from the user's connected Microsoft mailbox, so the user presses Send in Lumnia (${link(requestId, "matching")}); each firm counts as invited once its email is sent. Nothing was sent from chat.`,
        };
      }

      // by_hand and claude_mail: the finished email per firm from Lumnia.
      const { emails } = await api(
        `/matters/${requestId}/invitations/emails`,
        "POST",
        { firmIds, recipients: byId },
      );
      const missing = emails.filter((e) => e.needsRecipient).map((e) => e.firm);
      const view = await requestView(m, names);
      if (missing.length)
        return {
          ...view,
          method,
          needsRecipients: missing,
          emails: [],
          next: `${names_(missing)} ${missing.length === 1 ? "has" : "have"} no Lumnia account, so Lumnia needs the email address each invitation goes to (its personal create-account link is tied to it). Ask the user for the address per firm (never guess one), then call invite_firms again with recipients. Nothing was sent.`,
        };
      return {
        ...view,
        method,
        emails: emails.map(({ firmId, needsRecipient, ...e }) => e),
        emailSent: false,
        next:
          method === "by_hand"
            ? `Show each firm's email in full (recipient, subject, body) in its own copyable block, unchanged. The user sends them from their own mailbox. Nothing was sent, and the firms are not invited yet: once the user says they sent an email, call mark_invited with via "manual" for exactly the firms they name.`
            : `Send each email exactly as given (recipient, subject, body) with the user's connected mail tool, after showing the user the recipients and getting their yes to send. If no mail tool is connected, say so and offer by_hand. Once a send succeeds, call mark_invited with via "email" for those firms. Nothing has been sent yet.`,
      };
    },
  },
  mark_invited: {
    card: true,
    description:
      "Record that the invitation emails went out to these firms (by hand, or from the user's mail in Claude), so the request opens to them in Lumnia. Only call after the user confirmed they sent the email (by_hand), or after your mail tool sent it (claude_mail). Sends nothing.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        firms: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "Firm ids or exact names whose invitation was sent.",
        },
        via: {
          type: "string",
          enum: ["manual", "email"],
          description:
            "manual: the user sent it by hand. email: it was sent from the user's mail connector.",
        },
      },
      required: ["requestId", "firms", "via"],
    },
    run: async ({ requestId, firms, via }) => {
      const directory = await firmDirectory();
      const names = new Map(directory.map((f) => [f.id, f.name]));
      const firmIds = (firms || []).map((x) => {
        const f =
          directory.find((d) => d.id === x) ||
          directory.find((d) => norm(d.name) === norm(x));
        if (!f) throw new LumniaError(`"${x}" is not a firm Lumnia knows.`);
        return f.id;
      });
      await api(`/matters/${requestId}/invitations/sent`, "POST", {
        firmIds,
        via: via === "email" ? "email" : "manual",
      });
      const view = await requestView(await api(`/matters/${requestId}`), names);
      return {
        ...view,
        justInvited: firmIds.map((id) => names.get(id) || id),
        next: `Recorded: the request is now open in Lumnia to ${names_(firmIds.map((id) => names.get(id) || id))}, who submit their proposals there. ${view.next}`,
      };
    },
  },
  answer_firm_question: {
    card: true,
    description:
      "Publish the user's answer to a question an invited firm asked. Every invited firm sees the question and the answer, and a published answer cannot be changed. Only call it after the user approved the exact answer in chat.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        questionId: {
          type: "string",
          description: "From firmQuestions in get_request.",
        },
        answer: { type: "string" },
      },
      required: ["requestId", "questionId", "answer"],
    },
    run: async ({ requestId, questionId, answer }) => {
      const m = await api(`/matters/${requestId}`);
      const q = (m.bidQuestions || []).find((x) => x.id === questionId);
      if (!q)
        throw new LumniaError(
          "That question is not on this request. Call get_request for the current firm questions.",
        );
      if (q.answer)
        throw new LumniaError(
          "This question already has a published answer, which cannot be changed.",
        );
      if (!String(answer || "").trim()) throw new LumniaError("Give an answer.");
      await api(`/matters/${requestId}/bid-questions/${questionId}`, "POST", {
        question: q.question,
        answer: String(answer).trim(),
        version: m.approvedVersion,
      });
      return requestView(await api(`/matters/${requestId}`));
    },
  },
  summarise_proposals: {
    card: true,
    description:
      "Compare the proposals received for a request: fee against budget, timing, approach, Lumnia's score and verdict, and the conditions the user would have to accept to choose each one. Renders the comparison in the card where supported. Read-only: nothing is chosen.",
    inputSchema: idOnly,
    run: async ({ requestId }, progress = () => {}) =>
      proposalsView(requestId, progress),
  },
  add_example_proposals: {
    card: true,
    description:
      "Demo only: add illustrative proposals from the invited firms that have not answered, so a walkthrough can continue. They are examples, not real quotes; say so. Only call when the user asks for example or demo proposals.",
    inputSchema: idOnly,
    run: async ({ requestId }, progress = () => {}) => {
      await api(`/matters/${requestId}/demo-proposals`, "POST", {});
      return proposalsView(requestId, progress);
    },
  },
  prepare_engagement: {
    card: true,
    description:
      "Take one proposal forward: record the user's choice of firm, the conditions they accepted and their engagement requirements, and ask that firm for a draft engagement letter. Delivery does not start and nothing is signed; confirming the engagement happens in Lumnia. Only call after the user chose this firm by name and accepted each of its conditions in chat.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        firm: { type: "string", description: "Firm id or exact name." },
        acceptedConditions: {
          type: "array",
          items: { type: "string" },
          description:
            "The ids of the proposal's conditions (from summarise_proposals) that the user explicitly accepted. Every condition must be accepted.",
        },
        requirements: {
          type: "string",
          description:
            "The engagement requirements sent to the firm, in the user's wording. Leave out to use the user's standard requirements from summarise_proposals.",
        },
      },
      required: ["requestId", "firm"],
    },
    run: async ({ requestId, firm, acceptedConditions = [], requirements }) => {
      if (typeof acceptedConditions === "string") {
        try {
          acceptedConditions = JSON.parse(acceptedConditions);
        } catch {
          acceptedConditions = [acceptedConditions];
        }
      }
      const [m, directory] = await Promise.all([
        api(`/matters/${requestId}`),
        firmDirectory(),
      ]);
      const names = new Map(directory.map((f) => [f.id, f.name]));
      if (m.engagement)
        throw new LumniaError("This request already has an engaged firm.");
      const f =
        directory.find((d) => d.id === firm) ||
        directory.find((d) => norm(d.name) === norm(firm));
      if (!f) throw new LumniaError(`"${firm}" is not a firm Lumnia knows.`);
      const proposal = (m.proposals || []).find(
        (p) => p.firmId === f.id && p.rfpVersion === m.rfpVersion,
      );
      if (!proposal || !approved(m))
        throw new LumniaError(
          `${f.name} has no proposal for the current version of this request.`,
        );
      const review = await selectionReview(requestId);
      const mine = review.proposals.find((x) => x.proposalId === proposal.id);
      if (!mine)
        throw new LumniaError("Lumnia could not check this proposal. Try again.");
      if (mine.blocked.length)
        throw new LumniaError(
          `${f.name}'s proposal cannot be chosen yet: ${mine.blocked.join(" ")}`,
        );
      const missing = mine.exceptions.filter(
        (e) => !acceptedConditions.includes(e.id),
      );
      if (missing.length)
        throw new LumniaError(
          `The user has not accepted every condition of ${f.name}'s proposal. Ask about each, then pass their ids: ${missing.map((e) => `[${e.id}] ${e.text}`).join(" | ")}`,
        );
      const terms = String(requirements ?? review.terms).trim();
      if (terms.length < 10)
        throw new LumniaError("Give the engagement requirements for the firm.");
      const done = await api(`/matters/${requestId}/engagement-draft`, "POST", {
        proposalId: proposal.id,
        terms,
        acceptedExceptions: mine.exceptions.map((e) => e.id),
      });
      return requestView(done, names);
    },
  },
};

/**
 * The request as firms will read it, in Markdown, on top of the JSON. Claude
 * shows this verbatim so the user can review and edit it where the card
 * does not render.
 */
function headline(out) {
  if (!out || !out.steps || !out.title) return "";
  const track = out.steps
    .map((s, i) => (i + 1 === out.step ? `**[${s}]**` : s))
    .join(" → ");
  const lines = [
    `## ${out.title}`,
    `${track} · ${out.stage}`,
    `[Open in Lumnia](${out.openInLumnia})`,
  ];
  const r = out.request;
  if (r) {
    const list = (title, items, numbered) =>
      items?.length
        ? [
            `**${title}**`,
            ...items.map((x, i) => `${numbered ? `${i + 1}.` : "-"} ${x}`),
            "",
          ]
        : [];
    const unset = (v) => v || "_Not set_";
    const fees = { fixed: "Fixed fee", hourly: "Hourly", propose: "Firms propose" };
    lines.push(
      "",
      "### What firms will receive",
      `**Summary**  \n${r.summary}`,
      "",
      ...(r.businessContext ? [`**Business context**  \n${r.businessContext}`, ""] : []),
      ...list(
        "Scope",
        r.scope.length
          ? r.scope.map(
              (s) =>
                `${s.title}${s.phase ? ` (${s.phase})` : ""}${s.optional && !/optional/i.test(s.phase || "") ? " (optional)" : ""}`,
            )
          : r.deliverables,
        true,
      ),
      ...list("Out of scope", r.outOfScope),
      ...list("Assumptions", r.assumptions),
      "| | |",
      "|---|---|",
      `| Countries | ${unset(r.countries.join(", "))} |`,
      `| Expertise | ${unset(r.expertise.join(", "))} |`,
      `| Fees | ${fees[r.fees] || unset(r.fees)} |`,
      `| Budget shown to firms | ${unset(r.budget)} |`,
      `| Delivery | ${unset(r.delivery)} |`,
      `| Proposals due | ${unset(r.proposalsDue)} |`,
      `| Client named to firms | ${r.anonymous ? "No, anonymous" : "Yes"} |`,
      "",
      ...(r.preferences ? [`**Preferences**  \n${r.preferences}`, ""] : []),
    );
  }
  if (out.openQuestions?.length)
    lines.push(
      `**Lumnia has ${out.openQuestions.length} open question(s)**: ask them with the question tool.`,
    );
  if (out.detailQuestions?.length)
    lines.push(
      `**${out.detailQuestions.length} detail(s) firms price on are not set**: ask the detailQuestions with the question tool before the review.`,
    );
  if (out.firms?.length)
    lines.push(
      "**Firms**",
      ...out.firms.map((f) => `- ${f.firm}: ${f.status}`),
      "",
    );
  if (out.invitation && out.firms?.some((f) => f.current && !f.invited))
    lines.push(
      "### The invitation firms will receive",
      `**Subject:** ${out.invitation.subject}`,
      "",
      ...out.invitation.body.split("\n").map((l) => `> ${l}`),
      "",
      `_${out.invitation.note}_`,
      "",
    );
  if (out.engagementDraft) {
    const e = out.engagementDraft;
    lines.push(
      `### Engagement: ${e.firm}${e.fixedFee ? ` · ${e.fixedFee}` : ""}`,
      e.letter
        ? `The firm's draft engagement letter is in. [Review and confirm in Lumnia](${e.confirmInLumnia}).`
        : "Lumnia asked the firm for a draft engagement letter. Delivery has not started.",
      "",
      ...(e.conditionsAccepted
        ? [`You accepted ${e.conditionsAccepted} condition(s) of this proposal.`, ""]
        : []),
      ...(e.letter ? ["**Draft engagement letter**", ...e.letter.split("\n").map((l) => `> ${l}`), ""] : []),
    );
  }
  if (out.firmQuestions?.length)
    lines.push(
      "**Questions from firms**",
      ...out.firmQuestions.map(
        (q) =>
          `- ${q.firm}: ${q.question}${q.answer ? `  \n  Answered: ${q.answer}` : " _(waiting for your answer)_"}`,
      ),
      "",
    );
  lines.push(`**Next:** ${out.next}`, "", "---", "");
  return lines.join("\n");
}

/** The ranked firms in Markdown, for hosts that do not render the card. */
function matchReview(out) {
  if (!out?.firms?.length || !out.steps) return "";
  const track = out.steps
    .map((s, i) => (i + 1 === out.step ? `**[${s}]**` : s))
    .join(" → ");
  const lines = [
    `## Firms that fit: ${out.title}`,
    `${track} · Lumnia read ${out.firmsRead} firms`,
    `[Open in Lumnia](${out.openInLumnia})`,
    "",
    out.summary,
    "",
  ];
  for (const f of out.firms)
    lines.push(
      `### ${f.rank}. ${f.firm} · fit ${f.fit}${f.status ? ` · ${f.status}` : ""}`,
      f.why,
      "",
      ...(f.reasons || []).map((x) => `- ${x}`),
      ...(f.toConfirm?.length
        ? ["", "**To confirm**", ...f.toConfirm.map((x) => `- ${x}`)]
        : []),
      ...(f.askThem ? ["", `**Ask them:** ${f.askThem}`] : []),
      "",
    );
  lines.push(
    "_Fit scores are Lumnia's view, not a guarantee._",
    "",
    "---",
    "",
  );
  return lines.join("\n");
}

/** The proposals in Markdown, for hosts that do not render the card. */
function proposalsReview(out) {
  if (!out?.proposals?.length || !out.steps) return "";
  const track = out.steps
    .map((s, i) => (i + 1 === out.step ? `**[${s}]**` : s))
    .join(" → ");
  const lines = [
    `## Proposals: ${out.title}`,
    `${track} · ${out.stage}`,
    `[Open in Lumnia](${out.openInLumnia})`,
    "",
    ...(out.lumniaSummary ? [out.lumniaSummary, ""] : []),
    `| Firm | Fixed fee | Timing | Lumnia's score |`,
    "|---|---|---|---|",
    ...out.proposals.map(
      (p) =>
        `| ${p.firm}${p.lumniaPick ? " (Lumnia's pick)" : ""}${p.example ? " (example)" : ""} | ${p.fixedFee}${p.againstBudget ? `, ${p.againstBudget}` : ""} | ${p.timing} | ${p.lumniaScore ?? "Not scored"} |`,
    ),
    "",
  ];
  for (const p of out.proposals)
    lines.push(
      `### ${p.firm}`,
      ...(p.lumniaVerdict ? [p.lumniaVerdict, ""] : []),
      `**Approach:** ${p.approach}`,
      `**Team:** ${p.team}`,
      ...(p.exclusions ? [`**Excludes:** ${p.exclusions}`] : []),
      ...(p.blocked.length
        ? ["", "**Cannot be chosen yet**", ...p.blocked.map((x) => `- ${x}`)]
        : []),
      ...(p.conditions?.length
        ? ["", "**To accept if you choose it**", ...p.conditions.map((x) => `- ${x.text}`)]
        : []),
      "",
    );
  if (out.proposals.some((p) => p.example))
    lines.push("_Proposals marked example are illustrative, not real quotes._", "");
  if (out.stillWaitingFor?.length)
    lines.push(`Still waiting for: ${out.stillWaitingFor.join(", ")}.`, "");
  lines.push("_Scores are Lumnia's view, not a guarantee._", "", "---", "");
  return lines.join("\n");
}

// What each tool does to Lumnia, for the host's permission prompts.
//   read       changes nothing
//   write      adds or advances something, nothing is lost
//   overwrite  replaces what was saved before
// reachesFirms: the result is seen by people outside the workspace.
const TOOL_HINTS = {
  create_draft_request: { title: "Draft a legal request", kind: "write" },
  reply_to_draft: { title: "Answer Lumnia's questions", kind: "overwrite" },
  approve_request: { title: "Approve the request", kind: "write", idempotent: true },
  edit_request: { title: "Edit the request", kind: "overwrite", idempotent: true },
  list_requests: { title: "List requests", kind: "read", idempotent: true },
  spend_statistics: { title: "Legal spend", kind: "read", idempotent: true },
  get_request: { title: "Show a request", kind: "read", idempotent: true },
  // Ranking is worked out and kept with the request; nothing the user wrote changes.
  match_firms: { title: "Match firms", kind: "write", idempotent: true },
  shortlist_firms: { title: "Save the shortlist", kind: "overwrite", idempotent: true },
  edit_invitation: { title: "Edit the invitation", kind: "overwrite", idempotent: true },
  invite_firms: { title: "Invite firms", kind: "write", reachesFirms: true },
  mark_invited: { title: "Record sent invitations", kind: "write", reachesFirms: true },
  answer_firm_question: { title: "Answer a firm's question", kind: "write", reachesFirms: true },
  summarise_proposals: { title: "Compare proposals", kind: "write", idempotent: true },
  add_example_proposals: { title: "Add example proposals", kind: "write" },
  prepare_engagement: { title: "Take a firm forward", kind: "write", reachesFirms: true },
};

const reply = (id, result, error) =>
  ctx().send({
    jsonrpc: "2.0",
    id,
    ...(error ? { error } : { result }),
  });

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  if (method === "initialize") {
    const caps = params?.capabilities || {};
    if (!process.env.LUMNIA_CARD)
      ctx().showsCard = Boolean(
        caps.extensions?.[UI_EXTENSION] || caps.experimental?.[UI_EXTENSION],
      );
    return reply(id, {
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "lumnia", version: VERSION },
      instructions:
        "Lumnia drafts, refines and approves legal requests, saves firm shortlists, invites the shortlisted firms answers their questions, compares proposals and asks the chosen firm for its engagement letter, always after the user's say-so in chat. Emailing firms and confirming the engagement happen in Lumnia.",
    });
  }
  if (method === "ping") return reply(id, {});
  if (method === "resources/list")
    return reply(id, {
      resources: [
        {
          uri: CARD_URI,
          name: "Lumnia request card",
          description: "Where a Lumnia request stands, shown inline.",
          mimeType: "text/html;profile=mcp-app",
        },
      ],
    });
  if (method === "resources/read") {
    if (params?.uri !== CARD_URI)
      return reply(id, undefined, { code: -32602, message: "Unknown resource." });
    return reply(id, {
      contents: [
        {
          uri: CARD_URI,
          mimeType: "text/html;profile=mcp-app",
          text: CARD_HTML,
          _meta: { ui: { prefersBorder: true, csp: {} } },
        },
      ],
    });
  }
  if (method === "tools/list")
    return reply(id, {
      tools: Object.entries(tools).map(([name, t]) => ({
        name,
        ...(TOOL_HINTS[name]
          ? {
              title: TOOL_HINTS[name].title,
              annotations: {
                title: TOOL_HINTS[name].title,
                readOnlyHint: TOOL_HINTS[name].kind === "read",
                destructiveHint: TOOL_HINTS[name].kind === "overwrite",
                idempotentHint: Boolean(TOOL_HINTS[name].idempotent),
                openWorldHint: Boolean(TOOL_HINTS[name].reachesFirms),
              },
            }
          : {}),
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.card ? { _meta: cardMeta } : {}),
      })),
    });
  if (method === "tools/call") {
    const tool = tools[params?.name];
    if (!tool)
      return reply(id, undefined, { code: -32602, message: "Unknown tool." });
    try {
      // Long steps report progress when the host asked for it, which also
      // keeps the call alive while Lumnia works.
      const token = params._meta?.progressToken;
      let last = 0;
      const progress = (message, done, total) => {
        if (token === undefined) return;
        // Progress must keep rising, even when the count has not moved.
        last = done != null && done > last ? done : last + (total ? 0.01 : 1);
        ctx().send({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken: token,
            progress: last,
            ...(total ? { total } : {}),
            message,
          },
        });
      };
      const out = await tool.run(params.arguments || {}, progress);
      const isRequest = Boolean(
        (tool.card || tool.qa) && out && !Array.isArray(out),
      );
      // Question-and-answer steps never render the card; get_request does.
      const qaOnly = Boolean(tool.qa && ctx().showsCard);
      const isMatch = isRequest && out.view === "match";
      const isProposals = isRequest && out.view === "proposals";
      // One place to read the request or the ranked firms: the card where the
      // host shows it, otherwise the Markdown review that Claude prints.
      const onCard =
        isRequest &&
        !qaOnly &&
        ctx().showsCard &&
        Boolean(
          isMatch
            ? out.firms?.length
            : isProposals
              ? out.proposals?.length
              : out.request,
        );
      const review = onCard || qaOnly
        ? ""
        : isMatch
          ? matchReview(out)
          : isProposals
            ? proposalsReview(out)
            : headline(out);
      const note = qaOnly
        ? QA_NOTE
        : isRequest && out.method
          ? INVITE_NOTE
        : isMatch
          ? MATCH_NOTE : isProposals ? PROPOSALS_NOTE : CARD_NOTE;
      const shownToUser = onCard
        ? "card"
        : qaOnly
          ? "no card yet: call get_request once the questions are settled"
          : "nothing yet";
      const body = isRequest ? { shownToUser, ...out } : out;
      return reply(id, {
        content: [
          {
            type: "text",
            text:
              (onCard || qaOnly ? note : review) + JSON.stringify(body, null, 2),
          },
        ],
        // Some hosts read only structuredContent, so the review travels in it too.
        ...(isRequest
          ? { structuredContent: review ? { review, ...body } : body }
          : {}),
      });
    } catch (e) {
      return reply(id, {
        isError: true,
        content: [
          {
            type: "text",
            text:
              e instanceof LumniaError
                ? e.message
                : "Lumnia could not complete this.",
          },
        ],
      });
    }
  }
  reply(id, undefined, { code: -32601, message: "Method not found." });
}

/**
 * Handle one JSON-RPC message for a hosted connection. `context` is described
 * at `contexts` above; every message the server sends goes to context.send.
 */
export const handleMessage = (msg, context) =>
  contexts.run(context, () => handle(msg));
export const toolNames = Object.keys(tools);

const runAsScript = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(process.argv[1]) ===
        realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (runAsScript)
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    void handle(msg);
  });
