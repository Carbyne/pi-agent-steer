/**
 * Regression tests for the "queued prompts drip out during an upstream outage"
 * bug (report Bug 1c).
 *
 * Root cause: `agent_settled` carries ONLY `{ aborted }` in pi core, so the
 * old handler could not tell an error-settle from a clean one and released one
 * queued message per failed turn. The fix stashes the turn outcome from
 * `agent_end` (`{ messages, willRetry }`) and holds the queue while degraded,
 * letting a single probe through on a backed-off cadence so input can never
 * strand.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/hold-on-degraded.mts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Isolate from the developer's real ~/.pi/agent/settings.json: loadSteerSettings
// merges <agentDir>/settings.json with <cwd>/.pi/settings.json.
const isolatedAgentDir = mkdtempSync(join(tmpdir(), "steer-agent-"));
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;

const steerExtension = (await import("../src/index.ts")).default;

interface Sent {
    text: string;
    at: number;
    deliverAs?: string;
}

interface Harness {
    sent: Sent[];
    statuses: (string | undefined)[];
    notifies: string[];
    idle: (v: boolean) => void;
    start: () => Promise<void>;
    agentEnd: (ev: unknown) => Promise<void>;
    settled: (ev?: unknown) => Promise<void>;
    queue: (text: string) => Promise<void>;
}

function harness(agentSteer: Record<string, unknown> = {}): Harness {
    const cwd = mkdtempSync(join(tmpdir(), "steer-cwd-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ agentSteer }), "utf8");

    const handlers = new Map<string, Array<(e: any, c: any) => any>>();
    const commands = new Map<string, { handler: (args: string, ctx: any) => any }>();
    const sent: Sent[] = [];
    const statuses: (string | undefined)[] = [];
    const notifies: string[] = [];
    let isIdle = false;

    const pi = {
        on(ev: string, h: (e: any, c: any) => any) {
            handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
            return () => undefined;
        },
        registerCommand(name: string, def: { handler: (args: string, ctx: any) => any }) {
            commands.set(name, def);
        },
        sendUserMessage(text: string, opts?: { deliverAs?: string }) {
            sent.push({ text, at: Date.now(), deliverAs: opts?.deliverAs });
            return Promise.resolve();
        },
        events: { emit: () => undefined, on: () => () => undefined },
    };

    const ctx = {
        cwd,
        hasUI: true,
        isIdle: () => isIdle,
        ui: {
            setStatus: (k: string, v: string | undefined) => statuses.push(v),
            notify: (msg: string) => notifies.push(String(msg)),
            custom: async () => undefined,
        },
    };

    steerExtension(pi as any);

    const fire = async (ev: string, event: unknown = {}) => {
        for (const h of handlers.get(ev) ?? []) await h(event, ctx);
    };

    return {
        sent,
        statuses,
        notifies,
        idle: (v) => {
            isIdle = v;
        },
        start: () => fire("session_start"),
        agentEnd: (ev) => fire("agent_end", ev),
        settled: (ev = {}) => fire("agent_settled", ev),
        queue: async (text) => {
            await commands.get("queue")!.handler(text, ctx);
        },
    };
}

const errorTurn = (msg = "503 <!doctype html><title>Service unavailable</title>") => ({
    willRetry: true,
    messages: [{ role: "user", content: "hi" }, { role: "assistant", stopReason: "error", errorMessage: msg }],
});
const terminalErrorTurn = (msg = "502 status code (no body)") => ({
    willRetry: false,
    messages: [{ role: "assistant", stopReason: "error", errorMessage: msg }],
});
const cleanTurn = () => ({ willRetry: false, messages: [{ role: "assistant", stopReason: "stop" }] });
const abortedTurn = () => ({ willRetry: false, messages: [{ role: "assistant", stopReason: "aborted" }] });

async function wait(ms: number) {
    await new Promise((r) => setTimeout(r, ms));
}

/** Poll until true (false on timeout). */
async function until(cond: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (cond()) return true;
        await wait(stepMs);
    }
    return cond();
}

