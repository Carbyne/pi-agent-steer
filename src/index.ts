/**
 * pi-agent-steer — fork of @agnishc/edb-agent-steer (MIT, Agnish Chakraborty).
 *
 * When the user submits a message while the agent is already running, a
 * compact inline prompt shows five single-key options:
 *
 *   s  steer          — deliver before the next LLM call (pi core steer queue)
 *   q  queue          — deliver after the agent fully finishes
 *   a  queue idle-only — deliver only when the agent is idle AND no
 *                        background jobs are running (pi-bg-jobs aware)
 *   d  discard        — throw the message away
 *   e  edit           — restore the text to the editor (also: Esc)
 *
 * Key difference vs upstream edb-agent-steer: q/a queueing is EXTENSION-owned.
 * Messages never enter pi's built-in steering/follow-up queue, so the core
 * "↳ Alt+Up to edit all queued messages" UI never appears — that binding is
 * broken on VSCode remote terminals on Windows. Recall queued text with
 * /unqueue instead (it lands back in the editor, editable).
 *
 * Compaction-safe: pi refuses sendUserMessage while compaction runs; during
 * compaction this extension never offers "steer" and never calls
 * sendUserMessage — everything is parked in the extension queue and drained
 * when the session settles.
 *
 * Ordering vs bg-jobs notices: waitidle deliveries hold for a grace window
 * ("agentSteer".jobDoneGrace, default 1s) after bg jobs drain. bg-jobs flips
 * its status event immediately on job completion but emits the actual
 * completion notice (job output) after a coalescing delay — without the hold,
 * queued prompts would jump ahead of the notice and the agent would answer
 * without ever having seen the job result. If the notice wakes the agent,
 * delivery additionally waits for the next settle.
 *
 * /steer <text> still uses pi's native steer (that is the point), with a
 * compaction fallback into the extension queue. Slash commands also expose the
 * queue choices directly: /queue <text> (deliver when the agent finishes) and
 * /idlequeue <text> (deliver only when the agent AND all background jobs are
 * idle) — both bypass the inline prompt, like /steer.
 *
 * Setting "agentSteer": { "promptWhenIdleWithBg": true } additionally shows
 * the same prompt when the AGENT IS IDLE BUT BACKGROUND JOBS ARE RUNNING
 * (normally such input starts a turn immediately). In that state s/q send now
 * and a holds delivery until the jobs drain.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SteerPromptComponent } from "./component.ts";
import type { QueuedMessage, SteerChoice } from "./types.ts";

const STATUS_KEY = "agent-steer";
const BG_STATUS_EVENT = "bg-jobs:status";
const BG_STATUS_REQUEST = "bg-jobs:status-request";

interface SteerCfg {
    /** Show the steer/queue prompt when the agent is idle but bg jobs run.
     *  ON by default — this is the whole point of the extension; disable
     *  with "agentSteer": { "promptWhenIdleWithBg": false }. */
    promptWhenIdleWithBg: boolean;
    /** Hold waitidle deliveries this long after bg jobs drain, so bg-jobs'
     *  own completion notice (coalesced ~coalesceMs after the status flip)
     *  reaches the agent FIRST. Same reasoning as ralph-loop's --job-grace. */
    jobDoneGraceMs: number;
    /** Hold the queue when a turn ends in an upstream/provider error instead
     *  of releasing one queued prompt per settle. ON by default; disable with
     *  "agentSteer": { "holdOnError": false }. */
    holdOnDegraded: boolean;
    /** First probe delay while degraded, and the base for the 2^n backoff. */
    holdRetryMs: number;
    /** Cap for the probe backoff while an outage persists. */
    holdRetryMaxMs: number;
}

/** Why the queue is being held, and when to probe again. */
interface DegradedState {
    active: boolean;
    /** Core said it will retry this turn itself (`agent_end.willRetry`). */
    willRetry: boolean;
    /** Short human reason shown in the status line. */
    reason: string;
    /** Next wall-clock at which a single probe delivery is allowed. */
    probeNextAt: number;
    /** Current probe cadence (doubles per hold, resets on a clean settle). */
    probeDelayMs: number;
}

