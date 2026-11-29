# pi-agent-steer

Fork of [`@agnishc/edb-agent-steer`](https://github.com/agnishcc/pi-extention-monorepo/tree/main/packages/edb-agent-steer) (MIT, © Agnish Chakraborty), rewritten for Carbyne's environment.

When you submit a message while the agent is already running, a compact inline prompt shows five single-key options:

```
↵ "your message here"  (agent busy · 2 bg job(s))

s steer   q queue   a queue when fully idle   i interrupt & send   d discard   e edit
```

| Key | Action | Behaviour |
| --- | --- | --- |
| `s` | steer | Handed to pi's native steer at the next tool boundary — held in our queue until then, so `/unqueue` can recall it |
| `q` | queue | Delivers after the agent fully finishes |
| `a` | queue when **fully** idle | Delivers only when the agent is idle **and** no background jobs are running — and holds a short grace window (`"agentSteer".jobDoneGrace`, default 1s) after the last job drains so pi-bg-jobs' own completion notice (with the job output) reaches the agent **first**; if that notice wakes the agent, delivery waits for the turn to settle too |
| `i` | interrupt & send | Aborts the in-flight response via `ctx.abort()` and sends your message as the next turn — the aborted partial stays in context (the model still sees what it was mid-saying, verified by random-codeword recall); tools executing at abort time die mid-flight (same as Ctrl+C); during compaction degrades to `q` |
| `d` | discard | Throws the message away |
| `e` / Esc | edit | Restores the text to the editor |

When the agent is **idle**, messages pass through normally — no prompt appears —
**unless** disabled via `"agentSteer": { "promptWhenIdleWithBg": false }` in
`settings.json` (it is ON by default): submitting while background jobs are still running
shows the same prompt, relabeled
for the situation — `s` **send now**, `a` **hold until bg idle**, `d` discard, `e` edit. The
`a` choice parks the message in the extension queue and delivers only when the agent *and*
all jobs are idle.

## Why fork

1. **No Alt+Up dependency.** The stock flow routes queued messages through pi's built-in queue, which renders
   `↳ Alt+Up to edit all queued messages` — and Alt+Up is unusable in VSCode remote terminals on Windows
   (the arrow portion is swallowed). This fork keeps its **own** queue for `q`/`a`: messages never enter pi's
   queue widget at all, so the hint never appears. To get queued text back for editing:

   ```
   /unqueue    — pull all extension-queued messages back into the editor
   ```

   A status line (`⏳ N queued — /unqueue`) shows while anything is pending, including
   `(waiting for bg jobs)` when `a`-items are held by running background jobs.

2. **Notice-correct ordering with bg-jobs.** The `bg-jobs:status` event fires the
   moment job counts change, but bg-jobs' completion *notice* (job output included) is
   coalesced ~400 ms behind it. Delivering on the raw status flip would let your queued
   prompt jump ahead of the agent seeing the job result — so waitidle items hold for
   `jobDoneGrace` after the drain, exactly like `pi-ralph-loop`'s `--job-grace`.

3. **Compaction-safe.** pi rejects `sendUserMessage` while compaction is in progress
   (`Cannot submit a prompt while compaction is in progress`). The original extension could surface that
   as an extension error. This fork tracks `session_before_compact` / `session_compact` /
   `session_compact_failed`, parks everything in the extension queue during compaction, and drains it
   when the session settles. `/steer` during compaction degrades gracefully to queueing.

4. **Degradation-aware hold (no drip during outages).** pi's `agent_settled` event carries only
   `{ aborted }` — the turn's `stopReason` and core's own retry verdict are available **only** on
   `agent_end` (`{ messages, willRetry }`). Without them, every error-settle looked like a clean
   idle transition and released exactly ONE queued message into the dead upstream: during a 5xx /
   DNS / gateway-restart storm the queue appeared to fire off item-by-item between turns that had
   silently failed. The queue is now **held** while the upstream is degraded — the status line says
   so (`⏳ holding 3 queued — upstream degraded (retrying: 503 …); retrying in 4s`) — and a single
   probe is let through on a backed-off cadence so input can never strand. A user abort
   (`stopReason: "aborted"`) is not degradation and drains normally.

   ```jsonc
   "agentSteer": {
     "holdOnError": true,    // false → old per-settle flush behaviour
     "holdRetry": "3s",      // first probe delay (doubles per hold)
     "holdRetryMax": "30s"   // cap on the probe cadence during a long outage
   }
   ```

## Commands

- `/interrupt <text>` — abort the current response and send `<text>` as the next turn (partial kept in context; degrades to queueing during compaction)
- `/steer <text>` — explicit steer, bypasses the prompt. Held in the extension queue until the
  last safe moment (tool boundary) — fully recallable with `/unqueue` until handed to core;
  falls back to normal queueing if compaction intervenes
- `/queue <text>` — queue for delivery after the agent fully finishes (extension-owned; no Alt+Up widget)
- `/idlequeue <text>` — queue until **fully** idle: agent finished *and* zero background jobs running
- `/unqueue` — restore queued messages to the editor (the Alt+Up replacement)

## Install

```bash
pi install git:github.com/Carbyne/pi-agent-steer
```

Or in `~/.pi/agent/settings.json` under `packages`:

```json
"git:github.com/Carbyne/pi-agent-steer"
```

## Requirements

- [pi](https://github.com/badlogic/pi-mono) ≥ 0.84
- **Optional: [pi-bg-jobs](https://github.com/Carbyne/pi-bg-jobs)** — the `a` key, `/idlequeue`, and `promptWhenIdleWithBg` learn about running background jobs via the `bg-jobs:status` event bus. Without it there are no jobs to wait for, so `a` behaves like `q` and the idle-with-bg prompt never fires. pi-subagent background runs are visible here too (they adopt themselves as bg-jobs).

## License

MIT — original implementation © Agnish Chakraborty (`@agnishc/edb-agent-steer`), fork changes © Carbyne.
