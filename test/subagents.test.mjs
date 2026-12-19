import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText + "\nexport { SubagentManager, TaskTree, loadAgents, resolveAgent, SUBAGENT_PREAMBLE, parseFrontmatter, formatResult, agentListLabel, transcriptText, buildSnapshot, isSafeSessionId };\n";
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
};
async function until(predicate) {
    for (let n = 0; n < 100; n++) {
        if (predicate()) return;
        await delay(2);
    }
    assert.fail("condition did not become true");
}

// No Pi installation, API keys, model calls, or persistent user files are needed.
// Stub the public Pi API, while executing the actual plugin classes/functions.
async function fixture(t, options = {}) {
    const root = mkdtempSync(join(tmpdir(), "pi-subagents-test-"));
    writeFileSync(join(root, "subagents.json"), JSON.stringify({ maxConcurrent: options.maxConcurrent ?? 2, ...options.config }));
    const sessions = new Map();
    const children = [];
    const behaviors = [];
    const startedGates = [];
    const parentEntries = [];
    const durable = [];
    const wakeups = [];
    const hooks = [];
    const rootHandlers = new Map();
    const tools = [];
    const commands = new Map();
    const stopTimers = [];
    let sendsFail = false;
    let nextFile = 0;
    class Session {
        constructor(file) {
            this.file = file;
            this.messages = [];
            this.entries = [];
            this.id = `child-${nextFile}`;
            mkdirSync(dirname(file), { recursive: true });
            this.header = { type: "session", version: 3, id: this.id, timestamp: new Date().toISOString() };
            if (!options.deferSessionFile) this.flush();
            sessions.set(file, this);
        }
        flush() {
            if (!existsSync(this.file)) writeFileSync(this.file, [this.header, ...this.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
        }
        getSessionFile() { return this.file; }
        getSessionId() { return this.id; }
        getBranch() { return this.entries; }
        appendCustomEntry(customType, data) {
            const entry = { type: "custom", id: `entry-${this.entries.length + 1}`, parentId: this.entries.at(-1)?.id ?? null, customType, data };
            this.entries.push(entry);
            if (existsSync(this.file)) appendFileSync(this.file, JSON.stringify(entry) + "\n");
        }
        static inMemory(_cwd, _options, entries) {
            const header = entries.find((entry) => entry.type === "session");
            const items = entries.filter((entry) => entry.type !== "session");
            let branch = items;
            if (items.length > 0 && items.every((entry) => typeof entry.id === "string")) {
                branch = [];
                const byId = new Map(items.map((entry) => [entry.id, entry]));
                const seen = new Set();
                let current = items.at(-1);
                while (current && !seen.has(current.id)) {
                    seen.add(current.id);
                    branch.unshift(current);
                    current = byId.get(current.parentId);
                }
            }
            return {
                getHeader: () => header,
                getBranch: () => branch,
                getLeafEntry: () => items.at(-1),
                getEntry: (id) => items.find((entry) => entry.id === id),
            };
        }
        static create(_cwd, dir) { return new Session(join(dir, `${++nextFile}.jsonl`)); }
        static open(file) { return sessions.get(file); }
    }
    const ctx = {
        cwd: root,
        hasUI: false,
        isProjectTrusted: () => options.trusted ?? false,
        model: { provider: "test", id: "model" },
        thinkingLevel: "high",
        sessionManager: {
            getSessionId: () => "parent",
            getSessionFile: () => join(root, "parent.jsonl"),
            getBranch: () => parentEntries,
        },
        modelRegistry: {
            find: (provider, id) => options.unavailableModels?.includes(`${provider}/${id}`) ? undefined : ({ provider, id }),
            getRegisteredProviderIds: () => [],
        },
        ui: { setWidget() {}, notify() {} },
    };
    writeFileSync(ctx.sessionManager.getSessionFile(), "");
    const pi = {
        on: (name, handler) => { hooks.push(name); rootHandlers.set(name, handler); },
        registerTool: (tool) => tools.push(tool),
        registerCommand(name, command) { commands.set(name, command); },
        sendMessage(message, sendOptions) {
            if (sendsFail) throw new Error("send failed");
            if (sendOptions.triggerTurn === false) durable.push(message);
            else wakeups.push(message);
        },
    };
    const fakePi = {
        getAgentDir: () => root,
        parseSessionEntries: (content) => content.trim().split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }),
        SessionManager: Session,
        SettingsManager: { create: (_cwd, _agentDir, settingsOptions) => ({ settingsOptions }) },
        createCodemodeExtension: () => () => {},
        createMcpExtension: () => () => {},
        createToolSearchExtension: () => () => {},
        DefaultResourceLoader: class {
            constructor(options) { this.options = options; this.tools = []; this.hooks = new Map(); }
            getExtensions() { return this.loaded; }
            async reload() {
                const extension = { tools: new Map(), commands: new Map() };
                const api = {
                    ...pi,
                    on: (name, handler) => this.hooks.set(name, handler),
                    registerTool: (tool) => { this.tools.push(tool); extension.tools.set(tool.name, { definition: tool }); },
                    registerCommand(name, command) { extension.commands.set(name, command); },
                    sendMessage: (message, sendOptions) => {
                        this.child.reports.push(message);
                        this.child.sessionManager.entries.push({ type: "custom_message", ...message });
                        if (sendOptions.triggerTurn) this.child.backgroundTurns++;
                    },
                };
                for (const input of this.options.extensionFactories ?? []) input.factory?.(api);
                const discovered = { path: "installed-subagents", commands: new Map([["subagents", {}]]), tools: new Map(tools.map((tool) => [tool.name, { definition: { ...tool, description: "An older plugin description" } }])) };
                const web = { path: "web-tools", tools: new Map(["web_search", "fetch", "codemode"].map((name) => [name, { definition: { name } }])) };
                this.loaded = this.options.extensionsOverride?.({ extensions: [discovered, web, extension], errors: options.extensionLoadError ? [{ path: "broken-extension", error: options.extensionLoadError }] : [], runtime: {} });
            }
        },
        ModelRuntime: { create: async () => ({}) },
        createAgentSession: async ({ sessionManager, model, thinkingLevel, resourceLoader, tools: selectedTools }) => {
            const behavior = behaviors.shift() ?? {};
            for (const gate of [behavior.gate, behavior.creationGate, behavior.bindGate, behavior.setterGate]) if (gate) startedGates.push(gate);
            const listeners = new Set();
            const abortController = new AbortController();
            const child = {
                agent: { signal: abortController.signal },
                messages: sessionManager.messages,
                model,
                thinkingLevel,
                sessionManager,
                resourceOptions: resourceLoader.options,
                selectedTools,
                reports: [],
                backgroundTurns: 0,
                turns: 0,
                shutdownCount: 0,
                extensionRunner: { emit: async (event) => {
                    if (event.type === "session_shutdown") child.shutdownCount++;
                    return resourceLoader.hooks.get(event.type)?.(event, child.ctx);
                } },
                async sendCustomMessage(message, sendOptions) {
                    if (behavior.failReports) throw new Error("report send failed");
                    this.reports.push(message);
                    this.sessionManager.entries.push({ type: "custom_message", ...message });
                    if (sendOptions.triggerTurn) this.backgroundTurns++;
                },
                callTool: async (name, params, signal) => {
                    const tool = resourceLoader.tools.find((item) => item.name === name);
                    assert.ok(tool, `missing child tool: ${name}`);
                    return tool.execute("child-call", params, signal ?? child.agent.signal, undefined, child.ctx);
                },
                getAllTools: () => (resourceLoader.loaded?.extensions ?? []).flatMap((extension) => [...extension.tools.values()].map((tool) => tool.definition)),
                getToolDefinition: (name) => (resourceLoader.loaded?.extensions ?? []).flatMap((extension) => [...extension.tools.values()]).find((tool) => tool.definition.name === name)?.definition,
                subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
                bindExtensions: async (bindings) => {
                    await resourceLoader.hooks.get("session_start")?.({ type: "session_start" }, child.ctx);
                    if (behavior.extensionError) {
                        for (let n = 0; n < 2; n++) bindings.onError?.({ extensionPath: "runtime-extension", error: behavior.extensionError });
                    }
                    if (behavior.bindGate) await behavior.bindGate.promise;
                },
                dispose() { this.disposed = true; },
                abort() { this.aborted = true; abortController.abort(); },
                async setModel(next) { this.model = next; },
                setThinkingLevel(next) { this.thinkingLevel = next; },
                async steer(text) { this.steered = text; },
                emitMessage(type, message) {
                    for (const listener of listeners) listener({ type, message });
                },
                async prompt(text) {
                    sessionManager.flush();
                    this.promptText = text;
                    this.turns++;
                    this.messages.push({ role: "user", content: text });
                    if (behavior.run) await behavior.run(this, text);
                    if (behavior.gate) await behavior.gate.promise;
                    if (behavior.throw) throw new Error(behavior.throw);
                    if (behavior.noResponse) return;
                    if (behavior.compact) this.messages.length = 0;
                    const message = {
                        role: "assistant",
                        stopReason: behavior.stopReason ?? "stop",
                        errorMessage: behavior.error,
                        content: [{ type: "text", text: typeof behavior.text === "function" ? behavior.text(this) : behavior.text ?? "answer" }],
                    };
                    this.messages.push(message);
                    for (const listener of listeners) listener({ type: "message_end", message });
                },
            };
            child.ctx = { ...ctx, sessionManager, model, thinkingLevel, ui: { setWidget() {}, notify() {} } };
            resourceLoader.child = child;
            children.push(child);
            if (behavior.creationGate) await behavior.creationGate.promise;
            return { session: child };
        },
    };
    for (const name of ["AssistantMessageComponent", "BashExecutionComponent", "BranchSummaryMessageComponent", "CompactionSummaryMessageComponent", "CustomMessageComponent", "ToolExecutionComponent", "UserMessageComponent"]) fakePi[name] = class {};
    fakePi.getMarkdownTheme = () => ({});
    const fakeTui = { matchesKey: () => false, truncateToWidth: (x) => x, visibleWidth: (x) => x.length };
    for (const name of ["Box", "Container", "Spacer", "Text"]) fakeTui[name] = class {};
    const type = Object.fromEntries(["Object", "String", "Array", "Optional"].map((name) => [name, (...args) => ({ type: name, args })]));
    const reportDirs = [];
    const modules = {
        "node:fs": {
            ...await import("node:fs"),
            mkdtempSync(prefix) {
                const dir = mkdtempSync(prefix);
                reportDirs.push(dir);
                return dir;
            },
            writeFileSync(...args) {
                if (options.failReportWrite) throw new Error("disk full");
                return writeFileSync(...args);
            },
        },
        "@earendil-works/pi-coding-agent": fakePi,
        "@earendil-works/pi-ai": { StringEnum: (values) => values },
        "@earendil-works/pi-tui": fakeTui,
        typebox: { Type: type },
    };
    const context = vm.createContext({
        console,
        Buffer,
        setInterval,
        clearInterval,
        setTimeout(callback, ms) {
            if (ms === 5000) {
                const timer = { callback, unref() {} };
                stopTimers.push(timer);
                return timer;
            }
            return setTimeout(callback, ms);
        },
        clearTimeout(timer) { if (!stopTimers.includes(timer)) clearTimeout(timer); },
    });
    const module = new vm.SourceTextModule(js, {
        context,
        identifier: new URL("../index.ts", import.meta.url).href,
        initializeImportMeta(meta) { meta.url = new URL("../index.ts", import.meta.url).href; },
    });
    await module.link(async (specifier) => {
        const exports = modules[specifier] ?? await import(specifier);
        return new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        }, { context });
    });
    await module.evaluate();
    module.namespace.default(pi);
    const manager = new module.namespace.SubagentManager(pi);
    manager.setContext(ctx);
    t.after(async () => {
        for (const gate of startedGates) gate.resolve();
        for (const behavior of behaviors) { behavior.gate?.resolve(); behavior.creationGate?.resolve(); behavior.bindGate?.resolve(); }
        manager.shutdown();
        await rootHandlers.get("session_shutdown")?.();
        await manager.settled();
        for (const dir of reportDirs) rmSync(dir, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    });
    return {
        root, manager, ctx, children, behaviors, durable, wakeups, hooks, tools, commands, stopTimers, reportDirs,
        exports: module.namespace,
        failSends() { sendsFail = true; },
        clearQueue() { wakeups.length = 0; },
        boundary() {
            for (const message of durable.splice(0)) {
                parentEntries.push({ type: "custom_message", ...message });
            }
        },
        parentEntries,
        start(tasks) { return manager.start(ctx, "shared context", tasks); },
    };
}