function parseDur(v: unknown): number | undefined {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v * 1000);
    if (typeof v === "string") {
        const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
        if (m) {
            const n = Number(m[1]);
            const mul = ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const)[
                (m[2] ?? "s").toLowerCase() as "ms" | "s" | "m" | "h"
            ];
            return Math.floor(n * mul);
        }
    }
    return undefined;
}

function loadSteerSettings(cwd: string): SteerCfg {
    const cfg: SteerCfg = {
        promptWhenIdleWithBg: true,
        jobDoneGraceMs: 1000,
        holdOnDegraded: true,
        holdRetryMs: 3000,
        holdRetryMaxMs: 30000,
    };
    const read = (p: string): Record<string, unknown> => {
        try {
            return JSON.parse(readFileSync(p, "utf8"));
        } catch {
            return {};
        }
    };
    const merged = {
        ...read(join(getAgentDir(), "settings.json")),
        ...read(join(cwd, CONFIG_DIR_NAME, "settings.json")),
    };
    const s = (merged.agentSteer ?? {}) as Record<string, unknown>;
    if (typeof s.promptWhenIdleWithBg === "boolean") cfg.promptWhenIdleWithBg = s.promptWhenIdleWithBg;
    const grace = parseDur(s.jobDoneGrace);
    if (grace !== undefined) cfg.jobDoneGraceMs = grace;
    if (typeof s.holdOnError === "boolean") cfg.holdOnDegraded = s.holdOnError;
    const holdRetry = parseDur(s.holdRetry);
    if (holdRetry !== undefined && holdRetry > 0) cfg.holdRetryMs = holdRetry;
    const holdRetryMax = parseDur(s.holdRetryMax);
    if (holdRetryMax !== undefined && holdRetryMax > 0) cfg.holdRetryMaxMs = holdRetryMax;
    if (cfg.holdRetryMaxMs < cfg.holdRetryMs) cfg.holdRetryMaxMs = cfg.holdRetryMs;
    return cfg;
}

// ── Extension ──────────────────────────────────────────────────────────────────

