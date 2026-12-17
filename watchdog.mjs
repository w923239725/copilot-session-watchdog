import { execFile } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const minute = 60000;
const monotonic = () => Number(process.hrtime.bigint() / 1000000n);
const progress = new Set([
    "assistant.message", "assistant.message_start", "assistant.message_delta",
    "assistant.reasoning_delta", "assistant.streaming_delta", "assistant.tool_call_delta",
    "assistant.server_tool_progress", "session.compaction_complete"
]);

export function watchActivity(session, settings, report, clock = globalThis, now = monotonic) {
    const silence = settings.silenceMinutes * minute;
    const toolSilence = settings.toolSilenceMinutes * minute;
    if (![silence, toolSilence].every(ms => Number.isFinite(ms) && ms >= minute)) {
        throw new Error("Watchdog timeouts must be at least one minute");
    }
    const tools = new Map();
    const waiting = new Set();
    let timer, turn, last, warned;

    function reset() {
        clock.clearTimeout(timer);
        timer = turn = undefined;
        tools.clear();
        waiting.clear();
    }
    function check() {
        timer = undefined;
        if (!turn || waiting.size) return;
        const time = now();
        let next = Infinity;
        for (const [id, tool] of tools) {
            if (tool.warned) continue;
            const remaining = tool.last + toolSilence - time;
            if (remaining <= 0) {
                tool.warned = true;
                report("toolSilent", `tool:${turn}:${id}:${tool.last}`);
            } else next = Math.min(next, remaining);
        }
        if (!tools.size && !warned) {
            next = last + silence - time;
            if (next <= 0) {
                warned = true;
                report("silent", `silent:${turn}:${last}`);
                return;
            }
        }
        if (Number.isFinite(next)) timer = clock.setTimeout(check, Math.min(next, 2147483647));
    }
    // Streaming tokens update only a timestamp. Recompute deadlines on timer expiry.
    function arm() {
        clock.clearTimeout(timer);
        check();
    }
    session.on(event => {
        if (event.checkpoint) return;
        const { type, data, id, agentId } = event;
        if (!agentId && ["session.idle", "session.error", "abort", "session.shutdown", "session.resume"].includes(type)) {
            reset();
            return;
        }
        if (!agentId && (type === "user.message" || type === "assistant.turn_start")) {
            turn ??= id;
            last = now();
            warned = false;
            if (!timer) arm();
            return;
        }
        if (!turn) return;
        if (type === "permission.requested" || type === "user_input.requested") {
            if (data.resolvedByHook) return;
            waiting.add(data.requestId);
            clock.clearTimeout(timer);
            timer = undefined;
            return;
        }
        if (type === "permission.completed" || type === "user_input.completed") {
            if (!waiting.delete(data.requestId) || waiting.size) return;
            last = now();
            warned = false;
            for (const tool of tools.values()) tool.last = last;
            arm();
            return;
        }
        if (agentId) return;
        if (type === "tool.execution_start") {
            tools.set(data.toolCallId, { last: now(), warned: false });
        } else if (type === "tool.execution_complete") {
            tools.delete(data.toolCallId);
        } else if (type === "tool.shell_output" || type === "tool.execution_progress") {
            const tool = tools.get(data.toolCallId);
            if (!tool) return;
            tool.last = now();
            const rearm = tool.warned;
            tool.warned = false;
            if (rearm) arm();
            return;
        } else if (!progress.has(type)) return;
        last = now();
        warned = false;
        if (!timer || type === "tool.execution_start" || type === "tool.execution_complete") arm();
    });
    return reset;
}

export function watchProcess(session, name, notify) {
    const runtime = process.env.XDG_RUNTIME_DIR;
    if (!runtime) {
        console.error("XDG_RUNTIME_DIR unavailable: independent heartbeat disabled");
        return;
    }
    const dir = join(runtime, "copilot-session-watchdog");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${process.pid}.json`);
    function heartbeat() {
        const temp = `${file}.tmp`;
        writeFileSync(temp, JSON.stringify({ id: session.sessionId, name, at: monotonic() }), {mode: 0o600});
        renameSync(temp, file);
    }
    heartbeat();
    const timer = setInterval(heartbeat, minute);
    const service = "copilot-session-watchdog.service";
    const guard = fileURLToPath(new URL("./guard.py", import.meta.url));
    // One transient user service survives a crashed extension; no login startup entry.
    execFile("/usr/bin/systemd-run", ["--user", "--quiet", "--collect", `--unit=${service}`,
        "--property=Restart=on-failure", "--property=RestartSec=5", "/usr/bin/python3", "-IS", guard, dir],
    { timeout: 10000 }, error => {
        if (!error) return;
        execFile("/usr/bin/systemctl", ["--user", "is-active", "--quiet", service], {timeout: 5000}, inactive => {
            if (inactive) {
                console.error("Watchdog guard unavailable:", error.message);
                notify(`${name}：独立心跳监控未能启动，会话静默检测仍在运行。`);
            }
        });
    });
    function close() {
        clearInterval(timer);
        rmSync(file, {force:true});
    }
    session.on("session.shutdown", ({data}) => {
        close();
        if (data.shutdownType === "error") notify(`${name}：会话异常关闭，请检查未完成的工作。`);
    });
    return close;
}