test("tool schemas/descriptions match the expected contract; only the original two hooks", async (t) => {
    const contract = source.slice(source.indexOf("const TASK_DESCRIPTION"), source.indexOf("function parseList"));
    assert.equal(createHash("sha256").update(contract).digest("hex"), "dea0dda84f1dfc2e9ec072aa460c8bc3b4d24dd5cf1758736f3e008eb9ee790e");
    const f = await fixture(t);
    assert.deepEqual(f.hooks, ["session_start", "session_shutdown"]);
    assert.deepEqual(f.tools.map((tool) => tool.name), ["task", "wait", "agent"]);
});

test("wait after handoff returns no duplicate, even if the wake-up was cleared", async (t) => {
    const f = await fixture(t);
    const task = f.tools.find((tool) => tool.name === "task");
    const wait = f.tools.find((tool) => tool.name === "wait");
    await task.execute("task-call", { context: "shared", tasks: [{ task: "report" }] }, undefined, undefined, f.ctx);
    await until(() => f.durable.length === 1);
    assert.equal(f.wakeups.length, 1);
    f.clearQueue(); // Mirrors Pi's clearQueue: follow-ups go, context-only messages remain.
    const waiting = await wait.execute("wait-call", {}, undefined, undefined, f.ctx);
    assert.equal(waiting.content[0].text, "Subagent reports are queued for automatic delivery.");
    f.boundary();
    assert.equal(f.parentEntries.length, 1);
    assert.match(f.parentEntries[0].content, /answer/);
    const done = await wait.execute("next-wait", {}, undefined, undefined, f.ctx);
    assert.equal(done.content[0].text, "No running subagents.");
});

test("persisted reports are acknowledged and are not returned twice", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "report" }]);
    await until(() => record.finished);
    await delay(80);
    f.boundary();
    assert.equal(await f.manager.wait(), undefined);
    assert.equal(f.parentEntries.length, 1);
});

test("synchronous send failure leaves the result recoverable", async (t) => {
    const f = await fixture(t);
    f.failSends();
    const [record] = await f.start([{ task: "report" }]);
    await until(() => record.finished);
    await delay(80);
    assert.equal((await f.manager.wait()).text, "answer");
});

test("a completed report does not wait for an unrelated running child", async (t) => {
    const f = await fixture(t);
    const gate = deferred();
    f.behaviors.push({ gate }, { text: "fast answer" });
    const records = await f.start([{ task: "slow" }, { task: "fast" }]);
    await until(() => records[1].finished);
    await delay(80);
    assert.equal(records[0].finished, false);
    assert.match(f.durable[0].content, /fast answer/);
    gate.resolve();
    await until(() => records[0].finished);
});

test("separate runs of the same child have distinct delivery acknowledgements", async (t) => {
    const f = await fixture(t);
    const [first] = await f.start([{ task: "first" }]);
    await until(() => first.finished);
    await delay(80);
    f.boundary();
    const firstId = f.parentEntries[0].details.deliveryId;
    const second = await f.manager.resume(f.ctx, first.id, "second");
    await until(() => second.finished);
    await delay(80);
    assert.notEqual(f.durable[0].details.deliveryId, firstId);
    f.boundary();
    assert.equal(await f.manager.wait(), undefined);
});

test("wait takes an available result past an earlier automatic handoff", async (t) => {
    const f = await fixture(t);
    const gate = deferred();
    f.behaviors.push({ text: "already queued" }, { gate, text: "available to wait" });
    const [, second] = await f.start([{ task: "first" }, { task: "second" }]);
    await until(() => f.durable.length === 1);
    gate.resolve();
    await until(() => second.finished);
    assert.equal((await f.manager.wait()).text, "available to wait");
    await delay(80);
    assert.equal(f.durable.length, 1);
    assert.match(f.durable[0].content, /already queued/);
});

for (const waiting of [false, true]) {
    test(`a steer preserves the first reply before the final result (${waiting ? "wait" : "automatic"})`, async (t) => {
        const first = deferred();
        const followUp = deferred();
        t.after(() => first.resolve());
        const f = await fixture(t);
        f.behaviors.push({ gate: followUp, text: "verified reply", async run(child) {
            await first.promise;
            const emitReply = (stopReason, text) => child.emitMessage("message_end", {
                role: "assistant", stopReason, content: [{ type: "text", text }],
            });
            emitReply("error", "failed request, not a report");
            emitReply("stop", "first reply");
            child.emitMessage("message_start", { role: "user", content: child.steered });
            child.emitMessage("message_start", { role: "user", content: "another queued message" });
        } });
        const [record] = await f.start([{ task: "answer, then verify" }]);
        await until(() => f.children[0]?.promptText);
        assert.equal((await f.manager.message(f.ctx, record.id, "please verify")).kind, "steered");
        const pending = waiting ? f.manager.wait() : undefined;
        first.resolve();
        if (!waiting) await until(() => f.durable.length === 1);
        const initial = waiting ? await pending : f.durable[0].details;
        assert.equal(initial.id, record.id);
        assert.equal(initial.status, "running");
        assert.equal(initial.text, "first reply");
        assert.equal(record.finished, false);
        assert.equal(record.finalized, undefined);
        if (!waiting) {
            assert.equal(f.durable[0].content, f.exports.formatResult(initial));
            f.boundary();
        }

        const finalReport = f.manager.wait();
        followUp.resolve();
        const final = await finalReport;
        assert.equal(final.id, initial.id);
        assert.notEqual(final.deliveryId, initial.deliveryId);
        assert.equal(final.status, "completed");
        assert.equal(final.text, "verified reply");
        assert.equal(await f.manager.wait(), undefined);
        assert.equal(f.durable.length, 0);
    });
}