test("error-settles during an outage do not drip the queue; a clean settle drains it", async () => {
    const h = harness({ holdRetry: "400ms", holdRetryMax: "400ms" });
    await h.start();
    h.idle(true);

    for (const t of ["one", "two", "three"]) await h.queue(t);
    // /queue arms a 300ms flush; get into the outage before anything flows.
    h.idle(false);
    await h.agentEnd(errorTurn());
    await h.settled();
    h.idle(true);
    await h.settled(); // agent_settled re-arms flushOnce, which must HOLD

    await wait(250);
    assert.equal(h.sent.length, 0, `queue must be held while core is retrying, sent ${h.sent.length}`);
    assert.ok(
        h.statuses.some((s) => s?.includes("holding") && s.includes("upstream degraded")),
        `expected a holding status line, got ${JSON.stringify(h.statuses.filter(Boolean).slice(-1))}`
    );

    // Exactly one probe is allowed through per backoff window — not one per settle.
    assert.ok(await until(() => h.sent.length === 1, 2000), `probe never fired (sent ${h.sent.length})`);
    await h.agentEnd(errorTurn());
    await h.settled();
    await h.agentEnd(errorTurn());
    await h.settled();
    await wait(120);
    assert.equal(h.sent.length, 1, "settles during a hold must not release extra items");

    // Recovery: a clean settle drains the remainder.
    await h.agentEnd(cleanTurn());
    await h.settled();
    assert.ok(await until(() => h.sent.length === 3, 4000), `queue did not drain after recovery (${h.sent.length}/3)`);
    assert.deepEqual(
        h.sent.map((s) => s.text),
        ["one", "two", "three"],
        "delivery order must be FIFO"
    );
});

test("terminal error (retry ladder exhausted) holds instead of releasing one per settle", async () => {
    const h = harness({ holdRetry: "300ms", holdRetryMax: "300ms" });
    await h.start();
    h.idle(true);
    await h.queue("a");
    await h.queue("b");
    h.idle(false);
    await h.agentEnd(terminalErrorTurn());
    await h.settled();
    h.idle(true);
    for (let i = 0; i < 4; i++) await h.settled(); // storm of duplicate settles
    await wait(100);
    assert.equal(h.sent.length, 0, "no delivery while the outage is fresh");
    assert.ok(await until(() => h.sent.length >= 1, 1500), "must probe eventually");
    const afterProbe = h.sent.length;
    await wait(100);
    assert.equal(h.sent.length, afterProbe, "settles must not add deliveries beyond the probe cadence");
});

test("a user abort is NOT degradation — the queue drains normally", async () => {
    const h = harness();
    await h.start();
    h.idle(true);
    await h.queue("after-ctrl-c");
    h.idle(false);
    await h.agentEnd(abortedTurn());
    await h.settled();
    h.idle(true);
    await h.settled();
    assert.ok(await until(() => h.sent.length === 1, 1500), "aborted turn must not hold the queue");
});

test('"agentSteer": { "holdOnError": false } restores the old per-settle flush', async () => {
    const h = harness({ holdOnError: false });
    await h.start();
    h.idle(true);
    await h.queue("drip");
    h.idle(false);
    await h.agentEnd(terminalErrorTurn());
    await h.settled();
    h.idle(true);
    await h.settled();
    assert.ok(await until(() => h.sent.length === 1, 1500), "holdOnError:false must disable the hold");
});

test("the hold never strands input: probes keep firing through a long outage", async () => {
    const h = harness({ holdRetry: "150ms", holdRetryMax: "200ms" });
    await h.start();
    h.idle(true);
    await h.queue("eventually");
    h.idle(false);
    await h.agentEnd(errorTurn());
    await h.settled();
    h.idle(true);
    assert.ok(
        await until(() => h.sent.length === 1, 3000),
        "a single queued item must be delivered by a probe even without a clean settle"
    );
});
