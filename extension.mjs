import { joinSession } from "@microsoft/copilot-sdk/extension";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const local = new URL("./settings.local.json", import.meta.url);
const config = existsSync(local) ? local : new URL("./settings.example.json", import.meta.url);
const settings = JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
const active = Object.hasOwn(settings.sessions, process.env.SESSION_ID) && (settings.alerts || settings.retry || settings.watchdog);
const supervisor = active ? await import("./supervisor.mjs") : null;
let handle;
const definitions = supervisor && settings.alerts ? [supervisor.alertTool(args => {
    if (!handle) throw new Error("告警路由未就绪");
    return handle(args);
})] : [];
const session = await joinSession({ tools: { definitions } });
const { DISPLAY, XDG_RUNTIME_DIR } = process.env;
if (settings.timestamps && process.platform === "linux" && DISPLAY && XDG_RUNTIME_DIR && session.workspacePath) {
    const dir = join(XDG_RUNTIME_DIR, `copilot-stamps-${DISPLAY.replace(/\W/g, "_")}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = join(dir, String(process.pid));
    writeFileSync(entry, session.workspacePath, { mode: 0o600 });
    const script = fileURLToPath(new URL("./overlay.py", import.meta.url));
    const helper = spawn("/usr/bin/flock", ["-F", join(dir, "display.lock"),
        "/usr/bin/python3", "-B", script, dir], { stdio: ["pipe", "ignore", "inherit"] });
    helper.on("error", error => console.error("Timestamp helper:", error));
    helper.on("exit", (code, signal) => {
        if (code !== 0 && signal !== "SIGTERM") console.error("Timestamp helper stopped:", code, signal);
    });
    process.on("exit", () => {
        helper.kill();
        rmSync(entry, { force: true });
    });
} else if (settings.timestamps) {
    console.error("Reply timestamps require a local X11 desktop and session workspace.");
}

if (supervisor && session.sessionId === process.env.SESSION_ID) handle = await supervisor.start(session, settings);