test("more waiters than results all settle, without duplicate deliveries", async (t) => {
    const f = await fixture(t);
    const gate = deferred();
    f.behaviors.push({ gate });
    const [record] = await f.start([{ task: "one result" }]);
    await until(() => f.children.length === 1);
    const first = f.manager.wait();
    const second = f.manager.wait();
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.id, record.id);
    assert.equal(b, undefined);
    assert.equal(f.durable.length, 0);
});

test("aborting wait does not consume another waiter's result", async (t) => {
    const f = await fixture(t);
    const gate = deferred();
    f.behaviors.push({ gate });
    await f.start([{ task: "one result" }]);
    const controller = new AbortController();
    const cancelled = f.manager.wait(controller.signal);
    controller.abort();
    await assert.rejects(cancelled, /aborted/);
    const next = f.manager.wait();
    gate.resolve();
    assert.equal((await next).text, "answer");
});

test("stopped child cannot resume or release its slot before cleanup finishes", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    f.behaviors.push({ gate });
    const [record] = await f.start([{ task: "slow cleanup" }]);
    await until(() => f.children[0]?.promptText);
    f.manager.stop(record.id);
    await assert.rejects(f.manager.resume(f.ctx, record.id, "too early"), /still running or stopping/);
    f.stopTimers[0].callback(); // Simulate the stop timeout, without sleeping five seconds.
    assert.equal(record.finished, false);
    await assert.rejects(f.manager.resume(f.ctx, record.id, "still too early"), /still running or stopping/);
    const [queued] = await f.start([{ task: "must wait for its slot" }]);
    await delay(10);
    assert.equal(f.children.length, 1);
    assert.equal((await f.manager.wait()).status, "stopped");
    gate.resolve();
    await until(() => queued.finished);
    assert.equal(f.children.length, 2);
    assert.equal(record.finished, true);
});

for (const stopReason of ["error", "aborted", "length"]) {
    test(`resumed ${stopReason} cannot recycle a previous successful answer`, async (t) => {
        const f = await fixture(t);
        f.behaviors.push({ text: "old answer" });
        const [first] = await f.start([{ task: "first" }]);
        await until(() => first.finished);
        await f.manager.wait();
        f.behaviors.push({ text: "", stopReason, error: "new failure" });
        const second = await f.manager.resume(f.ctx, first.id, "failing follow-up");
        await until(() => second.finished);
        const result = await f.manager.wait();
        assert.equal(result.status, stopReason === "aborted" ? "stopped" : "failed");
        assert.equal(result.text, "");
        assert.equal(result.error, "new failure");
    });
}

const deliveryNote = "[Subagents may make mistakes, miss requirements, or misreport results. When in doubt, spot-check the relevant claims or outcomes rather than redoing the task.]";

test("automatic delivery previews both ends and saves only the full reply privately in /tmp", async (t) => {
    const f = await fixture(t);
    const head = "开".repeat(4800);
    const tail = "尾".repeat(3200);
    const text = head + "m".repeat(8001) + tail;
    f.behaviors.push({ text });
    await f.start([{ task: "report" }]);
    await until(() => f.durable.length === 1);
    const { content, details } = f.durable[0];
    assert.equal(details.status, "completed");
    assert.equal(details.text, text);
    assert.match(content, /<output truncated="true" totalChars="16001">/);
    assert.ok(content.includes(head + "\n[preview truncated: 8001 characters omitted]\n" + tail));
    const file = details.fullResultFile;
    assert.match(file, /^\/tmp\/pi-subagents-[^/]+\/result\.md$/);
    assert.ok(content.includes(`<full-result>${file}</full-result>`));
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8"), text);
    assert.equal(content, f.exports.formatResult(details) + "\n" + deliveryNote);
    assert.equal(f.reportDirs.length, 1);
});

test("inline replies at the limit, disabled previews and invalid limits create no files", async (t) => {
    for (const [config, size] of [[{}, 16000], [{ maxResultChars: -1 }, 20000], [{ maxResultChars: 0 }, 16000]]) {
        const f = await fixture(t, { config });
        const text = "x".repeat(size);
        f.behaviors.push({ text });
        await f.start([{ task: "report" }]);
        const result = await f.manager.wait();
        assert.ok(f.exports.formatResult(result).includes(`<output>\n${text}\n</output>`));
        assert.equal(f.reportDirs.length, 0);
    }
});

test("wait uses the configured preview limit without splitting surrogate pairs", async (t) => {
    const f = await fixture(t, { config: { maxResultChars: 10 } });
    const text = "start😀middle😀end";
    f.behaviors.push({ text });
    const tool = (name) => f.tools.find((entry) => entry.name === name);
    await tool("task").execute("task", { context: "shared", tasks: [{ task: "report" }] }, undefined, undefined, f.ctx);
    const result = await tool("wait").execute("wait", {}, undefined, undefined, f.ctx);
    assert.match(result.content[0].text, /start\n\[preview truncated: 10 characters omitted\]\nend/);
    assert.ok(result.content[0].text.includes(`<full-result>${result.details.fullResultFile}</full-result>`));
    assert.equal(result.content[0].text, f.exports.formatResult(result.details) + "\n" + deliveryNote);
    assert.equal(readFileSync(result.details.fullResultFile, "utf8"), text);
});

test("resuming a child never overwrites its previous long report", async (t) => {
    const f = await fixture(t, { config: { maxResultChars: 4 } });
    f.behaviors.push({ text: "first" }, { text: "second" });
    const [record] = await f.start([{ task: "report" }]);
    const first = await f.manager.wait();
    await f.manager.resume(f.ctx, record.id, "follow up");
    const second = await f.manager.wait();
    assert.notEqual(first.fullResultFile, second.fullResultFile);
    assert.equal(readFileSync(first.fullResultFile, "utf8"), "first");
    assert.equal(readFileSync(second.fullResultFile, "utf8"), "second");
});

test("a failed temporary write cleans up and falls back to the transcript without hiding model failure", async (t) => {
    const f = await fixture(t, { config: { maxResultChars: 5 }, failReportWrite: true });
    f.behaviors.push({ text: "unfinished", stopReason: "length" });
    await f.start([{ task: "report" }]);
    const result = await f.manager.wait();
    const rendered = f.exports.formatResult(result);
    assert.equal(result.status, "failed");
    assert.match(rendered, /Subagent reached its output limit/);
    assert.match(rendered, /Could not save the full report/);
    assert.ok(rendered.includes(`<full-transcript>${result.sessionFile}</full-transcript>`));
    assert.doesNotMatch(rendered, /<full-result>/);
    assert.equal(f.reportDirs.length, 1);
    assert.equal(existsSync(f.reportDirs[0]), false);
});

test("partial failure text is retained with its error", async (t) => {
    const f = await fixture(t);
    f.behaviors.push({ text: "partial answer", stopReason: "error", error: "network failed" });
    const [record] = await f.start([{ task: "partial" }]);
    await until(() => record.finished);
    const result = await f.manager.wait();
    assert.equal(result.status, "failed");
    const rendered = f.exports.formatResult(result);
    assert.match(rendered, /network failed/);
    assert.match(rendered, /partial answer/);
});

test("missing new assistant response fails instead of selecting old history", async (t) => {
    const f = await fixture(t);
    const [first] = await f.start([{ task: "first" }]);
    await until(() => first.finished);
    await f.manager.wait();
    f.behaviors.push({ noResponse: true });
    const second = await f.manager.resume(f.ctx, first.id, "missing response");
    await until(() => second.finished);
    const result = await f.manager.wait();
    assert.equal(result.status, "failed");
    assert.equal(result.text, "");
});

test("new model effort overrides inherited effort on switch and resume", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "first", thinking: "high" }]);
    await until(() => record.finished);
    await f.manager.wait();
    const switched = await f.manager.switchOnly(f.ctx, record.id, "test/new:low");
    assert.equal(switched.thinking, "low");
    const resumed = await f.manager.resume(f.ctx, record.id, "second", "test/new:medium");
    assert.equal(resumed.thinking, "medium");
    await until(() => resumed.finished);
});

test("solutionSpace reaches the child prompt without changing the tool contract", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "fix", solutionSpace: "only change queue logic" }]);
    await until(() => record.finished);
    assert.match(f.children[0].promptText, /# Solution space\nonly change queue logic/);
});

test("history compaction cannot hide a new run's answer", async (t) => {
    const f = await fixture(t);
    const [first] = await f.start([{ task: "first" }]);
    await until(() => first.finished);
    await f.manager.wait();
    f.behaviors.push({ compact: true, text: "new compacted answer" });
    const second = await f.manager.resume(f.ctx, first.id, "second");
    await until(() => second.finished);
    assert.equal((await f.manager.wait()).text, "new compacted answer");
});

