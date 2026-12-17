import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitor } from "./recovery.mjs";
import { router } from "./supervisor.mjs";
import { watchActivity } from "./watchdog.mjs";

function timers() {
    const jobs = new Map();
    let time = 0;
    return {
        now: () => time,
        setTimeout(fn, delay) { jobs.set(fn, time + delay); return fn; },
        clearTimeout(fn) { jobs.delete(fn); },
        async advance(ms) {
            const end = time + ms;
            while (jobs.size) {
                const [fn, next] = [...jobs].sort((a, b) => a[1] - b[1])[0];
                if (next > end) break;
                jobs.delete(fn);
                time = next;
                await fn();
            }
            time = end;
        }
    };
}

function activity() {
    const clock = timers(), alerts = [];
    let listener;
    watchActivity({on: fn => {listener = fn;}}, {silenceMinutes:15,toolSilenceMinutes:15},
        kind => alerts.push(kind), clock, clock.now);
    const emit = (type, data = {}) => listener({type, data, id:`test:${clock.now()}`});
    const minutes = n => clock.advance(n * 60000);
    return {alerts, emit, minutes};
}

test("silence counts only busy time; streaming and recovery reset the deadline", async () => {
    const {alerts, emit, minutes} = activity();
    await minutes(60);
    emit("assistant.turn_start");
    await minutes(14);
    emit("assistant.message_delta");
    await minutes(14);
    assert.deepEqual(alerts, []);
    await minutes(1);
    await minutes(60);
    assert.deepEqual(alerts, ["silent"]);
    emit("assistant.reasoning_delta");
    await minutes(15);
    assert.deepEqual(alerts, ["silent", "silent"]);
    emit("session.idle");
    await minutes(60);
    assert.equal(alerts.length, 2);
});

test("one stuck parallel tool cannot hide behind output from another", async () => {
    const {alerts, emit, minutes} = activity();
    emit("user.message");
    emit("tool.execution_start", {toolCallId:"slow"});
    emit("tool.execution_start", {toolCallId:"busy"});
    await minutes(14);
    emit("tool.shell_output", {toolCallId:"busy"});
    await minutes(1);
    assert.deepEqual(alerts, ["toolSilent"]);
    emit("tool.execution_complete", {toolCallId:"slow"});
    emit("tool.execution_complete", {toolCallId:"busy"});
    await minutes(15);
    assert.deepEqual(alerts, ["toolSilent", "silent"]);
});

test("overlapping approvals suspend counting until both are answered; stopping disarms", async () => {
    const {alerts, emit, minutes} = activity();
    emit("user.message");
    emit("tool.execution_start", {toolCallId:"q"});
    emit("permission.requested", {requestId:"1"});
    emit("user_input.requested", {requestId:"2"});
    await minutes(30);
    emit("permission.completed", {requestId:"1"});
    await minutes(30);
    emit("user_input.completed", {requestId:"2"});
    await minutes(14);
    assert.deepEqual(alerts, []);
    await minutes(1);
    assert.deepEqual(alerts, ["toolSilent"]);
    for (const type of ["abort","session.idle","session.error","session.shutdown"]) {
        emit("assistant.turn_start");
        emit(type);
        await minutes(20);
    }
    assert.equal(alerts.length, 1);
});

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "alert-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = timers(), routes = {}, sent = [], notices = [];
    const sessions = {
        worker: { name: "Worker", parentSessionId: "manager" },
        manager: { name: "Manager", parentSessionId: "root" },
        root: { name: "Root", parentSessionId: null }
    };
    for (const sessionId of Object.keys(sessions)) {
        const management = {
            list: async () => ({ sessions: Object.keys(routes).map(sessionId => ({ sessionId })) }),
            message: async ({ targetSessionId, message }) => {
                sent.push([sessionId, targetSessionId, message.match(/[0-9a-f]{20}/)[0]]);
                const peerMessage = { senderSessionId: sessionId, content: message };
                routes[targetSessionId].receive({ data: { kind: { metadata: { peerMessage } } } });
                return { accepted: true };
            }
        };
        routes[sessionId] = router({ sessionId, rpc: { management } }, {sessions},
            { dir, clock, now: clock.now, notify: s => notices.push(s) });
    }
    return { clock, routes, sent, notices, sessions };
}

