const delays = [120, 300, 600];
const transient = new Set([408, 429, 500, 502, 503, 504]);

export function classify(data) {
    const reason = [data.errorCode, data.providerErrorCode, data.providerErrorType, data.message].join(" ");
    if (data.dlpBlock || /policy|cyber|content[_ -]?filter|safety|moderation|declined|refus|blocked|安全策略|拒绝/i.test(reason)) return "policy";
    if ([401, 403].includes(data.statusCode) || /quota|billing|credits?|budget|monthly limit|insufficient|payment|authentication|unauthorized|permission|额度|配额/i.test(reason)) return "manual";
    if (data.errorType !== "query" || /cancelled|canceled|aborted|user.stop/i.test(reason)) return "manual";
    if (transient.has(data.statusCode)) return data.statusCode === 429 ? "limited" : "temporary";
    if (!data.statusCode && /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT|network error|fetch failed|timed out)\b/i.test(reason)) return "temporary";
    return "manual";
}

// Retry only a failed, idle model call. Never replay a user prompt or tool call.
export function monitor(session, retry, report, clock = globalThis) {
    let timer, failure, attempts = 0, generation = 0;
    let unsafe = true, stopped = false;
    const seen = new Set();
    function cancel() {
        generation++;
        clock.clearTimeout(timer);
        timer = failure = undefined;
        attempts = 0;
    }
    function escalate(kind, id) {
        cancel();
        stopped = true;
        report(kind, id);
    }
    async function resume(ticket, token) {
        try {
            const queue = await session.rpc.queue.pendingItems();
            if (generation !== token) return;
            if (queue.items.length || queue.steeringMessages.length || queue.withdrawableTurnMessageId) {
                cancel();
                return;
            }
            timer = failure = undefined;
            attempts++;
            await session.rpc.sendMessages({ messages: [] });
        } catch (error) {
            console.error("Cannot safely resume failed turn:", error.message);
            if (generation === token) escalate("manual", ticket.id);
        }
    }
    session.on(event => {
        if (event.agentId || event.checkpoint) return;
        const { type, data, id } = event;
        if (type === "user.message" || type === "system.notification" && data.kind?.metadata?.peerMessage) {
            cancel();
            stopped = false;
            unsafe = type !== "user.message";
        } else if (["abort", "session.shutdown", "session.resume", "permission.requested", "user_input.requested"].includes(type)
                   || (failure && ["pending_messages.modified", "command.queued"].includes(type))) {
            cancel();
            stopped = true;
        } else if (type === "tool.execution_start") {
            unsafe = true;
            if (failure) cancel();
        } else if (type === "assistant.turn_start" || type === "assistant.message") {
            if (failure || data.phase === "final_answer") {
                cancel();
                unsafe = true;
            }
        } else if (type === "session.error") {
            if (seen.has(id)) return;
            seen.add(id);
            if (seen.size > 128) seen.delete(seen.values().next().value);
            const kind = classify(data);
            if (kind === "policy") {
                stopped = true;
                return escalate(kind, id);
            }
            if (/abort|cancel/i.test(data.message)) return cancel();
            if (failure || !retry || stopped || unsafe || kind === "manual" || attempts >= delays.length) {
                return escalate(kind, id);
            }
            const seconds = Math.max(delays[attempts], data.retryAfterSeconds ?? 0);
            if (!Number.isFinite(seconds) || seconds > 2147483) return escalate(kind, id);
            failure = { id, kind, seconds };
            timer = clock.setTimeout(() => escalate(kind, id), 30000);
        } else if (type === "session.idle") {
            if (data.aborted) {
                cancel();
                stopped = true;
            } else if (failure && !failure.scheduled) {
                const ticket = failure, token = generation;
                ticket.scheduled = true;
                clock.clearTimeout(timer);
                timer = clock.setTimeout(() => resume(ticket, token), ticket.seconds * 1000);
                console.error(`Temporary model error: retry ${attempts + 1}/3 in ${ticket.seconds}s`);
            }
        }
    });
    return cancel;
}