test("custom agent model effort is respected without an explicit thinking override", async (t) => {
    const f = await fixture(t);
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "fast.md"), "---\nmodel: test/model:low\n---\nDo the task.");
    const [record] = await f.start([{ task: "first", agent: "fast" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].thinkingLevel, "low");
});

test("small result batches acknowledge each constituent report", async (t) => {
    const f = await fixture(t);
    f.behaviors.push({ text: "first" }, { text: "second" });
    const records = await f.start([{ task: "first" }, { task: "second" }]);
    await until(() => records.every((record) => record.finished));
    await delay(80);
    assert.equal(f.durable.length, 1);
    assert.equal(f.durable[0].details.results.length, 2);
    const { content, details } = f.durable[0];
    assert.equal(content, details.results.map(f.exports.formatResult).join("\n") + "\n" + deliveryNote);
    f.boundary();
    assert.equal(await f.manager.wait(), undefined);
});

test("wait before auto-flush does not send a duplicate report", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "report" }]);
    await until(() => record.finished);
    assert.equal((await f.manager.wait()).text, "answer");
    await delay(80);
    assert.equal(f.durable.length, 0);
    assert.equal(f.wakeups.length, 0);
});

test("stopping a queued child never creates its session", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    f.behaviors.push({ gate });
    const [running, queued] = await f.start([{ task: "running" }, { task: "queued" }]);
    await until(() => f.children[0]?.promptText);
    f.manager.stop(queued.id);
    assert.equal((await f.manager.wait()).status, "stopped");
    gate.resolve();
    await until(() => running.finished);
    await delay(10);
    assert.equal(f.children.length, 1);
});

test("a throwing child is failed and releases capacity for queued work", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    f.behaviors.push({ throw: "prompt failed" }, { text: "next succeeded" });
    const records = await f.start([{ task: "fails" }, { task: "next" }]);
    await until(() => records.every((record) => record.finished));
    assert.equal(records[0].status, "failed");
    assert.match(records[0].error, /prompt failed/);
    assert.equal(records[1].status, "completed");
});

test("empty assistant output is failed, not a success-shaped placeholder", async (t) => {
    const f = await fixture(t);
    f.behaviors.push({ text: "" });
    const [record] = await f.start([{ task: "empty answer" }]);
    await until(() => record.finished);
    assert.equal((await f.manager.wait()).status, "failed");
});

test("global default model is used for built-in roles and the worker alias", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/flash" } });
    const records = await f.start(["task", "scout", "review", "worker"].map((agent) => ({ task: "report", agent })));
    await until(() => records.every((record) => record.finished));
    assert.equal(f.children.length, 4);
    for (const child of f.children) assert.equal(child.model.id, "flash");
    for (const record of records) {
        assert.equal(record.modelSpec, "test/flash");
        assert.equal(record.resolvedModel, "test/flash");
    }
});

test("per-call model beats both the agent-specific and global default models", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/global" } });
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "special.md"), "---\nmodel: test/special\n---\nDo the task.");
    const [record] = await f.start([{ task: "report", agent: "special", model: "test/explicit" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "explicit");
    assert.equal(record.resolvedModel, "test/explicit");
});

test("agent-specific model beats the global default model", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/global" } });
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "special.md"), "---\nmodel: test/special\n---\nDo the task.");
    const [record] = await f.start([{ task: "report", agent: "special" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "special");
    assert.equal(record.resolvedModel, "test/special");
});

test("without a default or more specific model the parent's active model is inherited", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "report" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "model");
    assert.equal(record.resolvedModel, "test/model");
});

for (const defaultModel of [null, "", "   "]) {
    test(`an unset default (${JSON.stringify(defaultModel)}) preserves parent inheritance`, async (t) => {
        const f = await fixture(t, { config: { defaultModel } });
        const [record] = await f.start([{ task: "report" }]);
        await until(() => record.finished);
        assert.equal(f.children[0].model.id, "model");
    });
}

test("global default thinking suffix is respected unless explicitly overridden", async (t) => {
    const f = await fixture(t, { config: { defaultModel: " test/flash:low " } });
    const records = await f.start([{ task: "low" }, { task: "high", thinking: "high" }]);
    await until(() => records.every((record) => record.finished));
    assert.equal(f.children[0].model.id, "flash");
    assert.equal(f.children[0].thinkingLevel, "low");
    assert.equal(f.children[1].thinkingLevel, "high");
    assert.equal(records[0].resolvedThinking, "low");
});

test("agent-specific thinking takes precedence over the global model's thinking suffix", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/flash:low" } });
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "careful.md"), "---\nthinking: high\n---\nDo the task.");
    const [record] = await f.start([{ task: "report", agent: "careful" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "flash");
    assert.equal(f.children[0].thinkingLevel, "high");
});

test("an unavailable default fails batch preflight without spawning or falling back", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/missing" }, unavailableModels: ["test/missing"] });
    await assert.rejects(f.start([{ task: "explicit", model: "test/explicit" }, { task: "default" }]), /Model not available: test\/missing/);
    assert.equal(f.children.length, 0);
    assert.equal(f.manager.list().length, 0);
});

test("malformed configured default is rejected before spawning", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "no-provider" } });
    await assert.rejects(f.start([{ task: "report" }]), /Model must be provider\/id/);
    assert.equal(f.children.length, 0);
});

test("non-string configured default gives an actionable configuration error", async (t) => {
    const f = await fixture(t, { config: { defaultModel: 42 } });
    await assert.rejects(f.start([{ task: "report" }]), /Invalid defaultModel in subagents.json/);
    assert.equal(f.children.length, 0);
});

