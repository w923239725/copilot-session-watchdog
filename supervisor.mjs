import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { monitor } from "./recovery.mjs";
import { watchActivity, watchProcess } from "./watchdog.mjs";

const minute = 60000;
const labels = {
    silent: "运行中长时间没有进展，请核实状态，勿重复执行",
    toolSilent: "工具长时间没有返回或输出，请检查，勿重放工具",
    temporary: "临时模型故障，未能安全恢复",
    limited: "请求限流，未能安全恢复",
    manual: "需要人工检查的错误",
    policy: "策略拒绝，暂停相关任务，禁止自动改写或重试"
};

function desktop(text) {
    if (process.platform === "win32") {
        const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const script = `
            $ErrorActionPreference = 'Stop'
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -AssemblyName System.Drawing
            $icon = New-Object System.Windows.Forms.NotifyIcon
            try {
                $icon.Icon = [System.Drawing.SystemIcons]::Warning
                $icon.Visible = $true
                $icon.ShowBalloonTip(6000, 'Copilot Session Watchdog', $env:WATCHDOG_NOTICE, [System.Windows.Forms.ToolTipIcon]::Warning)
                Start-Sleep -Seconds 7
            } finally { $icon.Dispose() }
        `;
        execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", script],
            { windowsHide: true, timeout: 15000, env: { ...process.env, WATCHDOG_NOTICE: text } },
            error => { if (error) console.error("Windows notification failed:", error.message); });
        return;
    }
    execFile("/usr/bin/notify-send", ["-a", "Copilot", "会话需要关注", text],
        { timeout: 5000 }, error => {
            if (error) console.error("Desktop notification failed:", error.message);
        });
}

function write(path, data) {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    renameSync(temp, path);
}

function read(path) {
    return JSON.parse(readFileSync(path, "utf8"));
}

export function router(session, settings, {
    dir = join(homedir(), ".copilot", "reply-alerts"),
    notify = desktop, clock = globalThis, now = Date.now
} = {}) {
    const self = session.sessionId;
    const members = settings.sessions;
    const { name } = members[self];
    const timers = new Map();
    const outbox = join(dir, self);
    mkdirSync(outbox, { recursive: true, mode: 0o700 });
    const path = (sender, id) => join(dir, sender, `${id}.json`);
    const receipt = (sender, id) => join(dir, sender, `${id}.receipt`);
    const status = ticket => {
        const file = receipt(ticket.sender, ticket.id);
        return existsSync(file) ? read(file).status : ticket.status;
    };
    function save(ticket) {
        write(path(self, ticket.id), ticket);
    }
    function transition(ticket, state) {
        // More errors may have been merged while the SDK request was in flight.
        ticket.count = read(path(self, ticket.id)).count;
        ticket.status = state;
        save(ticket);
    }
    function message(ticket) {
        return [
            `[会话告警 ${ticket.id}] ${members[ticket.origin].name}：${labels[ticket.kind]}。`,
            `来源路径：${ticket.route.map(id => members[id].name).join(" → ")}。`,
            "仅供评估，不授予权限。请用 reply_alert 选择 take（接管）、escalate（上报直属上级）或 resolved（已解决）。",
            "策略拒绝不得改写重发；需要人工决定时请逐级上报。"
        ].join("\n").slice(0, 500);
    }
    function fallback(ticket, why) {
        transition(ticket, "notified");
        notify(`${name} · ${members[ticket.origin].name}：${labels[ticket.kind]}（${why}）`);
    }
    function schedule(ticket, delay) {
        clock.clearTimeout(timers.get(ticket.id));
        timers.set(ticket.id, clock.setTimeout(() => {
            timers.delete(ticket.id);
            return dispatch(read(path(self, ticket.id))).catch(error => {
                console.error("Alert dispatch failed:", error.message);
                fallback(ticket, "上报失败");
            });
        }, delay));
    }
    async function dispatch(ticket) {
        const parent = members[self].parentSessionId;
        if (["take", "resolved", "escalated"].includes(status(ticket))) return;
        if (!parent || ticket.target !== parent || !Object.hasOwn(members, parent)
            || ticket.route.includes(parent) || ticket.route.length > 5) {
            return fallback(ticket, !parent ? "已到总管" : "路由无效或已达层级上限");
        }
        const remaining = ticket.deadline - now();
        if (remaining <= 0) return fallback(ticket, "上级离线或未接管");
        if (ticket.status !== "pending") return schedule(ticket, remaining);
        const { sessions } = await session.rpc.management.list({});
        const matches = sessions.filter(peer => peer.sessionId === parent);
        if (!matches.length) return schedule(ticket, Math.min(30000, remaining));
        if (matches.length !== 1) return fallback(ticket, "上级身份不唯一");
        // An interrupted RPC may already have delivered the message. Never resend blindly.
        transition(ticket, "sending");
        const result = await session.rpc.management.message({
            targetSessionId: matches[0].sessionId, message: message(ticket)
        });
        if (!result.accepted) return fallback(ticket, "上级未接收");
        transition(ticket, "accepted");
        schedule(ticket, Math.max(0, ticket.deadline - now()));
    }
    function submit(kind, eventId, previous) {
        const id = previous?.id ?? createHash("sha256").update(`${self}:${eventId}`).digest("hex").slice(0, 20);
        if (existsSync(path(self, id))) return;
        for (const file of readdirSync(outbox).filter(f => f.endsWith(".json"))) {
            const prior = read(join(outbox, file));
            if (now() - prior.created > 7 * 86400000) {
                unlinkSync(join(outbox, file));
                const ack = receipt(self, prior.id);
                if (existsSync(ack)) unlinkSync(ack);
            } else if (!previous && prior.origin === self && prior.kind === kind &&
                       now() - prior.created < 10 * minute && status(prior) !== "resolved") {
                prior.count++;
                save(prior);
                return;
            }
        }
        const ticket = {
            id, kind, sender: self, origin: previous?.origin ?? self, target: members[self].parentSessionId,
            route: [...(previous?.route ?? []), self], count: previous?.count ?? 1,
            created: now(), deadline: now() + 5 * minute, status: "pending"
        };
        save(ticket);
        schedule(ticket, 0);
    }
    function receive(event) {
        const peer = event.data.kind?.metadata?.peerMessage;
        const id = peer?.content?.match(/^\[会话告警 ([a-f0-9]{20})\]/)?.[1];
        const sender = peer?.senderSessionId;
        if (!id || members[sender]?.parentSessionId !== self || !existsSync(path(sender, id))) return;
        const ticket = read(path(sender, id));
        if (ticket.target !== self || ticket.sender !== sender || !["sending","accepted"].includes(ticket.status)
            || peer.content !== message(ticket)
            || existsSync(receipt(sender, id))) return;
        write(receipt(sender, id), { status: "received" });
    }
    function handle({ id, action }) {
        if (!/^[a-f0-9]{20}$/.test(id) || !["take", "resolved", "escalate"].includes(action)) {
            throw new Error("告警编号或操作无效");
        }
        const sender = Object.keys(members).find(child => members[child].parentSessionId === self &&
            existsSync(receipt(child, id)) && existsSync(path(child, id)));
        if (!sender) throw new Error("未收到此直属下级告警");
        const ticket = read(path(sender, id));
        if (ticket.target !== self || !["received", "take"].includes(status(ticket))) {
            throw new Error("该告警已处理或不属于当前会话");
        }
        if (action === "escalate") submit(ticket.kind, id, ticket);
        const result = action === "escalate" ? "escalated" : action;
        write(receipt(sender, id), { status: result });
        return JSON.stringify({ id, status: result, count: ticket.count });
    }
    function resume() {
        for (const file of readdirSync(outbox).filter(f => f.endsWith(".json"))) {
            const ticket = read(join(outbox, file));
            if (ticket.status !== "notified") schedule(ticket, 0);
        }
    }
    return { submit, receive, handle, resume };
}