test("only direct parent can take and escalate; no second notification after resolution", async t => {
    const { routes, clock, sent, notices } = fixture(t);
    routes.worker.submit("policy", "one");
    routes.worker.submit("policy", "two");
    await clock.advance(0);
    const id = sent[0][2];
    assert.throws(() => routes.root.handle({ id, action: "take" }));
    assert.equal(JSON.parse(routes.manager.handle({ id, action: "take" })).count, 2);
    routes.manager.handle({id, action: "escalate"});
    await clock.advance(0);
    assert.deepEqual(sent, [["worker", "manager", id], ["manager", "root", id]]);
    routes.root.handle({id, action:"resolved"});
    await clock.advance(600000);
    assert.deepEqual(notices, []);
});

test("offline, unacknowledged and circular routes notify once", async t => {
    for (const scenario of ["offline", "unacknowledged", "cycle"]) {
        const { routes, clock, sent, notices, sessions } = fixture(t);
        if (scenario === "offline") delete routes.manager;
        if (scenario === "cycle") sessions.manager.parentSessionId = "worker";
        routes.worker.submit("temporary", "a");
        await clock.advance(0);
        if (scenario === "cycle") routes.manager.handle({id:sent[0][2], action:"escalate"});
        await clock.advance(300000);
        assert.equal(notices.length, 1);
        assert.equal(sent.length, scenario === "offline" ? 0 : 1);
    }
});

test("parent returns before timeout; root escalation notifies once without contacting a peer", async t => {
    const { routes, clock, sent, notices } = fixture(t);
    const manager = routes.manager;
    delete routes.manager;
    routes.worker.submit("policy", "incident");
    await clock.advance(80000);
    assert.equal(sent.length, 0);
    routes.manager = manager;
    await clock.advance(10000);
    const id = sent[0][2];
    routes.manager.handle({id, action:"escalate"});
    await clock.advance(0);
    routes.root.handle({id, action:"escalate"});
    await clock.advance(600000);
    assert.equal(sent.length, 2);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Root.*Worker.*策略拒绝/);
});

function recovery() {
    const clock = timers(), alerts = [], calls = [];
    let listener, sequence = 0;
    const rpc = {
        queue: { pendingItems: async () => ({items:[],steeringMessages:[]}) },
        sendMessages: async args => calls.push([clock.now(),args])
    };
    monitor({rpc, on: fn => { listener = fn; }}, true, kind => alerts.push(kind), clock);
    const emit = (type, data = {}) => listener({type, id:String(++sequence), data});
    emit("user.message");
    const fail = (data = {}) => {
        emit("session.error", {errorType:"query",statusCode:503, ...data});
        emit("session.idle");
    };
    return { emit, fail, clock, calls, alerts, rpc };
}

test("obeys provider delay, three retries at most, empty batches only", async () => {
    const {fail, clock, calls, alerts, emit} = recovery();
    for (const seconds of [150,300,600]) {
        fail({statusCode:429,retryAfterSeconds:150});
        await clock.advance(seconds*1000);
        emit("assistant.turn_start");
    }
    fail();
    await clock.advance(900000);
    assert.deepEqual(calls,[150000,450000,1050000].map(at => [at,{messages:[]}]));
    assert.deepEqual(alerts,["temporary"]);
});

test("never replay a refusal, quota error, cancelled or superseded request, or prior tool work", async () => {
    for (const reason of ["policy","quota","abort","user.message","tool.execution_start","queued"]) {
        const {emit,fail,clock,calls,alerts,rpc} = recovery();
        if (reason === "tool.execution_start") emit(reason);
        if (reason === "queued") rpc.queue.pendingItems = async () => ({items:[{}],steeringMessages:[]});
        fail(reason === "policy" ? {errorCode:"cyber_policy"} : reason === "quota" ? {statusCode:429,message:"quota exceeded"} : {});
        if (["abort","user.message"].includes(reason)) emit(reason);
        await clock.advance(1000000);
        assert.deepEqual(calls, []);
        if (reason === "policy") assert.deepEqual(alerts,["policy"]);
    }
});

test("manual input arriving during the async queue check cancels the pending retry", async () => {
    const {emit,fail,clock,calls,rpc} = recovery();
    rpc.queue.pendingItems = async () => {
        emit("user.message");
        return {items:[],steeringMessages:[]};
    };
    fail();
    await clock.advance(120000);
    assert.deepEqual(calls,[]);
});