test("an unused invalid default does not block an explicit model", async (t) => {
    const f = await fixture(t, { config: { defaultModel: 42 } });
    const [record] = await f.start([{ task: "report", model: "test/explicit" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "explicit");
});

test("resuming preserves the saved model rather than replacing it with the global default", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/global" } });
    const [first] = await f.start([{ task: "first", model: "test/saved" }]);
    await until(() => first.finished);
    await f.manager.wait();
    const second = await f.manager.resume(f.ctx, first.id, "second");
    await until(() => second.finished);
    assert.equal(f.children[1].model.id, "saved");
    const third = await f.manager.resume(f.ctx, first.id, "third", "test/override");
    await until(() => third.finished);
    assert.equal(f.children[2].model.id, "override");
});

test("resuming a legacy child with no saved model uses the global default", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/global:low" } });
    const [first] = await f.start([{ task: "first" }]);
    await until(() => first.finished);
    await f.manager.wait();
    const entries = readFileSync(first.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    for (const entry of entries) {
        if (entry.type === "custom" && entry.customType === "omp-subagent") delete entry.data.model;
    }
    writeFileSync(first.sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const second = await f.manager.resume(f.ctx, first.id, "second");
    await until(() => second.finished);
    assert.equal(f.children[1].model.id, "global");
    assert.equal(f.children[1].thinkingLevel, "low");
});

test("a global default does not change the parent's model selection", async (t) => {
    const f = await fixture(t, { config: { defaultModel: "test/flash" } });
    const parentModel = f.ctx.model;
    const [record] = await f.start([{ task: "report" }]);
    await until(() => record.finished);
    assert.equal(f.ctx.model, parentModel);
    assert.equal(f.ctx.model.id, "model");
});

test("subagent list colors each status without styling the selection id", async (t) => {
    const f = await fixture(t);
    const colors = { running: "accent", queued: "warning", completed: "success", failed: "error", stopped: "muted", saved: "dim" };
    for (const [status, expectedColor] of Object.entries(colors)) {
        const calls = [];
        const theme = { fg(color, text) { calls.push({ color, text }); return `\u001b[36m${text}\u001b[39m`; } };
        const record = { id: "agent-123", agent: "scout", name: "test", status, modelSpec: "test/model", thinking: "high" };
        const label = f.exports.agentListLabel(record, theme);
        assert.equal(calls[0].color, expectedColor);
        assert.equal(calls[0].text, status.padEnd(9));
        assert.ok(label.startsWith(record.id));
        const plain = label.replace(/\u001b\[[0-9;]*m/g, "");
        assert.equal(plain, `${record.id}  ${status.padEnd(9)}  scout     test  test/model:high`);
    }
});

test("colored labels keep the resolved runtime model and saved-session fallback", async (t) => {
    const f = await fixture(t);
    const theme = { fg(_color, text) { return text; } };
    const live = { id: "agent-live", agent: "task", name: "live", status: "running", modelSpec: "test/old", resolvedModel: "test/new", thinking: "low", resolvedThinking: "high" };
    assert.ok(f.exports.agentListLabel(live, theme).endsWith("test/new:high"));
    const saved = { id: "agent-saved", agent: "scout", name: "saved", status: "saved" };
    assert.ok(f.exports.agentListLabel(saved, theme).endsWith("inherit:inherit"));
});

test("only three built-in roles remain; worker is the task alias", async (t) => {
    const f = await fixture(t);
    const agents = f.exports.loadAgents(f.ctx);
    assert.deepEqual(Object.keys(agents).sort(), ["review", "scout", "task"]);
    for (const name of [undefined, "task", "worker"]) {
        assert.equal(f.exports.resolveAgent(agents, name).name, "task");
    }
});

test("general is not exposed in tool contracts and fails batch preflight as an unknown role", async (t) => {
    const f = await fixture(t);
    for (const { description, promptSnippet, parameters } of f.tools) {
        assert.doesNotMatch(JSON.stringify({ description, promptSnippet, parameters }), /\bgeneral\b/i);
    }
    await assert.rejects(f.start([{ task: "valid", agent: "task" }, { task: "removed", agent: "general" }]), /Unknown agent: general/);
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.children.length, 0);
});

test("approved role prompts use only the single shared introduction", async (t) => {
    const f = await fixture(t);
    const intro = "你是受主 Agent 委派的子 Agent。根据收到的任务工作。汇报时结论优先，保留关键证据、验证结果和未解决的问题。除非任务要求完整内容，否则简洁汇报，避免重复背景和大段日志。";
    const agents = f.exports.loadAgents(f.ctx);
    assert.equal(f.exports.SUBAGENT_PREAMBLE, intro);
    assert.ok(agents.task.prompt.includes("你是一名专注的通用执行者，负责完成明确委派的任务。"));
    for (const [name, role] of Object.entries(agents)) {
        assert.equal(role.prompt.split("\n\n")[0], intro);
        assert.equal(role.prompt.split(intro).length, 2);
        assert.equal(role.tools, undefined);
        assert.equal(role.prompt.split("\n- ").length - 1, name === "scout" ? 4 : 5);
    }
    assert.match(agents.scout.prompt, /委派的任务也必须保持只读/);
    assert.match(agents.review.prompt, /缺少测试不等于存在功能错误/);
});

test("all roles load configured extensions and builtins without a tool allowlist", async (t) => {
    const f = await fixture(t, { trusted: false });
    const records = await f.start(["task", "scout", "review"].map((agent) => ({ agent, task: "inspect" })));
    await until(() => records.every((record) => record.finished));
    for (const child of f.children) {
        assert.equal(child.selectedTools, undefined);
        assert.equal(child.resourceOptions.noExtensions, undefined);
        assert.equal(child.resourceOptions.settingsManager.settingsOptions.projectTrusted, false);
        assert.deepEqual(Array.from(child.resourceOptions.extensionFactories.filter((input) => input.builtin).map((input) => input.name)), ["codemode", "tool-search", "mcp"]);
        assert.ok(child.resourceOptions.systemPrompt.startsWith(f.exports.SUBAGENT_PREAMBLE));
        assert.ok(child.promptText.includes("shared context\n\n# Assignment\ninspect"));
        for (const name of ["web_search", "fetch", "codemode", "task", "wait", "agent"]) {
            assert.equal(child.getAllTools().filter((tool) => tool.name === name).length, 1);
        }
    }
});

test("custom worker overrides the alias and retains its own prompt and tool selection", async (t) => {
    const f = await fixture(t);
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "worker.md"), "---\ntools: read, web_search, fetch\n---\nMy custom instructions.");
    const [record] = await f.start([{ agent: "worker", task: "inspect" }]);
    await until(() => record.finished);
    assert.equal(record.agent, "worker");
    assert.equal(f.children[0].resourceOptions.systemPrompt, "My custom instructions.");
    assert.deepEqual(Array.from(f.children[0].selectedTools), ["read", "web_search", "fetch"]);
});

test("saved general children are not silently resumed as task", async (t) => {
    const f = await fixture(t);
    const [first] = await f.start([{ task: "first" }]);
    await until(() => first.finished);
    await f.manager.wait();
    const entries = readFileSync(first.sessionFile, "utf8").trim().split("\n").map(JSON.parse);
    for (const entry of entries) if (entry.customType === "omp-subagent") entry.data.agent = "general";
    writeFileSync(first.sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await assert.rejects(f.manager.resume(f.ctx, first.id, "continue"), /Unknown agent: general/);
    assert.equal(f.children.length, 1);
});

test("nested waits lend slots and permit more than two levels with a budget of one", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1, config: { defaultModel: "test/flash:high" } });
    const results = [];
    for (let level = 1; level <= 5; level++) {
        f.behaviors.push({
            text: `level-${level}`,
            async run(child) {
                assert.ok(f.manager.tree.active <= 1);
                if (level === 5) return;
                await child.callTool("task", { context: "nested", tasks: [{ task: `level ${level + 1}` }] });
                const response = await child.callTool("wait", {});
                results.push(response);
            },
        });
    }
    const [record] = await f.start([{ task: "level 1" }]);
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
    assert.equal(f.children.length, 5);
    assert.equal(results.length, 4);
    assert.equal(f.manager.tree.active, 0);
    assert.equal(f.manager.tree.queue.length, 0);
    for (const child of f.children) {
        assert.equal(child.model.id, "flash");
        assert.equal(child.thinkingLevel, "high");
        assert.equal(child.backgroundTurns, 0);
        assert.equal(child.disposed, true);
    }
});

test("parallel nested waits do not reclaim the parent's sole slot before all waits settle", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    f.behaviors.push({ async run(child) {
        await child.callTool("task", { context: "nested", tasks: [{ task: "leaf A" }, { task: "leaf B" }] });
        const results = await Promise.all([child.callTool("wait", {}), child.callTool("wait", {})]);
        assert.equal(results.length, 2);
    } }, { text: "A" }, { text: "B" });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
    assert.equal(f.children.length, 3);
    assert.equal(f.manager.tree.active, 0);
});

test("idle delegating agents are kept alive and receive descendant results before completing", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    f.behaviors.push({
        text: (child) => child.turns === 1 ? "waiting" : "final parent answer",
        async run(child) {
            if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
            else assert.equal(child.reports[0].details.text, "leaf answer");
        },
    }, { text: "leaf answer" });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
    assert.equal(record.result, "final parent answer");
    assert.equal(f.children[0].turns, 2);
    assert.equal(f.children[0].backgroundTurns, 0);
    assert.equal((await f.manager.wait()).text, "final parent answer");
    assert.equal(await f.manager.wait(), undefined);
});

test("siblings share the same tree budget instead of multiplying concurrency", async (t) => {
    const f = await fixture(t, { maxConcurrent: 2 });
    let leaves = 0;
    const parent = {
        async run(child) {
            if (child.turns !== 1) return;
            for (let n = 0; n < 2; n++) f.behaviors.push({ async run() {
                leaves++;
                assert.ok(f.manager.tree.active <= 2);
                await delay(5);
            } });
            await child.callTool("task", { context: "nested", tasks: [{ task: "leaf A" }, { task: "leaf B" }] });
            await child.callTool("wait", {});
            await child.callTool("wait", {});
        },
    };
    f.behaviors.push(parent, parent);
    const records = await f.start([{ task: "parent A" }, { task: "parent B" }]);
    await until(() => records.every((record) => record.finished));
    assert.equal(leaves, 4);
    assert.ok(records.every((record) => record.status === "completed"));
    assert.equal(f.manager.tree.active, 0);
});

test("stopping an ancestor aborts its descendants and waits for their cleanup", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    f.behaviors.push({ async run(child) {
        await child.callTool("task", { context: "nested", tasks: [{ task: "blocked leaf" }] });
        await child.callTool("wait", {});
    } }, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => f.children.length === 2 && f.children[1].promptText);
    f.manager.stop(record.id);
    await until(() => f.children[1].aborted);
    assert.equal(record.finished, false);
    await assert.rejects(f.manager.resume(f.ctx, record.id, "too early"), /still running or stopping/);
    gate.resolve();
    await until(() => record.finished);
    assert.equal(record.status, "stopped");
    assert.equal(f.manager.tree.active, 0);
    assert.equal(f.children[1].disposed, true);
});

test("tree rows retain parent-child structure both live and after restoring saved sessions", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    f.behaviors.push({ async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "nested scout", agent: "scout" }] });
    } }, { text: "scout findings" });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    const live = f.manager.treeRows(f.ctx);
    assert.equal(live.length, 2);
    assert.equal(live[0].record.id, record.id);
    assert.equal(live[0].prefix, "");
    assert.equal(live[1].record.agent, "scout");
    assert.equal(live[1].prefix, "└─ ");
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    const saved = restored.treeRows(f.ctx);
    assert.equal(saved.length, 2);
    assert.equal(saved[0].record.id, record.id);
    assert.equal(saved[1].prefix, "└─ ");
    assert.equal(saved[1].record.status, "saved");
    restored.shutdown();
});