export default function steerExtension(pi: ExtensionAPI): void {
    const queue: QueuedMessage[] = [];
    let bgRunning = 0;
    /** Wall-clock of the most recent >0→0 bg-job transition; 0 = none since
     *  startup. waitidle deliveries hold for cfg.jobDoneGraceMs after this so
     *  bg-jobs' coalesced completion notice lands before our message. */
    let lastBgDrainAt = 0;
    let compacting = false;
    let cfg: SteerCfg = {
        promptWhenIdleWithBg: true,
        jobDoneGraceMs: 1000,
        holdOnDegraded: true,
        holdRetryMs: 3000,
        holdRetryMaxMs: 30000,
    };
    let lastCtx: ExtensionContext | undefined;
    let flushTimer: NodeJS.Timeout | undefined;
    let sendFailures = 0;

    /** Outcome of the most recent `agent_end`. NOTE: `agent_settled` carries
     *  only `{ aborted }` (AgentSessionEvent in pi core), so the turn's
     *  `stopReason` and core's own retry verdict are observable ONLY on
     *  `agent_end` — which is why we stash them here and consult the stash in
     *  the settle handler. Without it an error-settle is indistinguishable
     *  from a clean one and the queue drips one item per failed turn.
     *  `willRetry` is core's verdict (_willRetryAfterAgentEnd: enabled &&
     *  _retryAttempt < maxRetries && _isRetryableError) — reusing it avoids
     *  re-implementing pi-ai's classifier, which also has to keep terminal
     *  errors (insufficient_quota, auth) failing fast. */
    const degraded: DegradedState = {
        active: false,
        willRetry: false,
        reason: "",
        probeNextAt: 0,
        probeDelayMs: 0,
    };

    /** Clean up hold state (called on a clean settle and on session start). */
    function clearDegraded(): void {
        degraded.active = false;
        degraded.willRetry = false;
        degraded.reason = "";
        degraded.probeNextAt = 0;
        degraded.probeDelayMs = 0;
    }

    const isCompactionError = (err: unknown): boolean => /compact/i.test(String(err));

    function updateStatus(): void {
        try {
            if (!lastCtx?.hasUI) return;
            if (queue.length === 0) {
                lastCtx.ui.setStatus(STATUS_KEY, undefined);
                return;
            }
            const waitIdle = queue.some((m) => m.mode === "waitidle" && bgRunning > 0);
            if (degraded.active) {
                const inMs = Math.max(0, degraded.probeNextAt - Date.now());
                lastCtx.ui.setStatus(
                    STATUS_KEY,
                    `⏳ holding ${queue.length} queued — upstream degraded (${degraded.reason}; ` +
                        `retrying in ${Math.ceil(inMs / 1000)}s) — /unqueue`
                );
                return;
            }
            lastCtx.ui.setStatus(
                STATUS_KEY,
                `⏳ ${queue.length} queued${waitIdle ? " (waiting for bg jobs)" : ""} — /unqueue`
            );
        } catch {
            /* stale ctx */
        }
    }

    function armFlush(delayMs = 400): void {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = setTimeout(() => {
            flushTimer = undefined;
            flushOnce();
        }, delayMs);
        flushTimer.unref();
    }

    /** Deliver the next deliverable queued message. One per idle transition. */
    function flushOnce(): void {
        if (queue.length === 0) {
            updateStatus();
            return;
        }
        if (!lastCtx) {
            if (queue.length > 0) armFlush(1500); // ctx may arrive on next event; watchdog
            return;
        }
        if (compacting) {
            armFlush(1000);
            return;
        }
        let ctxIdle = false;
        try {
            ctxIdle = lastCtx.isIdle();
        } catch {
            armFlush(1500); // stale ctx transient (switch/reload); keep trying
            return;
        }
        if (!ctxIdle) {
            // Normally agent_settled / status events re-arm us; this watchdog
            // only fires if those are missed (sparse-event harnesses, settle
            // swallowed by a session switch), so queued items can strand.
            armFlush(2000);
            return;
        }
        // ── Degraded-upstream hold (the 5xx-storm fix) ──────────────────────
        // During an outage every settle looked "clean enough to flush", so each
        // one released exactly ONE queued prompt into the dead service. To the
        // user the queue appeared to fire off item-by-item between turns that
        // ended in an error. Hold instead, and let a single probe through on an
        // exponentially backed-off cadence: bounded traffic during an outage,
        // and no permanently stranded input.
        if (cfg.holdOnDegraded && degraded.active) {
            const now = Date.now();
            if (now < degraded.probeNextAt) {
                updateStatus();
                armFlush(Math.max(200, Math.min(2000, degraded.probeNextAt - now)));
                return;
            }
            // This settle ends the hold for one delivery; the next agent_end
            // re-evaluates and re-arms with a doubled probe delay if it fails.
            degraded.probeDelayMs = Math.min(
                cfg.holdRetryMaxMs,
                (degraded.probeDelayMs || cfg.holdRetryMs) * 2
            );
            degraded.probeNextAt = now + degraded.probeDelayMs;
            degraded.active = false;
        }
        // Don't deliver while pi's own queue has pending messages — the send
        // would race them (and pi may reject); re-check shortly.
        if (typeof (lastCtx as any).hasPendingMessages === "function" && (lastCtx as any).hasPendingMessages()) {
            armFlush(600);
            return;
        }
        // waitidle items additionally require the post-drain grace window:
        // bg-jobs flips the status to running=0 IMMEDIATELY, but its actual
        // completion notice (carrying the job output the agent needs first)
        // fires ~coalesceMs later. Delivering before that lets the user's
        // prompt jump the notice — wrong order. If the notice wakes the agent
        // instead, isIdle() turns false and we wait for the next settle.
        const waitGrace = (): number => {
            if (!lastBgDrainAt) return 0;
            const remain = cfg.jobDoneGraceMs - (Date.now() - lastBgDrainAt);
            return remain > 0 ? remain : 0;
        };
        const idx = queue.findIndex((m) => {
            if (m.mode === "queue" || m.mode === "steer") return true;
            if (m.mode !== "waitidle" || bgRunning !== 0) return false;
            return waitGrace() === 0;
        });
        if (idx === -1) {
            updateStatus();
            // If the only blockers are waitidle items inside the grace window,
            // re-arm precisely for the remainder.
            const hasWaitIdle = queue.some((m) => m.mode === "waitidle" && bgRunning === 0);
            if (hasWaitIdle) armFlush(waitGrace() + 60);
            return;
        }
        const [msg] = queue.splice(idx, 1);
        // User input is NEVER lost: any send failure (sync throw or async
        // rejection — pi.sendUserMessage returns a Promise) re-queues the
        // item and retries with backoff. Silently dropping the message here
        // was the "prompts vanish while bg jobs run" bug: a coalesced
        // completion notice starting a turn between isIdle() and the send
        // makes the send reject.
        const requeue = (err: unknown): void => {
            queue.unshift(msg);
            if (isCompactionError(err)) compacting = true;
            sendFailures++;
            updateStatus();
            if (sendFailures === 3 || sendFailures % 15 === 0) {
                try {
                    lastCtx?.ui.notify(
                        `agent-steer: ${queue.length} message(s) still queued, delivery blocked (${sendFailures} attempts: ${String(err).slice(0, 120)})`,
                        "warning"
                    );
                } catch {
                    /* stale ctx */
                }
            }
            armFlush(isCompactionError(err) ? 1000 : 1500);
        };
        try {
            // Idle delivery triggers a fresh turn — and crucially never enters
            // pi's queue widget (no "Follow-up:" line, no Alt+Up hint).
            const p = pi.sendUserMessage(msg.text) as unknown as Promise<void> | void;
            if (p && typeof p.then === "function") {
                p.then(
                    () => {
                        sendFailures = 0;
                        if (queue.length > 0) armFlush(800);
                    },
                    (err) => requeue(err)
                );
                return;
            }
        } catch (err) {
            requeue(err);
            return;
        }
        sendFailures = 0;
        updateStatus();
        if (queue.length > 0) armFlush(800);
    }

    /** Hand off armed steer items to core, just-in-time at a tool boundary.
     *  Core consumes the steering queue after the current turn's tool calls,
     *  before the next LLM call — we fire on every tool_result/turn_end, so
     *  the insert lands in time; until that instant the item is OURS and
     *  fully recallable via /unqueue. Any rejection re-queues for the next
     *  boundary; compaction demotes to plain queue delivery at settle. */
    function flushSteer(): void {
        if (queue.length === 0) return;
        let handed = false;
        for (let i = 0; i < queue.length; ) {
            if (queue[i].mode !== "steer") { i++; continue; }
            const [msg] = queue.splice(i, 1);
            handed = true;
            const requeue = (err: unknown): void => {
                if (isCompactionError(err)) {
                    compacting = true;
                    queue.unshift({ text: msg.text, mode: "queue", queuedAt: msg.queuedAt });
                    armFlush(1000);
                } else {
                    queue.unshift(msg);
                    armFlush(300); // retry at next boundary / watchdog
                }
                updateStatus();
            };
            try {
                const p = pi.sendUserMessage(msg.text, { deliverAs: "steer" }) as unknown as Promise<void> | void;
                if (p && typeof (p as Promise<void>).then === "function") {
                    (p as Promise<void>).then(undefined, (err) => requeue(err));
                }
            } catch (err) {
                requeue(err);
            }
        }
        if (handed) updateStatus();
    }

    /** Park a message in the extension queue and arm delivery. */
    function enqueue(text: string, mode: QueuedMessage["mode"], ctx: ExtensionContext): void {
        queue.push({ text, mode, queuedAt: Date.now() });
        updateStatus();
        armFlush(300);
        ctx.ui.notify(
            mode === "waitidle"
                ? `⏳ Queued until FULLY idle (agent + ${bgRunning} bg job(s) clear) — /unqueue to edit`
                : mode === "steer"
                  ? "⚡ Steer armed — handed to the agent at the next tool boundary (/unqueue to recall)"
                  : "⏳ Queued — delivered when the agent finishes (/unqueue to edit)",
            "info"
        );
    }

    // ── bg-jobs awareness ─────────────────────────────────────────────────────
    try {
        pi.events.on(BG_STATUS_EVENT, (s: unknown) => {
            const status = s as { running?: number } | undefined;
            const prev = bgRunning;
            bgRunning = typeof status?.running === "number" ? status.running : 0;
            if (bgRunning > 0) lastBgDrainAt = 0; // new job → grace clock resets on next drain
            else if (prev > 0) lastBgDrainAt = Date.now(); // >0→0: start the grace window
            updateStatus();
            if (bgRunning === 0 && queue.some((m) => m.mode === "waitidle")) armFlush(cfg.jobDoneGraceMs + 120);
        });
    } catch {
        /* event bus unavailable */
    }

    // ── lifecycle events ──────────────────────────────────────────────────────
    pi.on("session_start", async (_event, ctx) => {
        lastCtx = ctx;
        compacting = false;
        lastBgDrainAt = 0;
        clearDegraded();
        cfg = loadSteerSettings(ctx.cwd);
        // Fresh snapshot in case jobs finished while we weren't listening.
        try {
            pi.events.emit(BG_STATUS_REQUEST, undefined);
        } catch {
            /* ignore */
        }
        if (queue.length > 0) updateStatus();
    });

    pi.on("agent_start", async (_event, ctx) => {
        lastCtx = ctx;
    });

    // The ONLY event carrying the turn's outcome: { messages, willRetry }.
    // It fires before agent_settled for the same run, so the settle handler
    // below always sees this run's verdict.
    pi.on("agent_end", async (event) => {
        const ev = event as unknown as { willRetry?: boolean; messages?: unknown[] };
        let stopReason: string | undefined;
        let errorMessage: string | undefined;
        const msgs = Array.isArray(ev.messages) ? ev.messages : [];
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i] as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
            if (m && m.role === "assistant") {
                stopReason = m.stopReason;
                errorMessage = m.errorMessage;
                break;
            }
        }
        const willRetry = !!ev.willRetry;
        // "aborted" is the user pressing Ctrl+C — the queue must NOT be held
        // for that. Only a model/provider error is degradation.
        const errored = stopReason === "error";
        if (cfg.holdOnDegraded && (willRetry || errored)) {
            const detail = (errorMessage || "").split("\n")[0].trim().slice(0, 90);
            degraded.active = true;
            degraded.willRetry = willRetry;
            degraded.reason = willRetry
                ? `retrying: ${detail || "transient upstream error"}`
                : `upstream error: ${detail || "unknown"}`;
            if (!degraded.probeNextAt || degraded.probeNextAt <= Date.now()) {
                degraded.probeDelayMs = degraded.probeDelayMs || cfg.holdRetryMs;
                degraded.probeNextAt = Date.now() + degraded.probeDelayMs;
            }
        } else {
            clearDegraded();
        }
    });

    pi.on("agent_settled", async (_event, ctx) => {
        lastCtx = ctx;
        // No stopReason on this event (it carries only { aborted }) — the hold
        // decision lives in flushOnce and is keyed off the agent_end stash.
        // An aborted turn arrives here already cleared by agent_end (its
        // stopReason is "aborted", not "error"), so Ctrl+C never strands input.
        // Steer items never consumed at a boundary (agent stopped outright)
        // deliver as NORMAL sends here via flushOnce (steer included in its
        // predicate) — re-steering at idle makes no sense. flushOnce itself
        // enforces the degraded hold; paint it immediately so the user sees WHY
        // nothing is arriving instead of waiting for the first watchdog tick.
        if (queue.length > 0) {
            if (degraded.active) updateStatus();
            armFlush(degraded.active ? 1000 : 250);
        }
    });

    // Tool boundaries: the last-moment for a steer to still be consumed
    // before the next LLM call — hand off armed items exactly here, never
    // earlier, so /unqueue can recall them for as long as possible.
    pi.on("tool_result", async () => {
        flushSteer();
    });
    pi.on("turn_end", async () => {
        flushSteer();
    });

    pi.on("session_before_compact", async () => {
        compacting = true;
        return undefined;
    });
    pi.on("session_compact", async () => {
        compacting = false;
        if (queue.length > 0) armFlush(250);
    });
    pi.on("session_compact_failed", async () => {
        compacting = false;
        if (queue.length > 0) armFlush(250);
    });

    // ── Input interceptor ─────────────────────────────────────────────────────
    pi.on("input", async (event, ctx) => {
        // Only intercept typed messages, not extension-injected ones.
        if (event.source !== "interactive") return { action: "continue" };

        // Don't intercept empty input — Esc in the editor fires input with
        // event.text === "" and we must not block that.
        if (!event.text?.trim()) return { action: "continue" };

        lastCtx = ctx;

        // Agent idle and not compacting — normally pass through (no prompt).
        // Opt-in exception: prompt anyway when background jobs are running,
        // so you can choose "hold until the jobs drain" instead of starting
        // a turn that competes with them.
        const agentIdle = ctx.isIdle();
        if (agentIdle && !compacting && !(cfg.promptWhenIdleWithBg && bgRunning > 0)) {
            return { action: "continue" };
        }

        // No interactive UI (print / JSON mode) — pass through.
        if (!ctx.hasUI) return { action: "continue" };

        const idleWithBg = agentIdle && !compacting;

        // Show the single-keypress prompt (steer stays selectable: while
        // compacting it is internally downgraded to queue, never an error).
        const choice = await ctx.ui.custom<SteerChoice>(
            (_tui, theme, _kb, done) =>
                new SteerPromptComponent(event.text, theme, done, { compacting, bgRunning, idleWithBg }),
        );

        // edit / Esc / unexpected null → restore text to editor, do nothing else.
        if (!choice || choice === "edit") {
            ctx.ui.setEditorText(event.text);
            return { action: "handled" };
        }

        if (choice === "discard") {
            ctx.ui.notify("Message discarded", "info");
            return { action: "handled" };
        }

        if (idleWithBg) {
            // No turn is running: s/q start one immediately (bg jobs keep
            // running alongside); a holds delivery until agent AND jobs idle.
            if (choice === "waitidle") {
                enqueue(event.text, "waitidle", ctx);
                return { action: "handled" };
            }
            try {
                pi.sendUserMessage(event.text);
                ctx.ui.notify("◀ Sent — agent started; background jobs still running", "info");
            } catch (err) {
                if (isCompactionError(err)) {
                    compacting = true;
                    enqueue(event.text, "queue", ctx);
                } else {
                    ctx.ui.notify(`agent-steer: send failed: ${String(err)}`, "error");
                }
            }
            return { action: "handled" };
        }

        if (choice === "interrupt" && !compacting) {
            // Interrupt & send: park the message in OUR never-lose queue
            // FIRST, then abort the run. The aborted response keeps its
            // streamed partial in context (verified end-to-end), the abort
            // settles → agent_settled arms the flush → normal send starts
            // the next turn with the model still aware of what it was mid-
            // saying. Tools executing at abort time die mid-flight — same
            // semantics as Ctrl+C.
            enqueue(event.text, "queue", ctx);
            try {
                ctx.abort();
            } catch {
                /* not running — no-op; flush delivers anyway */
            }
            ctx.ui.notify("✂ Interrupted — response stopped; message will start the next turn", "info");
            return { action: "handled" };
        }

        if (choice === "steer" && !compacting) {
            // Held in OUR queue until the next tool boundary (flushSteer via
            // tool_result/turn_end) — recallable with /unqueue meanwhile.
            enqueue(event.text, "steer", ctx);
            return { action: "handled" };
        }

        // Extension-owned queue (queue, waitidle, or steer-during-compaction).
        queue.push({
            text: event.text,
            mode: choice === "waitidle" ? "waitidle" : "queue",
            queuedAt: Date.now(),
        });
        updateStatus();
        ctx.ui.notify(
            choice === "waitidle"
                ? "⏳ Queued until fully idle (no agent turn, no background jobs) — /unqueue to edit"
                : compacting && choice === "steer"
                  ? "⏳ Compacting — steer downgraded to queue; delivered when settled (/unqueue to edit)"
                  : "⏳ Queued — delivered when the agent finishes (/unqueue to edit)",
            "info"
        );
        armFlush(600);
        return { action: "handled" };
    });

    // ── /unqueue — the Alt+Up replacement ─────────────────────────────────────
    pi.registerCommand("unqueue", {
        description:
            "agent-steer: pull all extension-queued messages back into the editor (works where Alt+Up doesn't)",
        handler: async (_args, ctx) => {
            lastCtx = ctx;
            if (queue.length === 0) {
                ctx.ui.notify("agent-steer: nothing queued", "info");
                return;
            }
            const text = queue.map((m) => m.text).join("\n\n");
            const n = queue.length;
            queue.length = 0;
            updateStatus();
            ctx.ui.setEditorText(text);
            ctx.ui.notify(`↩ Restored ${n} queued message(s) to the editor`, "info");
        },
    });

    // ── /interrupt — explicit abort-and-send, bypasses the prompt ─────────────
    pi.registerCommand("interrupt", {
        description:
            "agent-steer: abort the current response (its streamed partial stays in context) and send <text> as the next turn. Usage: /interrupt <text>",
        handler: async (args, ctx) => {
            lastCtx = ctx;
            const content = args?.trim();
            if (!content) {
                ctx.ui.notify("/interrupt <text> — abort current response & send as the next turn", "info");
                return;
            }
            if (ctx.isIdle() && !compacting) {
                // Nothing to interrupt — plain send.
                try {
                    pi.sendUserMessage(content);
                    return;
                } catch {
                    /* fall through to queue */
                }
            }
            enqueue(content, "queue", ctx);
            if (!compacting) {
                try {
                    ctx.abort();
                } catch {
                    /* no-op */
                }
                ctx.ui.notify("✂ Interrupted — message queued for the next turn", "info");
            } else {
                ctx.ui.notify("⏳ Compacting — queued (no abort attempted)", "info");
            }
        },
    });

    // ── /steer slash command — explicit steer, bypasses the prompt ────────────
    pi.registerCommand("steer", {
        description: "Steer a message directly into the running agent turn. Usage: /steer <text>",
        handler: async (args, ctx) => {
            lastCtx = ctx;
            const content = args?.trim();
            if (!content) {
                ctx.ui.notify("/steer <text>  — steer text before the next LLM call", "info");
                return;
            }
            const running = !ctx.isIdle();
            if (running && !compacting) {
                enqueue(content, "steer", ctx);
                return;
            }
            if (running || compacting) {
                enqueue(content, "queue", ctx);
                return;
            }
            pi.sendUserMessage(content);
            ctx.ui.notify("◀ Steered — triggering response", "info");
        },
    });

    // ── /queue and /idlequeue — explicit queueing, bypasses the prompt ───────
    pi.registerCommand("queue", {
        description:
            "agent-steer: queue a message for after the agent finishes (extension-owned queue, no Alt+Up widget). Usage: /queue <text>",
        handler: async (args, ctx) => {
            lastCtx = ctx;
            const content = args?.trim();
            if (!content) {
                ctx.ui.notify("/queue <text>  — deliver after the agent fully finishes", "info");
                return;
            }
            enqueue(content, "queue", ctx);
        },
    });

    pi.registerCommand("idlequeue", {
        description:
            "agent-steer: queue a message until FULLY idle — no agent turn AND no background jobs running. Usage: /idlequeue <text>",
        handler: async (args, ctx) => {
            lastCtx = ctx;
            const content = args?.trim();
            if (!content) {
                ctx.ui.notify("/idlequeue <text>  — deliver only when the agent and all bg jobs are idle", "info");
                return;
            }
            enqueue(content, "waitidle", ctx);
        },
    });
}