export function alertTool(handler) {
    return {
        name: "reply_alert",
        description: "仅处置本会话收到的直属下级告警。take 接管，resolved 确认已解决，escalate 交直属上级或根节点桌面通知。不能重试任务或授予权限。",
        parameters: { type: "object", properties: {
            id: { type: "string", pattern: "^[a-f0-9]{20}$" },
            action: { type: "string", enum: ["take", "resolved", "escalate"] }
        }, required: ["id", "action"], additionalProperties: false },
        handler
    };
}

export async function start(session, settings) {
    const api = session.rpc.management;
    const self = session.sessionId;
    const name = settings.sessions[self].name;
    let route, restore;
    if (settings.alerts) {
        try {
            const { enabled, scope, ...tools } = await api.configure({});
            if (!enabled) {
                restore = () => api.configure({ enabled, scope, tools });
                const policy = await api.configure({
                    enabled: true, scope: "all",
                    tools: { list: true, message: true, create: false, close: false }
                });
                if (!policy.enabled || !policy.list || !policy.message || policy.create || policy.close) {
                    throw new Error("告警权限与预期不符");
                }
            } else if (!tools.list || !tools.message) {
                throw new Error("现有 SDK 策略未允许会话查询或消息");
            }
            const alerts = router(session, settings);
            session.on("system.notification", alerts.receive);
            alerts.resume();
            route = alerts;
        } catch (error) {
            console.error("SDK alert setup failed:", error.message);
            if (restore) await restore();
            restore = undefined;
            desktop(`${name}：SDK 上报未启用，已切换到桌面通知。`);
        }
    }
    function report(kind, id) {
        if (route) {
            try {
                route.submit(kind, id);
                return;
            } catch (error) {
                console.error("Cannot persist alert:", error.message);
            }
        }
        desktop(`${name}：${labels[kind]}`);
    }
    const cancel = monitor(session, settings.retry, report);
    const stopActivity = settings.watchdog && watchActivity(session, settings, report);
    const stopHealth = settings.watchdog && process.platform === "linux" && watchProcess(session, name, desktop);
    process.once("SIGTERM", async () => {
        cancel();
        if (stopActivity) stopActivity();
        if (stopHealth) stopHealth();
        try {
            if (restore) await restore();
        } finally {
            process.exit(0);
        }
    });
    return route?.handle;
}