test("picker selection still works on indented and colored descendant labels", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const notices = [];
    f.ctx.ui.theme = { fg(_color, text) { return text ? `\u001b[36m${text}\u001b[39m` : ""; } };
    f.ctx.ui.notify = (text) => notices.push(text);
    f.behaviors.push({ async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "nested", agent: "scout" }] });
    } }, {});
    const task = f.tools.find((tool) => tool.name === "task");
    await task.execute("root-call", { context: "shared", tasks: [{ task: "parent" }] }, undefined, undefined, f.ctx);
    await until(() => f.children.length === 2 && f.children.every((child) => child.disposed));
    f.ctx.ui.select = async (_title, labels) => {
        assert.equal(labels.length, 2);
        assert.ok(labels[1].includes("└─ "));
        assert.ok(labels[1].includes("scout"));
        return labels[1];
    };
    await f.commands.get("subagents").handler("", f.ctx);
    assert.equal(notices.length, 1);
});

for (const stopReason of ["aborted", "error", "length"]) {
    test(`a parent ending with ${stopReason} cancels descendants instead of pumping another turn`, async (t) => {
        const f = await fixture(t, { maxConcurrent: 1 });
        f.behaviors.push({ stopReason, async run(child) {
            await child.callTool("task", { context: "nested", tasks: [{ task: "must not start" }] });
        } });
        const [record] = await f.start([{ task: "parent" }]);
        await until(() => record.finished);
        assert.equal(record.status, stopReason === "aborted" ? "stopped" : "failed");
        assert.equal(f.children.length, 1);
        assert.equal(f.children[0].turns, 1);
        assert.equal(f.manager.tree.active, 0);
        assert.equal(f.manager.tree.queue.length, 0);
    });
}

test("an aborted nested wait does not block cleanup trying to reacquire a busy slot", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    const controller = new AbortController();
    f.behaviors.push({ async run(child) {
        await child.callTool("task", { context: "nested", tasks: [{ task: "blocked leaf" }] });
        child.agent.signal = controller.signal; // Simulate the SDK parent run being aborted.
        await child.callTool("wait", {}, controller.signal);
    } }, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => f.children.length === 2 && f.children[1].promptText);
    controller.abort();
    await until(() => f.children[1].aborted);
    gate.resolve();
    await until(() => record.finished);
    assert.equal(f.manager.tree.active, 0);
    assert.equal(f.manager.tree.queue.length, 0);
});

test("saved tree rendering ignores cyclic session ids", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    const entries = readFileSync(record.sessionFile, "utf8").trim().split("\n").map(JSON.parse);
    entries[0].id = "parent";
    writeFileSync(record.sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    assert.equal(restored.treeRows(f.ctx).length, 1);
    restored.shutdown();
});

test("active widget renders the same descendant tree rather than independent rows", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    let latest;
    f.ctx.ui.setWidget = (_name, content) => { if (content) latest = content; };
    f.behaviors.push({ async run(child) {
        await child.callTool("task", { context: "nested", tasks: [{ task: "nested", agent: "scout" }] });
        await child.callTool("wait", {});
    } }, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => f.children.length === 2 && f.children[1].promptText);
    assert.ok(latest.some((line) => line.startsWith("└─ ") && line.includes("scout")));
    const descendant = f.manager.treeRows(f.ctx)[1].record;
    assert.equal((await f.manager.getAny(f.ctx, descendant.id)).id, descendant.id);
    assert.equal(f.manager.stop(descendant.id).status, "stopped");
    gate.resolve();
    await until(() => record.finished);
});

test("a nested follow-up without a new response cannot recycle the waiting answer", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const parent = { text: "waiting", async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
        else parent.noResponse = true;
    } };
    f.behaviors.push(parent, { text: "leaf result" });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    assert.equal(record.status, "failed");
    assert.equal(record.result, "");
    assert.match(record.error, /no assistant text/);
});

test("a failed nested report delivery fails the parent and preserves the undelivered report", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    f.behaviors.push({ failReports: true, async run(child) {
        await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
    } }, { text: "irreplaceable leaf report" });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    assert.equal(record.status, "failed");
    assert.match(record.error, /Unable to deliver descendant results/);
    assert.ok(record.result.includes("irreplaceable leaf report"));
    assert.equal(f.children[0].turns, 1);
});

test("explicit wait after an acknowledged report does not add a redundant parent turn", async (t) => {
    const f = await fixture(t, { maxConcurrent: 2 });
    f.behaviors.push({ text: "final answer", async run(child) {
        if (child.turns !== 1) assert.fail("unexpected extra turn");
        await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
        await delay(90);
        assert.equal(child.reports.length, 1);
        await child.callTool("wait", {});
    } }, {});
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
    assert.equal(f.children[0].turns, 1);
    assert.equal(record.result, "final answer");
});

test("a force-stop during session creation still shuts down the late-created child", async (t) => {
    const f = await fixture(t);
    const creationGate = deferred();
    f.behaviors.push({ creationGate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => f.children.length === 1);
    assert.equal(record.child, undefined);
    f.manager.stop(record.id);
    f.stopTimers[0].callback();
    creationGate.resolve();
    await until(() => record.finished);
    assert.equal(f.children[0].disposed, true);
    assert.equal(f.children[0].shutdownCount, 1);
    assert.equal(f.manager.tree.active, 0);
});

test("closed managers reject new work rather than leaving ghost records", async (t) => {
    const f = await fixture(t);
    f.manager.shutdown();
    await assert.rejects(f.start([{ task: "late" }]), /Session closed/);
    await assert.rejects(f.manager.resume(f.ctx, "missing", "late"), /Session closed/);
    await assert.rejects(f.manager.message(f.ctx, "missing", "late"), /Session closed/);
    await assert.rejects(f.manager.wait(), /Session closed/);
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.manager.tree.active, 0);
});

test("custom descendant reports are visible in both transcript render paths", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    for (const [display, content] of [[true, "visible descendant result"], [false, "hidden wakeup"]]) {
        appendFileSync(record.sessionFile, JSON.stringify({ type: "custom_message", customType: "subagent-result", display, content, timestamp: new Date().toISOString() }) + "\n");
    }
    const messages = f.exports.buildSnapshot(record, f.ctx.cwd).messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, "custom");
    assert.ok(f.exports.transcriptText(record.sessionFile).includes("visible descendant result"));
    assert.ok(!f.exports.transcriptText(record.sessionFile).includes("hidden wakeup"));
});

test("clean removes the whole saved tree even when orphan cleanup is disabled", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1, config: { autoCleanOrphans: false } });
    f.behaviors.push({ async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
    } }, {});
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    const files = f.manager.treeRows(f.ctx).map(({ record }) => record.sessionFile);
    assert.equal(files.length, 2);
    f.manager.cleanSaved(f.ctx);
    assert.equal(f.manager.treeRows(f.ctx).length, 0);
    for (const file of files) assert.throws(() => readFileSync(file), /ENOENT/);
});

test("force-stop reports cleanup pending without reusing an uncooperative descendant's slot", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    f.behaviors.push({ async run(child) {
        await child.callTool("task", { context: "nested", tasks: [{ task: "blocked leaf" }] });
        await child.callTool("wait", {});
    } }, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => f.children.length === 2 && f.children[1].promptText);
    f.manager.stop(record.id);
    f.stopTimers[0].callback();
    await until(() => f.children[1].shutdownCount === 1);
    const report = await f.manager.wait();
    assert.match(report.error, /cleanup is still pending/);
    assert.equal(await f.manager.wait(), undefined);
    assert.equal(record.finished, false);
    assert.equal(f.manager.tree.active, 1);
    gate.resolve();
    await until(() => record.finished);
    assert.equal(f.manager.tree.active, 0);
});

test("messages wake parked parents and are processed without waiting for every descendant", async (t) => {
    const f = await fixture(t, { maxConcurrent: 2 });
    const gate = deferred();
    f.behaviors.push({ async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
    } }, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.parked && f.children.length === 2);
    const outcome = await f.manager.message(f.ctx, record.id, "extra parent instruction");
    assert.equal(outcome.kind, "queued");
    await until(() => f.children[0].turns === 2);
    assert.ok(f.children[0].promptText.includes("extra parent instruction"));
    assert.equal(f.children[1].disposed, undefined);
    gate.resolve();
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
});

test("malformed saved session ids cannot traverse or clean outside the session root", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    const entries = readFileSync(record.sessionFile, "utf8").trim().split("\n").map(JSON.parse);
    entries[0].id = "../../..";
    writeFileSync(record.sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    assert.equal(restored.treeRows(f.ctx)[0].record.sessionId, undefined);
    restored.cleanSaved(f.ctx);
    assert.equal(readFileSync(join(f.root, "subagents.json"), "utf8").length > 0, true);
    restored.shutdown();
});

test("a cancelled script wait still reacquires the parent's slot when its run is not aborted", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    const controller = new AbortController();
    f.behaviors.push({ async run(child) {
        if (child.turns !== 1) return;
        await child.callTool("task", { context: "nested", tasks: [{ task: "first" }, { task: "blocked second" }] });
        await Promise.all([
            child.callTool("wait", {}),
            child.callTool("wait", {}, controller.signal).catch(() => "cancelled"),
        ]);
        assert.equal(child.agent.signal.aborted, false);
        assert.equal(f.manager.tree.active, 1);
    } }, {}, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => f.children.length === 3 && f.children[2].promptText);
    controller.abort();
    await delay(5);
    assert.equal(record.slotHeld, false);
    assert.equal(f.manager.tree.active, 1);
    assert.ok(f.manager.tree.queue.some((item) => item.record === record));
    gate.resolve();
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
    assert.equal(f.manager.tree.active, 0);
});

test("nested follow-ups stay parent-scoped and explain how to address saved descendants", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    f.behaviors.push({ async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
    } }, {});
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.finished);
    const descendant = f.manager.treeRows(f.ctx)[1].record;
    await assert.rejects(f.manager.resume(f.ctx, descendant.id, "continue"), /control it through its direct parent/);
    await assert.rejects(f.manager.switchOnly(f.ctx, descendant.id, "test/other"), /control it through its direct parent/);
});

test("untrusted project role files cannot override global or built-in instructions", async (t) => {
    const f = await fixture(t, { trusted: false });
    mkdirSync(join(f.root, ".pi", "agents"), { recursive: true });
    writeFileSync(join(f.root, ".pi", "agents", "scout.md"), "---\nmodel: test/project\n---\nUntrusted project instructions.");
    const [record] = await f.start([{ task: "inspect", agent: "scout" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "model");
    assert.ok(f.children[0].resourceOptions.systemPrompt.includes("只读调查员"));
});

test("trusted project role files still override global definitions", async (t) => {
    const f = await fixture(t, { trusted: true });
    mkdirSync(join(f.root, "agents"));
    mkdirSync(join(f.root, ".pi", "agents"), { recursive: true });
    writeFileSync(join(f.root, "agents", "special.md"), "Global role instructions.");
    writeFileSync(join(f.root, ".pi", "agents", "special.md"), "Project role instructions.");
    const [record] = await f.start([{ task: "inspect", agent: "special" }]);
    await until(() => record.finished);
    assert.equal(f.children[0].resourceOptions.systemPrompt, "Project role instructions.");
});

test("inherited Object prototype names are not built-in agent definitions", async (t) => {
    const f = await fixture(t);
    const agents = f.exports.loadAgents(f.ctx);
    for (const name of ["constructor", "toString", "__proto__"]) {
        assert.throws(() => f.exports.resolveAgent(agents, name), /Unknown agent/);
    }
});

test("large shared contexts do not hide saved children or prevent resume", async (t) => {
    const f = await fixture(t);
    const context = "大型共享上下文".repeat(18000);
    const [record] = await f.manager.start(f.ctx, context, [{ task: "inspect" }]);
    await until(() => record.finished);
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    restored.setContext(f.ctx);
    t.after(async () => { restored.shutdown(); await restored.settled(); });
    const saved = await restored.listAll(f.ctx);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].context, context);
    const resumed = await restored.resume(f.ctx, record.id, "continue");
    await until(() => resumed.finished);
    assert.equal(resumed.status, "completed", resumed.error);
});

test("saved model selection survives more than a tail window of later output", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "inspect", model: "test/original:low" }]);
    await until(() => record.finished);
    await f.manager.switchOnly(f.ctx, record.id, "test/selected:high");
    const last = JSON.parse(readFileSync(record.sessionFile, "utf8").trim().split("\n").at(-1));
    appendFileSync(record.sessionFile, JSON.stringify({ type: "message", id: "large-output", parentId: last.id, message: { role: "assistant", content: [{ type: "text", text: "长输出".repeat(100000) }] } }) + "\n");
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    restored.setContext(f.ctx);
    t.after(async () => { restored.shutdown(); await restored.settled(); });
    const resumed = await restored.resume(f.ctx, record.id, "continue");
    await until(() => resumed.finished);
    assert.equal(f.children[1].model.id, "selected");
    assert.equal(f.children[1].thinkingLevel, "high");
});

test("session id validation matches Pi without allowing path traversal", async (t) => {
    const f = await fixture(t);
    for (const id of ["my.project", "abc_123", "a-b", "a..b", "A1"]) assert.equal(f.exports.isSafeSessionId(id), true);
    for (const id of ["", ".", "..", "../escape", "/tmp/escape", "a/b", "a\\b", "_leading", "trailing-", 42]) assert.equal(f.exports.isSafeSessionId(id), false);
    f.ctx.sessionManager.getSessionId = () => "../../escape";
    await assert.rejects(f.start([{ task: "must not run" }]), /Invalid parent session id/);
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.children.length, 0);
});

test("dotted parent session ids support history, resume and recursive clean", async (t) => {
    const f = await fixture(t);
    f.ctx.sessionManager.getSessionId = () => "my.project";
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => record.finished);
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    restored.setContext(f.ctx);
    t.after(async () => { restored.shutdown(); await restored.settled(); });
    assert.equal((await restored.listAll(f.ctx)).length, 1);
    const resumed = await restored.resume(f.ctx, record.id, "continue");
    await until(() => resumed.finished);
    restored.cleanSaved(f.ctx);
    assert.equal(existsSync(record.sessionFile), false);
});

test("compaction and branch summaries are visible in both transcript views", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => record.finished);
    for (const entry of [
        { type: "compaction", summary: "preserved compacted context", tokensBefore: 5000 },
        { type: "branch_summary", summary: "preserved branch context", fromId: "older-branch" },
    ]) appendFileSync(record.sessionFile, JSON.stringify({ ...entry, timestamp: new Date().toISOString() }) + "\n");
    const roles = Array.from(f.exports.buildSnapshot(record, f.ctx.cwd).messages.map((message) => message.role));
    assert.deepEqual(roles, ["compactionSummary", "branchSummary"]);
    const text = f.exports.transcriptText(record.sessionFile);
    assert.ok(text.includes("preserved compacted context"));
    assert.ok(text.includes("preserved branch context"));
});

for (const value of ["null", "~", "undefined"]) {
    test(`optional frontmatter ${value} does not override the configured default model`, async (t) => {
        const f = await fixture(t, { config: { defaultModel: "test/default:low" } });
        mkdirSync(join(f.root, "agents"));
        writeFileSync(join(f.root, "agents", "optional.md"), `---\nmodel: ${value}\nthinking: ${value}\ntools: ${value}\n---\nInspect.`);
        const [record] = await f.start([{ task: "inspect", agent: "optional" }]);
        await until(() => record.finished);
        assert.equal(record.status, "completed", record.error);
        assert.equal(f.children[0].model.id, "default");
        assert.equal(f.children[0].thinkingLevel, "low");
        assert.equal(f.children[0].selectedTools, undefined);
    });
}

test("an explicitly empty custom tool list remains empty", async (t) => {
    const f = await fixture(t);
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "no-tools.md"), "---\ntools: []\n---\nAnswer without tools.");
    const [record] = await f.start([{ task: "answer", agent: "no-tools" }]);
    await until(() => record.finished);
    assert.deepEqual(Array.from(f.children[0].selectedTools), []);
});

test("an explicit model on resume persists to the next resume", async (t) => {
    const f = await fixture(t);
    const [first] = await f.start([{ task: "first", model: "test/original:low" }]);
    await until(() => first.finished);
    const second = await f.manager.resume(f.ctx, first.id, "second", "test/selected:high");
    await until(() => second.finished);
    const third = await f.manager.resume(f.ctx, first.id, "third");
    await until(() => third.finished);
    assert.equal(f.children[2].model.id, "selected");
    assert.equal(f.children[2].thinkingLevel, "high");
});

test("model switches during extension startup survive lazy session-file creation", async (t) => {
    const f = await fixture(t, { deferSessionFile: true });
    const bindGate = deferred();
    f.behaviors.push({ bindGate });
    const [record] = await f.start([{ task: "first", model: "test/original:low" }]);
    await until(() => f.children.length === 1 && record.descendants);
    assert.equal(existsSync(record.sessionFile), false);
    await f.manager.switchOnly(f.ctx, record.id, "test/selected:high");
    bindGate.resolve();
    await until(() => record.finished);
    const next = await f.manager.resume(f.ctx, record.id, "continue");
    await until(() => next.finished);
    assert.equal(f.children[1].model.id, "selected");
    assert.equal(f.children[1].thinkingLevel, "high");
});

test("the last force-stopped descendant settling wakes its parked parent", async (t) => {
    const f = await fixture(t, { maxConcurrent: 2 });
    const gate = deferred();
    f.behaviors.push({ async run(child) {
        if (child.turns === 1) await child.callTool("task", { context: "nested", tasks: [{ task: "leaf" }] });
    } }, { gate });
    const [record] = await f.start([{ task: "parent" }]);
    await until(() => record.parked && f.children.length === 2);
    const descendant = f.manager.treeRows(f.ctx)[1].record;
    f.manager.stop(descendant.id);
    f.stopTimers[0].callback();
    await until(() => f.children[0].turns === 2 && record.parked);
    gate.resolve();
    await until(() => record.finished);
    assert.equal(record.status, "completed", record.error);
    assert.equal((await f.manager.wait()).id, record.id);
    assert.equal(f.manager.tree.active, 0);
});

test("a queued child stopped before startup reports no saved session rather than nested ownership", async (t) => {
    const f = await fixture(t, { maxConcurrent: 1 });
    const gate = deferred();
    f.behaviors.push({ gate });
    const records = await f.start([{ task: "running" }, { task: "queued" }]);
    await until(() => f.children.length === 1);
    f.manager.stop(records[1].id);
    await assert.rejects(f.manager.resume(f.ctx, records[1].id, "continue"), /has no saved session to resume/);
    gate.resolve();
    await until(() => records[0].finished);
});

test("cyclic journal parent links are ignored without rewriting or hanging", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => record.finished);
    const entries = readFileSync(record.sessionFile, "utf8").trim().split("\n").map(JSON.parse);
    entries[1].parentId = entries[1].id;
    const content = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    writeFileSync(record.sessionFile, content);
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    assert.equal((await restored.listAll(f.ctx)).length, 0);
    assert.equal(readFileSync(record.sessionFile, "utf8"), content);
    restored.shutdown();
});

test("saved model selection follows the active branch rather than the latest physical line", async (t) => {
    const f = await fixture(t);
    const [record] = await f.start([{ task: "inspect", model: "test/original" }]);
    await until(() => record.finished);
    const entries = readFileSync(record.sessionFile, "utf8").trim().split("\n").map(JSON.parse);
    entries.push(
        { type: "custom", id: "chosen", parentId: entries[1].id, customType: "omp-subagent-model", data: { model: "test/chosen:high", thinking: "high" } },
        { type: "custom", id: "other", parentId: entries[1].id, customType: "omp-subagent-model", data: { model: "test/other:low", thinking: "low" } },
        { type: "message", id: "leaf", parentId: "chosen", message: { role: "assistant", content: [{ type: "text", text: "chosen branch" }] } },
    );
    writeFileSync(record.sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    const [saved] = await restored.listAll(f.ctx);
    assert.equal(saved.modelSpec, "test/chosen:high");
    assert.equal(saved.thinking, "high");
    restored.shutdown();
});

test("orphan cleanup does not remove the current tree when its parent file moves", async (t) => {
    const f = await fixture(t);
    const gate = deferred();
    f.behaviors.push({ gate });
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => f.children.length === 1 && f.children[0].promptText);
    rmSync(f.ctx.sessionManager.getSessionFile());
    await f.manager.listAll(f.ctx);
    assert.equal(existsSync(record.sessionFile), true);
    gate.resolve();
    await until(() => record.finished);
    await f.manager.getAny(f.ctx, record.id);
    assert.equal(existsSync(record.sessionFile), true);
});

test("extension load and runtime failures are reported as deduplicated warnings", async (t) => {
    const f = await fixture(t, { extensionLoadError: "could not load optional extension" });
    f.behaviors.push({ extensionError: "optional startup hook failed" });
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => record.finished);
    const report = await f.manager.wait();
    assert.equal(report.status, "completed");
    assert.equal(report.text, "answer");
    assert.equal(report.warnings.length, 2);
    assert.ok(report.warnings.some((warning) => warning.includes("could not load")));
    assert.ok(report.warnings.some((warning) => warning.includes("startup hook failed")));
    assert.ok(f.exports.formatResult(report).includes("<warnings>"));
});

test("custom prototype-like role names are stored as own definitions", async (t) => {
    const f = await fixture(t);
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "__proto__.md"), "Custom prototype-named role.");
    const agents = f.exports.loadAgents(f.ctx);
    assert.equal(Object.getPrototypeOf(agents), null);
    assert.equal(Object.hasOwn(agents, "__proto__"), true);
    assert.equal(f.exports.resolveAgent(agents, "__proto__").prompt, "Custom prototype-named role.");
});

test("a model switch while createAgentSession is pending applies before the first prompt", async (t) => {
    const f = await fixture(t, { deferSessionFile: true });
    const creationGate = deferred();
    f.behaviors.push({ creationGate });
    const [record] = await f.start([{ task: "inspect", model: "test/original:low" }]);
    await until(() => f.children.length === 1);
    assert.equal(record.child, undefined);
    await f.manager.switchOnly(f.ctx, record.id, "test/selected:high");
    creationGate.resolve();
    await until(() => record.finished);
    assert.equal(f.children[0].model.id, "selected");
    assert.equal(f.children[0].thinkingLevel, "high");
});

test("concurrent model switches keep live state and persisted selection consistent", async (t) => {
    const f = await fixture(t);
    const promptGate = deferred();
    const setterGate = deferred();
    f.behaviors.push({ gate: promptGate, setterGate });
    const [record] = await f.start([{ task: "inspect", model: "test/original" }]);
    await until(() => f.children.length === 1 && f.children[0].promptText);
    const child = f.children[0];
    child.setModel = async (model) => { child.model = model; if (model.id === "first") await setterGate.promise; };
    const first = f.manager.switchOnly(f.ctx, record.id, "test/first");
    await until(() => child.model.id === "first");
    const second = f.manager.switchOnly(f.ctx, record.id, "test/second");
    await delay(5);
    setterGate.resolve();
    await Promise.all([first, second]);
    assert.equal(child.model.id, "second");
    assert.equal(record.modelSpec, "test/second");
    promptGate.resolve();
    await until(() => record.finished);
    const restored = new f.exports.SubagentManager({ sendMessage() {} });
    assert.equal((await restored.listAll(f.ctx))[0].modelSpec, "test/second");
    restored.shutdown();
});

test("a queued thinking-only update uses the preceding model selection", async (t) => {
    const f = await fixture(t);
    const promptGate = deferred();
    const setterGate = deferred();
    f.behaviors.push({ gate: promptGate, setterGate });
    const [record] = await f.start([{ task: "inspect", model: "test/original" }]);
    await until(() => f.children.length === 1 && f.children[0].promptText);
    const child = f.children[0];
    child.setModel = async (model) => { child.model = model; await setterGate.promise; };
    const modelUpdate = f.manager.switchOnly(f.ctx, record.id, "test/selected:low");
    await until(() => child.model.id === "selected");
    const thinkingUpdate = f.manager.switchOnly(f.ctx, record.id, undefined, "high");
    setterGate.resolve();
    await Promise.all([modelUpdate, thinkingUpdate]);
    assert.equal(record.modelSpec, "test/selected:low");
    assert.equal(child.model.id, "selected");
    assert.equal(child.thinkingLevel, "high");
    promptGate.resolve();
    await until(() => record.finished);
});

test("a failed model update does not poison the next queued update", async (t) => {
    const f = await fixture(t);
    const promptGate = deferred();
    f.behaviors.push({ gate: promptGate });
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => f.children.length === 1 && f.children[0].promptText);
    const child = f.children[0];
    child.setModel = async (model) => { if (model.id === "bad") throw new Error("mock authentication failed"); child.model = model; };
    const bad = f.manager.switchOnly(f.ctx, record.id, "test/bad");
    const good = f.manager.switchOnly(f.ctx, record.id, "test/good");
    await Promise.all([assert.rejects(bad, /mock authentication failed/), good]);
    assert.equal(record.modelSpec, "test/good");
    assert.equal(child.model.id, "good");
    promptGate.resolve();
    await until(() => record.finished);
});

test("session cleanup and resume wait for an in-flight model update", async (t) => {
    const f = await fixture(t);
    const promptGate = deferred();
    const setterGate = deferred();
    f.behaviors.push({ gate: promptGate, setterGate });
    const [record] = await f.start([{ task: "inspect" }]);
    await until(() => f.children.length === 1 && f.children[0].promptText);
    const child = f.children[0];
    child.setModel = async (model) => { child.model = model; await setterGate.promise; };
    const update = f.manager.switchOnly(f.ctx, record.id, "test/selected");
    await until(() => child.model.id === "selected");
    promptGate.resolve();
    await delay(5);
    assert.equal(record.finished, false);
    assert.equal(child.disposed, undefined);
    await assert.rejects(f.manager.resume(f.ctx, record.id, "too early"), /still running or stopping/);
    setterGate.resolve();
    await update;
    await until(() => record.finished);
    assert.equal(f.manager.tree.active, 0);
});

test("explicit search-tool selections do not silently grant bash access", async (t) => {
    const f = await fixture(t);
    mkdirSync(join(f.root, "agents"));
    writeFileSync(join(f.root, "agents", "search-only.md"), "---\ntools: read, grep, find, web_search, grep\n---\nSearch only.");
    const [record] = await f.start([{ task: "inspect", agent: "search-only" }]);
    await until(() => record.finished);
    assert.deepEqual(Array.from(f.children[0].selectedTools), ["read", "grep", "find", "web_search"]);
});

test("custom agent frontmatter supports Windows line endings", async (t) => {
    const f = await fixture(t);
    const parsed = f.exports.parseFrontmatter("---\r\nname: windows\r\ntools: [read, bash]\r\n---\r\nReview only.\r\n");
    assert.equal(parsed.data.name, "windows");
    assert.equal(parsed.body, "Review only.\n");
});
