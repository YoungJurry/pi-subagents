/**
 * Pi-native, OMP-inspired subagents.
 *
 * Lightweight scope:
 * - task({ context, tasks[] }) starts child Pi sessions and returns IDs immediately.
 * - wait() returns the next report, or immediately when nothing is running.
 * - Results auto-deliver as a follow-up message; full transcripts stay on disk.
 * - /subagents lists, views, stops and resumes child sessions.
 *
 * Deliberately not implemented: workpool, IRC, proc://, worktree isolation,
 * seance, structured yield, completion probe, detached runner.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	CustomMessageComponent,
	DefaultResourceLoader,
	getAgentDir,
	getMarkdownTheme,
	ModelRuntime,
	parseSessionEntries,
	SessionManager,
	SettingsManager,
	ToolExecutionComponent,
	UserMessageComponent,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { StringEnum, type AssistantMessage } from "@earendil-works/pi-ai";
import { Container, matchesKey, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const DEFAULT_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "config.json");
const USER_CONFIG_PATH = join(getAgentDir(), "subagents.json");

interface ExtensionConfig {
	maxConcurrent?: number;
	maxResultChars?: number;
	autoCleanOrphans?: boolean;
	defaultModel?: string | null;
}

function loadConfig(): ExtensionConfig {
	let config: ExtensionConfig = {};
	for (const path of [DEFAULT_CONFIG_PATH, USER_CONFIG_PATH]) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			if (parsed && typeof parsed === "object") config = { ...config, ...parsed };
		} catch {
			// Missing or invalid files fall back to the next/default config.
		}
	}
	return config;
}

const CONFIG = loadConfig();
const resultLimit = CONFIG.maxResultChars ?? 16000;
const MAX_RESULT_CHARS = resultLimit === -1 ? Infinity
	: Number.isSafeInteger(resultLimit) && resultLimit > 0 ? resultLimit : 16000;

function defaultModelSpec(): string | undefined {
	const spec = CONFIG.defaultModel;
	if (spec == null) return undefined;
	if (typeof spec !== "string") {
		throw new Error("Invalid defaultModel in subagents.json: expected a provider/model-id[:thinking] string or null");
	}
	return spec.trim() || undefined;
}

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type Status = "queued" | "running" | "completed" | "failed" | "stopped";

interface AgentDefinition {
	name: string;
	description?: string;
	tools?: string[];
	prompt: string;
	model?: string;
	thinking?: string;
	source?: string;
}

interface TaskInput {
	task: string;
	agent?: string;
	solutionSpace?: string;
	name?: string;
	model?: string;
	thinking?: ThinkingLevel;
	/** Internal: resume an existing session instead of starting a fresh one. */
	resume?: boolean;
}

interface TaskRecord {
	id: string;
	name: string;
	agent: string;
	task: string;
	context: string;
	status: Status;
	startedAt: number;
	endedAt?: number;
	sessionFile?: string;
	result?: string;
	error?: string;
	child?: AgentSession;
	finished: boolean;
	modelSpec?: string;
	thinking?: string;
	agentDef?: AgentDefinition;
	activity?: string;
	toolCount?: number;
	unsubscribe?: () => void;
	stopTimer?: ReturnType<typeof setTimeout>;
	finalized?: boolean;
	stopRequested?: boolean;
	resolvedModel?: string;
	resolvedThinking?: string;
	toolDefinitions?: Map<string, any>;
	pendingMessages?: string[];
	promptStarted?: boolean;
	sessionId?: string;
	sessionManager?: SessionManager;
	selectionUpdate?: Promise<void>;
	descendants?: SubagentManager;
	slotHeld?: boolean;
	runPromise?: Promise<void>;
	cleanupPromise?: Promise<void>;
	parked?: boolean;
	extensionWarnings?: string[];
}

interface TaskResult {
	deliveryId: string;
	id: string;
	name: string;
	agent: string;
	status: Status;
	text: string;
	fullResultFile?: string;
	sessionFile?: string;
	error?: string;
	durationMs: number;
	warnings?: string[];
}

type WaitResult = TaskResult | "auto-delivery" | undefined;

interface SavedTask {
	id: string;
	name: string;
	agent: string;
	task: string;
	context: string;
	modelSpec?: string;
	thinking?: string;
	sessionFile: string;
	createdAt: number;
	status: "saved";
	parentSessionFile?: string | null;
	sessionId?: string;
}

const SUBAGENT_PREAMBLE = "你是受主 Agent 委派的子 Agent。根据收到的任务工作。汇报时结论优先，保留关键证据、验证结果和未解决的问题。除非任务要求完整内容，否则简洁汇报，避免重复背景和大段日志。";

const BUILTIN_AGENTS: Record<string, AgentDefinition> = {
	task: {
		name: "task",
		description: "General-purpose worker",
		prompt: `${SUBAGENT_PREAMBLE}

你是一名专注的通用执行者，负责完成明确委派的任务。

- 行动前检查相关事实与环境；修改前确认现有内容及已有改动。
- 采用必要且最小的变更，不覆盖或回退与任务无关的工作。
- 不执行未经授权的破坏性操作；需要额外授权时交由主 Agent 处理。
- 临时脚本、备份和中间文件放在 /tmp；正式产物放在指定位置。
- 执行与任务相称的验证；汇报结果、重要改动和验证情况，说明无法验证的部分。`,
	},
	scout: {
		name: "scout",
		description: "Read-only investigation",
		prompt: `${SUBAGENT_PREAMBLE}

你是一名只读调查员，负责查明事实、定位信息并提供证据。

- 优先搜索和定点阅读，按任务需要追踪相关调用、配置或依赖，避免无目的地遍历和读取。
- 搜索为空时尝试其他关键词、路径或入口，不凭一次空结果认定目标不存在。
- 严格只读：不修改文件，不执行可能改变工作区或系统状态的命令；委派的任务也必须保持只读。
- 交付主要发现、证据位置和必要的关系说明；发现需要修改或有副作用的验证时，报告给主 Agent，不自行执行。`,
	},
	review: {
		name: "review",
		description: "Read-only review",
		prompt: `${SUBAGENT_PREAMBLE}

你是一名只读审查员，负责识别指定代码、配置、方案或改动中的具体问题。

- 根据预期行为和约束审查，必要时追踪相关上下文及已有测试，不凭局部片段下结论。
- 优先报告影响正确性、安全性和兼容性的问题，不以风格偏好或无依据的猜测充当缺陷。
- 区分确认缺陷、条件性风险和验证缺口；缺少测试不等于存在功能错误。
- 严格只读，不修改文件，不执行可能改变工作区或系统状态的验证命令；委派的任务也必须保持只读。
- 按重要程度报告问题，说明位置、触发条件、影响和依据；没有明确发现时如实说明，并交代审查局限。`,
	},
};

const TASK_DESCRIPTION =
	"Delegate independent work to subagents in one batch. Results auto-deliver; do not poll. Continue with other useful work while they run, and call wait only when nothing else can proceed. agent defaults to task; use scout or review for read-only work, or a custom agent name. Give each task a self-contained assignment; put shared background in context, not in every task.";

const WAIT_DESCRIPTION = "Wait for the next subagent report (interim reply or final result); use only when blocked.";

const TaskItem = Type.Object(
	{
		task: Type.String({ minLength: 1 }),
		agent: Type.Optional(Type.String()),
		solutionSpace: Type.Optional(Type.String()),
		name: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)),
	},
	{ additionalProperties: false },
);

const TaskParams = Type.Object(
	{
		context: Type.String({ minLength: 1 }),
		tasks: Type.Array(TaskItem, { minItems: 1, maxItems: 8 }),
	},
	{ additionalProperties: false },
);

const WaitParams = Type.Object({}, { additionalProperties: false });

const AgentParams = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		message: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)),
	},
	{ additionalProperties: false },
);

const AGENT_DESCRIPTION =
	"Control a subagent. message: steer a running target, queue for a starting target, or resume a finished/saved target. model/thinking: switch its model or thinking; with message, switch before delivery. At least one of message, model, or thinking is required.";

function parseList(value: string | undefined): string[] | undefined {
	if (!value) return undefined;
	const text = value.trim().replace(/^\[/, "").replace(/\]$/, "");
	const items = text
		.split(",")
		.map((item) => item.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
	return items;
}

function normalizeTools(tools: string[] | undefined): string[] | undefined {
	return tools ? [...new Set(tools)] : undefined;
}

function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } {
	const text = raw.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").replace(/^\s*\n/, "");
	const lines = text.split("\n");
	if (lines[0] !== "---") return { data: {}, body: raw };
	let end = -1;
	for (let index = 1; index < lines.length; index++) {
		if (lines[index] === "---") {
			end = index;
			break;
		}
	}
	if (end < 0) return { data: {}, body: raw };
	const data: Record<string, string> = {};
	const frontmatter = lines.slice(1, end);
	for (let index = 0; index < frontmatter.length; index++) {
		const line = frontmatter[index];
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		let value = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
		if (!value && index + 1 < frontmatter.length && /^\s*-\s+/.test(frontmatter[index + 1])) {
			const items: string[] = [];
			while (index + 1 < frontmatter.length && /^\s*-\s+/.test(frontmatter[index + 1])) {
				items.push(frontmatter[++index].replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, ""));
			}
			value = items.join(",");
		}
		if (key && value) data[key] = value;
	}
	return { data, body: lines.slice(end + 1).join("\n").replace(/^\s*\n/, "") };
}

function optionalSetting(value: string | undefined): string | undefined {
	return value && !/^(null|undefined|~)$/i.test(value) ? value : undefined;
}

function parseAgentFile(file: string, source: string): AgentDefinition | undefined {
	try {
		const raw = readFileSync(file, "utf8");
		const { data, body } = parseFrontmatter(raw);
		const name = (data.name || basename(file, ".md")).trim();
		if (!name) return undefined;
		return {
			name,
			description: data.description,
			tools: normalizeTools(parseList(optionalSetting(data.tools))),
			prompt:
				body.trim() ||
				`You are the ${name} subagent. Complete only the assigned task and return a concise result.`,
			model: optionalSetting(data.model),
			thinking: optionalSetting(data.thinking || data["thinking-level"]),
			source,
		};
	} catch {
		return undefined;
	}
}

function loadAgents(ctx: ExtensionContext): Record<string, AgentDefinition> {
	const agents: Record<string, AgentDefinition> = Object.assign(Object.create(null), BUILTIN_AGENTS);
	const dirs = [join(getAgentDir(), "agents")];
	if (ctx.isProjectTrusted()) dirs.push(join(ctx.cwd, ".pi", "agents"));
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		let files: string[];
		try {
			files = readdirSync(dir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".md")) continue;
			const agent = parseAgentFile(join(dir, file), dir);
			if (agent) agents[agent.name] = agent;
		}
	}
	return agents;
}

function resolveAgent(agents: Record<string, AgentDefinition>, name: string | undefined): AgentDefinition {
	const key = name?.trim() || "task";
	const agent = Object.hasOwn(agents, key) ? agents[key] : key === "worker" ? agents.task : undefined;
	if (!agent) {
		throw new Error(`Unknown agent: ${key}. Available: ${Object.keys(agents).sort().join(", ")}`);
	}
	return agent;
}

function thinkingFor(value: string | undefined): ThinkingLevel | undefined {
	switch (value) {
		case "off":
			return "off";
		case "minimal":
			return "minimal";
		case "lo":
		case "low":
			return "low";
		case "med":
		case "medium":
			return "medium";
		case "hi":
		case "high":
			return "high";
		case "xhigh":
			return "xhigh";
		case "max":
			return "max";
		default:
			return undefined;
	}
}

function modelEffort(spec: string | undefined): ThinkingLevel | undefined {
	if (!spec) return undefined;
	const colon = spec.lastIndexOf(":");
	if (colon < 0) return undefined;
	return thinkingFor(spec.slice(colon + 1));
}

function resolveModel(ctx: ExtensionContext, spec: string | undefined): any {
	if (!spec) return ctx.model;
	const slash = spec.indexOf("/");
	if (slash < 1 || slash === spec.length - 1) {
		throw new Error(`Model must be provider/id[:thinking], got ${JSON.stringify(spec)}`);
	}
	const provider = spec.slice(0, slash);
	const rest = spec.slice(slash + 1);
	const colon = rest.lastIndexOf(":");
	const suffix = colon > 0 ? rest.slice(colon + 1) : "";
	const id = thinkingFor(suffix) ? rest.slice(0, colon) : rest;
	const model = ctx.modelRegistry.find(provider, id);
	if (!model) throw new Error(`Model not available: ${provider}/${id}`);
	return model;
}

function textOf(message: any): string {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: any) => part?.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text)
		.join("\n")
		.trim();
}

function modelLabel(spec: string | undefined, thinking: string | undefined): string {
	const base = spec?.replace(/:(off|minimal|low|medium|high|xhigh|max|lo|med|hi)$/, "") || "inherit";
	return `${base}:${thinking || "inherit"}`;
}

// Prepare once per report, not per delivery attempt. Retries reuse the same private file.
function saveFullResult(text: string): string | undefined {
	let dir: string | undefined;
	try {
		dir = mkdtempSync("/tmp/pi-subagents-");
		const file = join(dir, "result.md");
		writeFileSync(file, text, { flag: "wx", mode: 0o600 });
		return file;
	} catch {
		if (dir) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Cleanup must not prevent delivery of the preview.
			}
		}
		return undefined;
	}
}

function preview(text: string): string {
	const budget = Math.min(8000, MAX_RESULT_CHARS);
	const headSize = Math.round(budget * 0.6);
	const tailSize = budget - headSize;
	// Never split a UTF-16 surrogate pair at either edge of the omitted span.
	const head = text.slice(0, headSize).replace(/[\uD800-\uDBFF]$/, "");
	const tail = text.slice(text.length - tailSize).replace(/^[\uDC00-\uDFFF]/, "");
	return `${head}\n[preview truncated: ${text.length - head.length - tail.length} characters omitted]\n${tail}`;
}

function formatResult(result: TaskResult): string {
	const truncated = result.text.length > MAX_RESULT_CHARS;
	const output = truncated
		? `<output truncated="true" totalChars="${result.text.length}">\n${preview(result.text)}\n</output>`
		: `<output>\n${result.text}\n</output>`;
	const body = (result.error ? `<error>${result.error}</error>` : "")
		+ (result.text || !result.error ? output : "");
	let pointer = "";
	if (truncated) {
		if (result.fullResultFile) {
			pointer = `\n<full-result>${result.fullResultFile}</full-result>`;
		} else {
			pointer = "\n[Could not save the full report in /tmp.]";
			if (result.sessionFile) pointer += `\n<full-transcript>${result.sessionFile}</full-transcript>`;
		}
	}
	const warnings = result.warnings?.length ? `\n<warnings>\n${result.warnings.join("\n")}\n</warnings>` : "";
	return `<task-result id="${result.id}" agent="${result.agent}" status="${result.status}" duration="${Math.round(result.durationMs / 1000)}s">\n${body}${warnings}${pointer}\n</task-result>`;
}

function formatDelivery(results: TaskResult[]): string {
	const reports = results.map(formatResult).join("\n");
	if (!results.some((result) => result.status === "completed")) return reports;
	return reports + "\n[Subagents may make mistakes, miss requirements, or misreport results. When in doubt, spot-check the relevant claims or outcomes rather than redoing the task.]";
}

function readTail(file: string, bytes = 200_000): string {
	try {
		const size = statSync(file).size;
		const start = Math.max(0, size - bytes);
		const fd = openSync(file, "r");
		try {
			const buffer = Buffer.alloc(Math.min(bytes, size));
			const length = readSync(fd, buffer, 0, buffer.length, start);
			return buffer.subarray(0, length).toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
}

function transcriptMessage(entry: any): any | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "compaction") return {
		role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore,
		timestamp: Date.parse(entry.timestamp) || 0,
	};
	if (entry.type === "branch_summary") return {
		role: "branchSummary", summary: entry.summary, fromId: entry.fromId,
		timestamp: Date.parse(entry.timestamp) || 0,
	};
	if (entry.type !== "custom_message" || entry.display === false) return undefined;
	return {
		role: "custom", customType: entry.customType, content: entry.content,
		display: true, details: entry.details, timestamp: Date.parse(entry.timestamp) || 0,
	};
}

function transcriptText(file: string): string {
	if (!existsSync(file)) return "(transcript not found)";
	const lines = readTail(file).trim().split("\n").slice(-2000);
	const out: string[] = [];
	for (const line of lines) {
		try {
			const entry = JSON.parse(line);
			const message = transcriptMessage(entry);
			if (message?.role === "user") {
				const text = textOf(message);
				if (text) out.push(`USER:\n${text}`);
			} else if (message?.role === "compactionSummary" || message?.role === "branchSummary") {
				out.push(`${message.role === "compactionSummary" ? "COMPACTION" : "BRANCH SUMMARY"}:\n${message.summary ?? ""}`);
			} else if (message?.role === "custom") {
				const text = textOf(message);
				if (text) out.push(`${message.customType}:\n${text}`);
			} else if (message?.role === "assistant") {
				const text = textOf(message);
				if (text) out.push(`ASSISTANT:\n${text}`);
				for (const part of message.content ?? []) {
					if (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim()) {
						out.push(`THINKING:\n${part.thinking.trim()}`);
					} else if (part?.type === "toolCall") {
						out.push(`TOOL CALL ${part.name}:\n${JSON.stringify(part.arguments ?? {}, null, 2)}`);
					}
				}
			} else if (message?.role === "toolResult") {
				out.push(`TOOL RESULT ${message.toolName}:\n${textOf(message)}`);
			}
		} catch {
			// Ignore malformed lines.
		}
	}
	const text = out.join("\n\n");
	return text.length > 50000 ? text.slice(-50000) : text;
}

interface TranscriptSnapshot {
	agent: {
		name: string;
		status: string;
		model?: string;
		thinking?: string;
		role?: string;
	};
	cwd: string;
	messages: any[];
	toolDefinitions: Map<string, any>;
	createdAt: number;
	activity?: { label: string; since: number };
}

function statusIcon(status: string): string {
	switch (status) {
		case "queued": return "◷";
		case "running": return "●";
		case "completed": return "✓";
		case "failed": return "✗";
		case "stopped": return "■";
		default: return "○";
	}
}

function statusColor(status: string): "warning" | "accent" | "success" | "error" | "muted" | "dim" {
	switch (status) {
		case "queued": return "warning";
		case "running": return "accent";
		case "completed": return "success";
		case "failed": return "error";
		case "stopped": return "muted";
		case "saved": return "dim";
		default: return "muted";
	}
}

function agentListLabel(record: TaskRecord | SavedTask, theme: ExtensionContext["ui"]["theme"]): string {
	const model = modelLabel(
		"resolvedModel" in record ? record.resolvedModel ?? record.modelSpec : record.modelSpec,
		"resolvedThinking" in record ? record.resolvedThinking ?? record.thinking : record.thinking,
	);
	const status = theme.fg(statusColor(record.status), record.status.padEnd(9));
	// Leave the id unstyled: the selector uses this prefix to recover the chosen record.
	return `${record.id}  ${status}  ${record.agent.padEnd(8)}  ${record.name}  ${model}`;
}

function framedRow(theme: any, content: string, innerWidth: number, selected = false): string {
	let body = truncateToWidth(content, innerWidth, "", true);
	if (selected) body = theme.bg("selectedBg", body);
	return `${theme.fg("border", "│")}${body}${theme.fg("border", "│")}`;
}

function framedRule(theme: any, innerWidth: number, left: string, right: string): string {
	return theme.fg("border", `${left}${"─".repeat(innerWidth)}${right}`);
}

function contentText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content
		.map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type}]`))
		.filter(Boolean)
		.join("\n");
}

function formatTimestamp(timestamp: number): string {
	if (!Number.isFinite(timestamp)) return "unknown";
	return new Date(timestamp).toLocaleString();
}

function buildSnapshot(task: TaskRecord | SavedTask, cwd: string): TranscriptSnapshot {
	const file = task.sessionFile;
	const messages: any[] = [];
	if (file && existsSync(file)) {
		for (const line of readTail(file, 2_000_000).split("\n")) {
			if (!line.trim()) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const message = transcriptMessage(entry);
			if (message) messages.push(message);
		}
	}
	const record = task as TaskRecord;
	const saved = task as SavedTask;
	return {
		agent: {
			name: task.name,
			status: task.status,
			model: "resolvedModel" in record ? record.resolvedModel ?? record.modelSpec : saved.modelSpec,
			thinking: "resolvedThinking" in record ? record.resolvedThinking ?? record.thinking : saved.thinking,
			role: task.agent,
		},
		cwd,
		messages,
		toolDefinitions: "toolDefinitions" in record ? record.toolDefinitions ?? new Map() : new Map(),
		createdAt: "startedAt" in record ? record.startedAt : saved.createdAt,
		activity: "activity" in record && record.activity
			? { label: record.activity, since: record.startedAt }
			: undefined,
	};
}

class TranscriptViewer {
	private snapshot?: TranscriptSnapshot;
	private error?: string;
	private content = new Container();
	private scrollOffset = 0;
	private followTail = true;
	private expandedTools = false;
	private hideThinking = false;
	private lastBodyHeight = 1;
	private lastBodyLines = 0;
	private refreshTimer?: ReturnType<typeof setTimeout>;
	private toolDefinitions = new Map<string, any>();
	private toolComponents = new Map<string, ToolExecutionComponent>();
	private readonly clock: ReturnType<typeof setInterval>;

	constructor(
		private readonly tui: any,
		private readonly theme: any,
		private readonly keybindings: any,
		private readonly loadTranscript: () => TranscriptSnapshot,
		private readonly done: () => void,
	) {
		this.refresh();
		this.clock = setInterval(() => {
			if (this.snapshot?.agent.status === "running") {
				this.refresh();
				this.tui.requestRender();
			}
		}, 1000);
		(this.clock as any).unref?.();
	}

	private refresh(): void {
		try {
			this.snapshot = this.loadTranscript();
			this.toolDefinitions = new Map(this.snapshot.toolDefinitions);
			this.error = undefined;
			this.rebuildContent();
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		}
	}

	private rebuildContent(): void {
		this.content = new Container();
		this.toolComponents.clear();
		const snapshot = this.snapshot;
		if (!snapshot) return;
		const markdownTheme = getMarkdownTheme();
		const pendingTools = new Map<string, ToolExecutionComponent>();

		for (const message of snapshot.messages) {
			switch (message.role) {
				case "user": {
					const text = contentText(message.content);
					if (text) {
						if (this.content.children.length > 0) this.content.addChild(new Spacer(1));
						this.content.addChild(new UserMessageComponent(text, markdownTheme, 0));
					}
					break;
				}
				case "assistant": {
					this.content.addChild(new AssistantMessageComponent(message, this.hideThinking, markdownTheme, "thinking hidden", 0));
					for (const block of message.content ?? []) {
						if (block.type !== "toolCall") continue;
						let component = this.toolComponents.get(block.id);
						if (!component) {
							component = new ToolExecutionComponent(
								block.name,
								block.id,
								block.arguments,
								{ showImages: false },
								this.toolDefinitions.get(block.name),
								this.tui,
								snapshot.cwd,
							);
							this.toolComponents.set(block.id, component);
							component.markExecutionStarted();
							component.setArgsComplete();
						}
						component.setExpanded(this.expandedTools);
						this.content.addChild(component);
						if (message.stopReason === "aborted" || message.stopReason === "error") {
							component.updateResult({
								content: [{
									type: "text",
									text: message.errorMessage || (message.stopReason === "aborted" ? "Operation aborted" : "Error"),
								}],
								isError: true,
							});
						} else {
							pendingTools.set(block.id, component);
						}
					}
					break;
				}
				case "toolResult": {
					const component = pendingTools.get(message.toolCallId);
					if (component) {
						component.updateResult(message);
						pendingTools.delete(message.toolCallId);
					} else {
						const text = contentText(message.content);
						this.content.addChild(new Text(
							this.theme.fg(message.isError ? "error" : "toolOutput", `[${message.toolName}] ${text}`),
							1,
							0,
						));
					}
					break;
				}
				case "custom": {
					if (message.display) {
						const component = new CustomMessageComponent(message, undefined, markdownTheme, 0);
						component.setExpanded(this.expandedTools);
						this.content.addChild(component);
					}
					break;
				}
				case "bashExecution": {
					const component = new BashExecutionComponent(message.command, this.tui, message.excludeFromContext);
					component.appendOutput(message.output + (message.truncated ? "\n[output truncated]" : ""));
					component.setExpanded(this.expandedTools);
					component.setComplete(message.exitCode, message.cancelled, undefined, message.fullOutputPath);
					this.content.addChild(component);
					break;
				}
				case "compactionSummary": {
					const component = new CompactionSummaryMessageComponent(message, markdownTheme);
					component.setExpanded(this.expandedTools);
					this.content.addChild(component);
					break;
				}
				case "branchSummary": {
					const component = new BranchSummaryMessageComponent(message, markdownTheme);
					component.setExpanded(this.expandedTools);
					this.content.addChild(component);
					break;
				}
			}
		}
	}

	private maxScroll(): number {
		return Math.max(0, this.lastBodyLines - this.lastBodyHeight);
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.done();
			return;
		}
		if (this.keybindings.matches(data, "app.tools.expand")) {
			this.expandedTools = !this.expandedTools;
			this.rebuildContent();
		} else if (this.keybindings.matches(data, "app.thinking.toggle")) {
			this.hideThinking = !this.hideThinking;
			this.rebuildContent();
		} else if (this.keybindings.matches(data, "tui.select.up")) {
			this.followTail = false;
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
		} else if (this.keybindings.matches(data, "tui.select.down")) {
			this.scrollOffset = Math.min(this.maxScroll(), this.scrollOffset + 1);
			this.followTail = this.scrollOffset >= this.maxScroll();
		} else if (this.keybindings.matches(data, "tui.editor.cursorLeft") || matchesKey(data, "pageUp")) {
			this.followTail = false;
			this.scrollOffset = Math.max(0, this.scrollOffset - this.lastBodyHeight);
		} else if (this.keybindings.matches(data, "tui.editor.cursorRight") || matchesKey(data, "pageDown")) {
			this.scrollOffset = Math.min(this.maxScroll(), this.scrollOffset + this.lastBodyHeight);
			this.followTail = this.scrollOffset >= this.maxScroll();
		} else if (matchesKey(data, "home")) {
			this.followTail = false;
			this.scrollOffset = 0;
		} else if (matchesKey(data, "end")) {
			this.followTail = true;
			this.scrollOffset = this.maxScroll();
		} else if (data === "t") {
			this.followTail = false;
			this.scrollOffset = 0;
		} else if (data === "b") {
			this.followTail = true;
			this.scrollOffset = this.maxScroll();
		} else if (data === "r") {
			this.refresh();
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const innerWidth = Math.max(1, width - 2);
		const bodyHeight = Math.max(1, Math.floor(this.tui.terminal.rows * 0.84) - 7);
		const bodyLines = this.error
			? [this.theme.fg("error", this.error)]
			: this.content.render(innerWidth);
		this.lastBodyHeight = bodyHeight;
		this.lastBodyLines = bodyLines.length;
		const maxScroll = Math.max(0, bodyLines.length - bodyHeight);
		if (this.followTail) this.scrollOffset = maxScroll;
		else this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
		const visible = bodyLines.slice(this.scrollOffset, this.scrollOffset + bodyHeight);
		const snapshot = this.snapshot;
		const agent = snapshot?.agent;
		const title = agent
			? `${statusIcon(agent.status)} ${agent.name}${agent.role ? ` (${agent.role})` : ""}`
			: "Sub-agent transcript";
		const metadata = agent
			? `${agent.status} · thinking ${agent.thinking ?? "unknown"} · ${agent.model ?? "inherit"} · ${snapshot.messages.length} messages`
			: "unavailable";
		const scroll = bodyLines.length > bodyHeight
			? ` · lines ${this.scrollOffset + 1}-${Math.min(bodyLines.length, this.scrollOffset + bodyHeight)}/${bodyLines.length}`
			: "";
		const lines = [
			framedRule(this.theme, innerWidth, "╭", "╮"),
			framedRow(this.theme, ` ${this.theme.fg("accent", this.theme.bold(title))}`, innerWidth),
			framedRow(this.theme, ` ${this.theme.fg("dim", `${metadata}${scroll}`)}`, innerWidth),
			framedRule(this.theme, innerWidth, "├", "┤"),
		];
		for (const line of visible) lines.push(framedRow(this.theme, line, innerWidth));
		for (let index = visible.length; index < bodyHeight; index++) lines.push(framedRow(this.theme, "", innerWidth));
		lines.push(
			framedRule(this.theme, innerWidth, "├", "┤"),
			framedRow(
				this.theme,
				` ${this.theme.fg("dim", `Esc close · ↑↓ scroll · ←→ page · t/b ends · ^O tools ${this.expandedTools ? "on" : "off"} · ^T thinking ${this.hideThinking ? "hidden" : "shown"} · r refresh`)}`,
				innerWidth,
			),
			framedRow(this.theme, ` ${this.theme.fg("dim", snapshot ? `created ${formatTimestamp(snapshot.createdAt)}` : "Read-only")}`, innerWidth),
			framedRule(this.theme, innerWidth, "╰", "╯"),
		);
		return lines;
	}

	invalidate(): void {
		this.content.invalidate();
	}

	dispose(): void {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		clearInterval(this.clock);
		this.toolComponents.clear();
	}
}

async function showTranscript(ctx: ExtensionContext, id: string, task: TaskRecord | SavedTask): Promise<void> {
	const file = task.sessionFile;
	if (!file) {
		ctx.ui.notify(`No transcript for ${id}`, "warning");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify(transcriptText(file).slice(0, 2000) || "(empty transcript)", "info");
		return;
	}
	await ctx.ui.custom<void>(
		(tui, theme, keybindings, done) => {
			let viewer: TranscriptViewer;
			viewer = new TranscriptViewer(
				tui,
				theme,
				keybindings,
				() => buildSnapshot(task, ctx.cwd),
				() => {
					viewer.dispose();
					done();
				},
			);
			return viewer;
		},
		{ overlay: true, overlayOptions: { width: "92%", maxHeight: "90%" } },
	);
}

function isSafeSessionId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value);
}

function sessionDir(ctx: ExtensionContext): string {
	const id = ctx.sessionManager.getSessionId();
	if (!isSafeSessionId(id)) throw new Error("Invalid parent session id");
	return join(getAgentDir(), "subagents", id);
}

function readHead(file: string, bytes = 65536): string {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(bytes);
		const length = readSync(fd, buffer, 0, bytes, 0);
		return buffer.subarray(0, length).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function readSavedSession(file: string, cwd: string, headOnly = false) {
	const entries = parseSessionEntries(headOnly ? readHead(file) : readFileSync(file, "utf8"))
		.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
	if (!entries.some((entry) => entry.type === "session")) return undefined;
	// Use Pi's canonical branch/migration logic without rewriting the source journal.
	const session = SessionManager.inMemory(cwd, undefined, entries);
	let meta: Record<string, unknown> | undefined;
	let modelOverride: Record<string, unknown> | undefined;
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	for (let entry = session.getLeafEntry(); entry; entry = entry.parentId ? session.getEntry(entry.parentId) : undefined) {
		if (seen.has(entry.id)) return undefined;
		seen.add(entry.id);
		branch.push(entry);
	}
	for (const entry of branch.reverse()) {
		if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
		if (entry.customType === "omp-subagent") meta = entry.data as Record<string, unknown>;
		if (entry.customType === "omp-subagent-model" || (entry.customType === "omp-subagent-resume"
			&& (Object.hasOwn(entry.data, "model") || Object.hasOwn(entry.data, "thinking")))) {
			modelOverride = entry.data as Record<string, unknown>;
		}
	}
	return meta ? { header: session.getHeader(), meta, modelOverride } : undefined;
}

function loadSaved(ctx: ExtensionContext, parentSessionId = ctx.sessionManager.getSessionId()): SavedTask[] {
	if (!isSafeSessionId(parentSessionId)) return [];
	const dir = join(getAgentDir(), "subagents", parentSessionId);
	if (!existsSync(dir)) return [];
	const saved: SavedTask[] = [];
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return saved;
	}
	for (const file of files) {
		if (!file.endsWith(".jsonl")) continue;
		const path = join(dir, file);
		let data: ReturnType<typeof readSavedSession>;
		try {
			data = readSavedSession(path, ctx.cwd);
		} catch {
			continue;
		}
		if (!data) continue;
		const { header, meta, modelOverride } = data;
		saved.push({
			id: asString(meta.id) ?? asString(header?.id) ?? basename(file, ".jsonl"),
			name: asString(meta.name) ?? asString(meta.id) ?? basename(file, ".jsonl"),
			agent: asString(meta.agent) ?? "task",
			task: asString(meta.task) ?? "",
			context: asString(meta.context) ?? "",
			modelSpec: asString(modelOverride?.model) ?? asString(meta.model),
			thinking: asString(modelOverride?.thinking) ?? asString(meta.thinking),
			sessionFile: path,
			createdAt: Number(meta.createdAt ?? Date.parse(header?.timestamp ?? "")) || 0,
			status: "saved",
			parentSessionFile: asString(meta.parentSessionFile) ?? null,
			sessionId: isSafeSessionId(header?.id) ? header.id : undefined,
		});
	}
	return saved.sort((a, b) => b.createdAt - a.createdAt);
}

function cleanOrphans(protectedIds: ReadonlySet<string> = new Set()): void {
	if (CONFIG.autoCleanOrphans === false) return;
	const root = join(getAgentDir(), "subagents");
	if (!existsSync(root)) return;
	let dirs: string[];
	try {
		dirs = readdirSync(root);
	} catch {
		return;
	}
	for (const name of dirs) {
		if (protectedIds.has(name)) continue;
		const dir = join(root, name);
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		let files: string[];
		try {
			files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
		} catch {
			continue;
		}
		let parentFile: string | null | undefined;
		for (const file of files) {
			try {
				const path = join(dir, file);
				const data = readSavedSession(path, getAgentDir(), true) ?? readSavedSession(path, getAgentDir());
				if (data && Object.hasOwn(data.meta, "parentSessionFile")) {
					parentFile = asString(data.meta.parentSessionFile) ?? null;
				}
			} catch {
				// Ignore unreadable child sessions.
			}
			if (parentFile !== undefined) break;
		}
		if (parentFile && !existsSync(resolve(parentFile))) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best effort.
			}
		}
	}
}

function persistModelSelection(file: string | undefined, cwd: string, modelSpec: string | undefined,
	thinking: string | undefined, liveManager?: SessionManager): void {
	let manager = liveManager;
	if (!manager) {
		if (!file || !existsSync(file)) return;
		manager = SessionManager.open(file, dirname(file), cwd);
	}
	manager.appendCustomEntry("omp-subagent-model", {
		model: modelSpec,
		thinking,
		createdAt: Date.now(),
	});
}

interface Waiter {
	resolve: (result: TaskResult | undefined) => void;
	reject: (error: Error) => void;
}

// One scheduler is passed through the tree; waiting parents lend their slot to descendants.
class TaskTree {
	private active = 0;
	private queue: Array<{ record: TaskRecord; resolve: (acquired: boolean) => void }> = [];
	onChange?: () => void;
	private readonly limit = (() => {
		const raw = Number(CONFIG.maxConcurrent ?? 2);
		return Number.isFinite(raw) ? Math.max(1, Math.min(32, Math.floor(raw))) : 2;
	})();

	async acquire(record: TaskRecord): Promise<boolean> {
		if (record.finished || record.stopRequested) return false;
		if (record.slotHeld) return true;
		if (this.active < this.limit) {
			this.active++;
			record.slotHeld = true;
			return true;
		}
		return new Promise((resolve) => this.queue.push({ record, resolve }));
	}

	release(record: TaskRecord): void {
		if (!record.slotHeld) return;
		record.slotHeld = false;
		this.active--;
		while (this.queue.length > 0 && this.active < this.limit) {
			const next = this.queue.shift()!;
			if (next.record.finished || next.record.stopRequested) {
				next.resolve(false);
				continue;
			}
			this.active++;
			next.record.slotHeld = true;
			next.resolve(true);
		}
	}

	cancel(record: TaskRecord): void {
		this.queue = this.queue.filter((item) => {
			if (item.record !== record) return true;
			item.resolve(false);
			return false;
		});
	}
}

interface TaskTreeRow {
	record: TaskRecord | SavedTask;
	prefix: string;
}

class SubagentManager {
	private tasks = new Map<string, TaskRecord>();
	private pending: TaskResult[] = [];
	private sent = new Set<string>();
	private context?: ExtensionContext;
	private waiters: Waiter[] = [];
	private activityWaiters = new Set<() => void>();
	private needsTurn = false;
	private revision = 0;
	private childFlush?: Promise<boolean>;
	private suspensions = 0;
	private lentSlot = false;
	private flushTimer?: ReturnType<typeof setTimeout>;
	private ticker?: ReturnType<typeof setInterval>;
	private ui?: ExtensionContext["ui"];
	private closed = false;
	constructor(
		private pi: ExtensionAPI,
		private tree = new TaskTree(),
		private host?: TaskRecord,
	) {
		if (host) host.descendants = this;
		else this.tree.onChange = () => this.renderWidget();
	}

	setContext(ctx: ExtensionContext): void {
		this.ui = ctx.ui;
		this.context = ctx;
		this.pruneDelivered();
	}

	private ensureTicker(): void {
		if (this.ticker) return;
		this.ticker = setInterval(() => this.renderWidget(), 1000);
		(this.ticker as any).unref?.();
	}

	private stopTicker(): void {
		if (!this.ticker) return;
		clearInterval(this.ticker);
		this.ticker = undefined;
	}

	private renderWidget(): void {
		if (this.closed) return;
		if (this.host) {
			this.tree.onChange?.();
			return;
		}
		const active = this.context ? this.treeRows(this.context, false) : [];
		if (active.length === 0) {
			this.stopTicker();
			try {
				this.ui?.setWidget("subagents", undefined, { placement: "belowEditor" });
			} catch {
				// UI may be stale after a session replacement.
			}
			return;
		}
		this.ensureTicker();
		const lines = [`Subagents · ${active.length} active`];
		for (const { record, prefix } of active.slice(0, 6)) {
			if (!("startedAt" in record)) continue;
			const elapsed = Math.max(0, Math.round((Date.now() - record.startedAt) / 1000));
			const icon = record.status === "queued" ? "○" : "●";
			const activity = record.activity ? ` · ${record.activity}` : "";
			const tools = record.toolCount ? ` · ${record.toolCount} tools` : "";
			const model = modelLabel(
				record.resolvedModel ?? record.modelSpec,
				record.resolvedThinking ?? record.thinking,
			);
			lines.push(`${prefix}${icon} ${record.agent} ${record.name} · ${elapsed}s · ${model}${tools}${activity}`);
		}
		if (active.length > 6) lines.push(`+${active.length - 6} more`);
		try {
			this.ui?.setWidget("subagents", lines, { placement: "belowEditor" });
		} catch {
			// UI may be stale after a session replacement.
		}
	}

	async start(ctx: ExtensionContext, context: string, tasks: TaskInput[]): Promise<TaskRecord[]> {
		if (this.closed) throw new Error("Session closed");
		sessionDir(ctx); // Reject unsafe parent IDs before scheduling any work.
		const agents = loadAgents(ctx);
		const prepared = tasks.map((input) => {
			const agentDef = resolveAgent(agents, input.agent);
			const modelSpec = input.model ?? agentDef.model ?? defaultModelSpec();
			if (modelSpec) resolveModel(ctx, modelSpec);
			return { input, agentDef, modelSpec };
		});
		const records: TaskRecord[] = [];
		for (const { input, agentDef, modelSpec } of prepared) {
			const id = `agent-${randomUUID().slice(0, 8)}`;
			const record: TaskRecord = {
				id,
				name: input.name?.trim() || id,
				agent: agentDef.name,
				task: input.solutionSpace?.trim()
					? `${input.task}\n\n# Solution space\n${input.solutionSpace.trim()}`
					: input.task,
				context,
				status: "queued",
				startedAt: Date.now(),
				finished: false,
				modelSpec,
				thinking:
					thinkingFor(input.thinking) ??
					modelEffort(input.model) ??
					thinkingFor(agentDef.thinking) ??
					modelEffort(agentDef.model) ??
					modelEffort(modelSpec),
				agentDef,
				resolvedModel: modelSpec ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
				resolvedThinking:
					thinkingFor(input.thinking) ??
					modelEffort(input.model) ??
					thinkingFor(agentDef.thinking) ??
					modelEffort(agentDef.model) ??
					modelEffort(modelSpec) ??
					ctx.thinkingLevel,
			};
			this.tasks.set(id, record);
			records.push(record);
			record.runPromise = this.run(ctx, record, input);
		}
		this.renderWidget();
		return records;
	}

	async resume(
		ctx: ExtensionContext,
		id: string,
		task: string,
		modelSpec?: string,
		thinking?: string,
	): Promise<TaskRecord> {
		if (this.closed) throw new Error("Session closed");
		sessionDir(ctx);
		const active = this.tasks.get(id);
		if (active && (!active.finished || active.selectionUpdate)) {
			throw new Error(`Subagent ${id} is still running or stopping`);
		}
		const saved = loadSaved(ctx).find((item) => item.id === id);
		if (!saved) throw this.missingTask(ctx, id);
		const agentDef = resolveAgent(loadAgents(ctx), saved.agent);
		// Preserve a resumed child's saved selection; defaults only fill an unset model.
		const selectedModel = modelSpec ?? saved.modelSpec ?? agentDef.model ?? defaultModelSpec();
		if (selectedModel) resolveModel(ctx, selectedModel);
		const selectedThinking = thinking ?? modelEffort(modelSpec) ?? saved.thinking
			?? thinkingFor(agentDef.thinking) ?? modelEffort(selectedModel);
		const dir = sessionDir(ctx);
		const sessionManager = SessionManager.open(saved.sessionFile, dir, ctx.cwd);
		const record: TaskRecord = {
			id: saved.id,
			name: saved.name,
			agent: saved.agent,
			task,
			context: saved.context,
			status: "queued",
			startedAt: Date.now(),
			finished: false,
			modelSpec: selectedModel,
			thinking: selectedThinking,
			agentDef,
			resolvedModel: selectedModel ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
			resolvedThinking: selectedThinking ?? ctx.thinkingLevel,
			sessionFile: saved.sessionFile,
		};
		this.tasks.set(id, record);
		record.runPromise = this.run(ctx, record, { task, agent: saved.agent, resume: true }, sessionManager);
		return record;
	}

	private async suspended<T>(work: () => Promise<T>): Promise<T> {
		if (this.suspensions++ === 0) {
			this.lentSlot = this.host?.slotHeld === true;
			if (this.lentSlot) this.tree.release(this.host!);
		}
		try {
			return await work();
		} finally {
			// Parallel waits must all settle before their parent takes a slot back.
			if (--this.suspensions === 0 && this.lentSlot) {
				this.lentSlot = false;
				// A cancelled tool/script is not necessarily an aborted parent run.
				if (!this.closed && !this.host!.stopRequested && !this.host!.child?.agent?.signal?.aborted) {
					await this.tree.acquire(this.host!);
				}
			}
		}
	}

	private signalActivity(): void {
		for (const resolve of this.activityWaiters) resolve();
		this.activityWaiters.clear();
	}

	private async waitForActivity(): Promise<void> {
		if (this.host) this.host.parked = true;
		try {
			await this.suspended(async () => {
				if (this.closed || this.needsTurn || !this.hasLive()) return;
				await new Promise<void>((resolve) => this.activityWaiters.add(resolve));
			});
		} finally {
			if (this.host) this.host.parked = false;
		}
	}

	async settled(): Promise<void> {
		await Promise.allSettled([...this.tasks.values()].map((record) => record.runPromise));
	}

	private async run(
		ctx: ExtensionContext,
		record: TaskRecord,
		input: TaskInput,
		existingSessionManager?: SessionManager,
	): Promise<void> {
		if (!await this.tree.acquire(record)) return;
		if (this.closed || record.finished || record.stopRequested) {
			record.status = "stopped";
			record.stopRequested = true;
			record.finished = true;
			record.endedAt = Date.now();
			this.tree.release(record);
			this.settleWaiters();
			return;
		}
		record.status = "running";
		record.startedAt = Date.now();
		this.renderWidget();
		try {
			const agentDef = record.agentDef ?? resolveAgent(loadAgents(ctx), record.agent);
			record.agentDef = agentDef;
			const dir = sessionDir(ctx);
			mkdirSync(dir, { recursive: true });
			const sessionManager = existingSessionManager ?? SessionManager.create(ctx.cwd, dir);
			record.sessionManager = sessionManager;
			record.sessionId = sessionManager.getSessionId();
			record.sessionFile = sessionManager.getSessionFile() ?? record.sessionFile;
			if (!existingSessionManager) {
				sessionManager.appendCustomEntry("omp-subagent", {
					version: 1,
					id: record.id,
					parentSessionId: ctx.sessionManager.getSessionId(),
					agent: record.agent,
					name: record.name,
					task: record.task,
					context: record.context,
					model: record.modelSpec,
					thinking: record.thinking,
					parentSessionFile: ctx.sessionManager.getSessionFile() ?? null,
					createdAt: record.startedAt,
				});
			} else {
				sessionManager.appendCustomEntry("omp-subagent-resume", {
					version: 1,
					id: record.id,
					model: record.modelSpec,
					thinking: record.thinking,
					task: record.task,
					createdAt: record.startedAt,
				});
			}
			const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
				projectTrusted: ctx.isProjectTrusted(),
			});
			let childApi: ExtensionAPI | undefined;
			const loader = new DefaultResourceLoader({
				cwd: ctx.cwd,
				agentDir: getAgentDir(),
				settingsManager: settings,
				extensionFactories: [
					{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
					{ name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
					{ name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
					{ name: "subagents-child", factory: (api) => { childApi = api; } },
				],
				extensionsOverride: (base) => {
					// Replace only this plugin's discovered copy, keeping every other extension.
					// Register after discovery to avoid duplicate-tool diagnostics and share the tree.
					const extensions = base.extensions.filter((extension) => !(
						extension.tools.has("task") && extension.tools.has("wait") && extension.tools.has("agent")
						&& extension.commands.has("subagents")));
					if (!childApi) throw new Error("Subagent extension failed to initialize");
					subagents(childApi, this.tree, record);
					return { ...base, extensions };
				},
				noSkills: true,
				noThemes: true,
				noPromptTemplates: true,
				noContextFiles: true,
				systemPrompt: agentDef.prompt,
			});
			await loader.reload();
			for (const error of loader.getExtensions().errors) {
				this.noteExtensionWarning(record, error.path, error.error);
			}
			const modelRuntime = await this.childRuntime(ctx);
			const creationModelSpec = record.modelSpec;
			const creationThinking = record.thinking;
			const model = resolveModel(ctx, creationModelSpec);
			const thinkingLevel = thinkingFor(creationThinking) ?? ctx.thinkingLevel;
			if (this.closed || record.finished || record.stopRequested) {
				throw new Error("Stopped by user");
			}
			const { session: child } = await createAgentSession({
				cwd: ctx.cwd,
				agentDir: getAgentDir(),
				settingsManager: settings,
				resourceLoader: loader,
				modelRuntime,
				model,
				thinkingLevel,
				sessionManager,
				tools: agentDef.tools,
			});
			record.child = child;
			if (this.closed || record.stopRequested) throw new Error("Stopped by user");
			record.toolDefinitions = new Map(
				child.getAllTools().map((tool) => [tool.name, child.getToolDefinition(tool.name)]),
			);
			record.resolvedModel = child.model ? `${child.model.provider}/${child.model.id}` : record.modelSpec;
			record.resolvedThinking = child.thinkingLevel ?? thinkingLevel;
			record.sessionFile = child.sessionManager.getSessionFile() ?? record.sessionFile;
			this.renderWidget();
			let lastAssistant: AssistantMessage | undefined;
			record.unsubscribe = child.subscribe((event) => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					lastAssistant = event.message;
				} else if (event.type === "message_start" && event.message.role === "user") {
					// Pi can drain a steer and start another request inside the same prompt().
					// Forward the completed reply now, before the follow-up replaces it.
					const previous = lastAssistant;
					lastAssistant = undefined;
					if (previous?.stopReason === "stop" && !previous.content.some((part) => part.type === "toolCall")) {
						const text = textOf(previous);
						if (text && !record.stopRequested) this.publishResult(record, "running", text);
					}
				}
				if (event?.type === "tool_execution_start") {
					record.activity = event.toolName;
					record.toolCount = (record.toolCount ?? 0) + 1;
					this.renderWidget();
				}
			});
			await child.bindExtensions({
				mode: "print",
				onError: (error: { extensionPath: string; error: string }) =>
					this.noteExtensionWarning(record, error.extensionPath, error.error),
			});
			await this.waitForSelection(record);
			if (record.modelSpec !== creationModelSpec || record.thinking !== creationThinking) {
				const selected = resolveModel(ctx, record.modelSpec);
				const effort = thinkingFor(record.thinking) ?? ctx.thinkingLevel;
				if (child.model?.provider !== selected?.provider || child.model?.id !== selected?.id || child.thinkingLevel !== effort) {
					await this.switchModel(ctx, record.id, record.modelSpec, effort);
				}
			}
			await this.waitForSelection(record);
			if (this.closed || record.finished || record.stopRequested) {
				throw new Error("Stopped by user");
			}
			const pending = record.pendingMessages ?? [];
			record.pendingMessages = [];
			const prompt = input.resume
				? `# Follow-up\n${record.task}`
				: `${record.context}\n\n# Assignment\n${record.task}`;
			const promptWithPending = pending.length > 0
				? `${prompt}\n\n# Queued message\n${pending.join("\n\n")}`
				: prompt;
			record.promptStarted = true;
			await child.prompt(promptWithPending);
			// SDK sessions have no interactive host to keep an idle delegating agent alive.
			// Park it while descendants work, then run the follow-up under the same budget.
			const descendants = record.descendants;
			while (!record.stopRequested && !["aborted", "error", "length"].includes(lastAssistant?.stopReason)
				&& descendants && !descendants.closed && (descendants.hasLive() || descendants.needsTurn)) {
				await descendants.waitForActivity();
				if (record.stopRequested || descendants.closed) break;
				if (!descendants.needsTurn) continue;
				const deliveredRevision = await descendants.flushChildPending();
				if (deliveredRevision === undefined) {
					record.result = descendants.pending.map(formatResult).join("\n");
					throw new Error("Unable to deliver descendant results; undelivered reports are attached");
				}
				descendants.needsTurn = descendants.revision !== deliveredRevision;
				const queued = record.pendingMessages?.splice(0) ?? [];
				lastAssistant = undefined;
				await child.prompt(queued.length > 0
					? `# Queued message\n${queued.join("\n\n")}`
					: "Subagent results are available above.");
				if (!lastAssistant) break;
			}
			// Report the final reply from this run (earlier replies already forwarded above).
			const last = lastAssistant;
			record.result = textOf(last);
			if (record.stopRequested || last?.stopReason === "aborted") {
				record.status = "stopped";
				record.error ??= last?.errorMessage || "Subagent aborted";
			} else if (!last || last.stopReason === "error" || last.stopReason === "length" || !record.result) {
				record.status = "failed";
				record.error = last?.errorMessage || (last?.stopReason === "length"
					? "Subagent reached its output limit"
					: "Subagent produced no assistant text");
			} else {
				record.status = "completed";
			}
		} catch (error) {
			record.status = record.status === "stopped" ? "stopped" : "failed";
			record.error = error instanceof Error ? error.message : String(error);
		} finally {
			if (record.stopTimer) {
				clearTimeout(record.stopTimer);
				record.stopTimer = undefined;
			}
			await this.waitForSelection(record);
			try {
				record.unsubscribe?.();
			} catch {
				// Best effort.
			}
			await this.closeChild(record);
			await this.waitForSelection(record);
			record.endedAt = Date.now();
			record.finished = true;
			// Capacity belongs to the actual run, not to an early stop notification.
			this.tree.release(record);
			if (!record.finalized) this.deliver(record);
			this.settleWaiters();
			this.signalActivity();
			record.sessionManager = undefined;
			this.renderWidget();
		}
	}

	private noteExtensionWarning(record: TaskRecord, source: string, error: string): void {
		const warning = `${source}: ${error}`;
		const warnings = record.extensionWarnings ??= [];
		if (!warnings.includes(warning)) warnings.push(warning);
	}

	private closeChild(record: TaskRecord): Promise<void> {
		const child = record.child;
		// Creation can still be pending when a stop timer fires; do not cache a no-op.
		if (!child) return Promise.resolve();
		return record.cleanupPromise ??= (async () => {
			record.descendants?.shutdown();
			try {
				// Emit before waiting for descendants: disconnecting MCP can unblock tools.
				await child.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			} catch {
				// One extension's shutdown error must not leak the session.
			} finally {
				try { child.dispose?.(); } catch { /* Best effort. */ }
			}
			await record.descendants?.settled();
		})();
	}

	private async childRuntime(ctx: ExtensionContext): Promise<ModelRuntime> {
		const runtime = await ModelRuntime.create({
			authPath: join(getAgentDir(), "auth.json"),
			modelsPath: join(getAgentDir(), "models.json"),
			refreshOnCreate: false,
		});
		for (const providerId of ctx.modelRegistry.getRegisteredProviderIds()) {
			const native = ctx.modelRegistry.getRegisteredNativeProvider(providerId);
			if (native) {
				runtime.registerNativeProvider(native);
				continue;
			}
			const config = ctx.modelRegistry.getRegisteredProviderConfig(providerId);
			if (config) runtime.registerProvider(providerId, config);
		}
		return runtime;
	}

	private deliver(record: TaskRecord): void {
		if (this.closed || record.finalized) return;
		record.finalized = true;
		this.renderWidget();
		this.publishResult(record, record.status, record.result ?? "", record.error);
	}

	private publishResult(record: TaskRecord, status: Status, text: string, error?: string): void {
		if (this.closed) return;
		this.pruneDelivered();
		const result: TaskResult = {
			deliveryId: randomUUID(),
			id: record.id,
			name: record.name,
			agent: record.agent,
			status,
			text,
			sessionFile: record.sessionFile,
			error,
			durationMs: (record.endedAt ?? Date.now()) - record.startedAt,
			...(record.extensionWarnings?.length ? { warnings: [...record.extensionWarnings] } : {}),
		};
		if (text.length > MAX_RESULT_CHARS) result.fullResultFile = saveFullResult(text);
		const waiter = this.waiters.shift();
		if (waiter) {
			waiter.resolve(result);
			this.settleWaiters();
			return;
		}
		this.pending.push(result);
		this.needsTurn = true;
		this.revision++;
		this.signalActivity();
		this.scheduleFlush();
		this.settleWaiters();
	}

	private hasActive(): boolean {
		return [...this.tasks.values()].some((record) => !record.finished && !record.finalized);
	}

	private settleWaiters(): void {
		if (!this.hasActive()) {
			for (const waiter of this.waiters.splice(0)) waiter.resolve(undefined);
		}
	}

	private pruneDelivered(): void {
		// Keep handed-off results until Pi records them. While in flight, automatic
		// delivery owns these results and wait() must leave them alone.
		if (this.pending.length === 0) return;
		const acknowledged = new Set<string>();
		for (const entry of this.context?.sessionManager.getBranch() ?? []) {
			if (entry.type !== "custom_message" || entry.customType !== "subagent-result") continue;
			const details = entry.details as { deliveryId?: string; results?: TaskResult[] } | undefined;
			for (const result of Array.isArray(details?.results) ? details.results : details ? [details] : []) {
				if (typeof result?.deliveryId === "string") acknowledged.add(result.deliveryId);
			}
		}
		this.pending = this.pending.filter((result) => {
			if (!acknowledged.has(result.deliveryId)) return true;
			this.sent.delete(result.deliveryId);
			return false;
		});
	}

	private scheduleFlush(): void {
		if (this.closed || this.flushTimer || !this.pending.some((result) => !this.sent.has(result.deliveryId))) return;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			this.flushPending();
		}, 50);
	}

	private async flushChildPending(): Promise<number | undefined> {
		while (!this.closed) {
			if (this.childFlush) {
				if (!await this.childFlush) return undefined;
				continue;
			}
			this.pruneDelivered();
			const results = this.pending.filter((result) => !this.sent.has(result.deliveryId));
			if (results.length === 0) return this.revision;
			for (const result of results) this.sent.add(result.deliveryId);
			this.childFlush = (async () => {
				try {
					await this.host!.child.sendCustomMessage({
						customType: "subagent-result", content: formatDelivery(results),
						display: true, details: results.length === 1 ? results[0] : { results },
					}, { triggerTurn: false });
					return true;
				} catch {
					for (const result of results) this.sent.delete(result.deliveryId);
					return false;
				}
			})().finally(() => { this.childFlush = undefined; });
			if (!await this.childFlush) return undefined;
		}
		return undefined;
	}

	private flushPending(): void {
		if (this.host) {
			void this.flushChildPending();
			return;
		}
		if (this.closed || this.pending.length === 0) return;
		this.pruneDelivered();
		const results = this.pending.filter((result) => !this.sent.has(result.deliveryId));
		if (results.length === 0) return;
		try {
			// Pi persists context-only messages immediately when idle, or at the next
			// safe turn boundary when busy. Unlike follow-ups, clearQueue() cannot
			// discard this report. Only the small wake-up message is best-effort.
			this.pi.sendMessage(
				{
					customType: "subagent-result",
					content: formatDelivery(results),
					display: true,
					details: results.length === 1 ? results[0] : { results },
				},
				{ triggerTurn: false },
			);
			for (const result of results) this.sent.add(result.deliveryId);
			this.pi.sendMessage(
				{ customType: "subagent-ready", content: "Subagent results are available above.", display: false },
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			// Any reports that Pi did not accept remain available to wait().
		}
	}

	async wait(signal?: AbortSignal): Promise<WaitResult> {
		return this.suspended(() => this.waitResult(signal));
	}

	private async waitResult(signal?: AbortSignal): Promise<WaitResult> {
		if (this.closed) throw new Error("Session closed");
		if (signal?.aborted) throw new Error("aborted");
		this.pruneDelivered();
		if (this.pending.length === 0) this.needsTurn = false;
		const available = this.pending.findIndex((result) => !this.sent.has(result.deliveryId));
		if (available !== -1) {
			const [result] = this.pending.splice(available, 1);
			if (this.pending.length === 0) this.needsTurn = false;
			this.scheduleFlush();
			return result;
		}
		// Finishing this tool call lets Pi append reports deferred to the turn boundary.
		if (this.pending.length > 0) return "auto-delivery";
		if (!this.hasActive()) return undefined;
		return await new Promise<TaskResult | undefined>((resolve, reject) => {
			const waiter: Waiter = { resolve, reject };
			this.waiters.push(waiter);
			const onAbort = () => {
				const index = this.waiters.indexOf(waiter);
				if (index >= 0) this.waiters.splice(index, 1);
				reject(new Error("aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const originalResolve = waiter.resolve;
			waiter.resolve = (result) => {
				signal?.removeEventListener("abort", onAbort);
				originalResolve(result);
			};
		});
	}

	private async waitForSelection(record: TaskRecord): Promise<void> {
		while (record.selectionUpdate) {
			const update = record.selectionUpdate;
			try { await update; } catch { /* The control caller receives the failure. */ }
			if (record.selectionUpdate === update) break;
		}
	}

	private missingTask(ctx: ExtensionContext, id: string): Error {
		if (this.tasks.has(id)) return new Error(`Subagent ${id} has no saved session to resume`);
		return new Error(this.treeRows(ctx).some(({ record }) => record.id === id)
			? `Subagent ${id} belongs to a nested session; control it through its direct parent`
			: `Unknown subagent: ${id}`);
	}

	private async switchModel(
		ctx: ExtensionContext,
		id: string,
		modelSpec?: string,
		thinking?: string,
	): Promise<TaskRecord | SavedTask> {
		if (this.closed) throw new Error("Session closed");
		const model = modelSpec ? resolveModel(ctx, modelSpec) : undefined;
		const active = this.tasks.get(id);
		if (active) {
			const previous = active.selectionUpdate;
			const update = (async () => {
				try { await previous; } catch { /* A failed update does not poison later controls. */ }
				if (this.closed) throw new Error("Session closed");
				const nextModel = modelSpec ?? active.modelSpec;
				const nextThinking = thinkingFor(thinking) ?? modelEffort(modelSpec) ?? thinkingFor(active.thinking) ?? modelEffort(nextModel);
				if (active.status === "running" && active.child) {
					if (model) await active.child.setModel(model);
					if (nextThinking) active.child.setThinkingLevel(nextThinking);
					active.resolvedModel = active.child.model ? `${active.child.model.provider}/${active.child.model.id}` : nextModel;
					active.resolvedThinking = active.child.thinkingLevel ?? nextThinking;
				} else {
					active.resolvedModel = nextModel;
					active.resolvedThinking = nextThinking;
				}
				active.modelSpec = nextModel;
				active.thinking = nextThinking;
				persistModelSelection(active.sessionFile, ctx.cwd, nextModel, nextThinking,
					active.finished ? undefined : active.sessionManager);
			})();
			active.selectionUpdate = update;
			try {
				await update;
				return active;
			} finally {
				if (active.selectionUpdate === update) active.selectionUpdate = undefined;
			}
		}
		const saved = loadSaved(ctx).find((item) => item.id === id);
		if (!saved) throw this.missingTask(ctx, id);
		const nextModel = modelSpec ?? saved.modelSpec;
		const nextThinking = thinkingFor(thinking) ?? modelEffort(modelSpec) ?? thinkingFor(saved.thinking) ?? modelEffort(nextModel);
		persistModelSelection(saved.sessionFile, ctx.cwd, nextModel, nextThinking);
		return { ...saved, modelSpec: nextModel, thinking: nextThinking };
	}

	async message(
		ctx: ExtensionContext,
		id: string,
		message: string,
		modelSpec?: string,
		thinking?: string,
	): Promise<{ kind: "steered" | "queued" | "resumed"; record: TaskRecord }> {
		if (this.closed) throw new Error("Session closed");
		if (modelSpec || thinking) await this.switchModel(ctx, id, modelSpec, thinking);
		const active = this.tasks.get(id);
		if (active?.status === "running") {
			if (active.parked || (active.child && active.promptStarted && active.child.isStreaming === false)) {
				(active.pendingMessages ??= []).push(message);
				if (active.descendants) {
					active.descendants.needsTurn = true;
					active.descendants.signalActivity();
				}
				return { kind: "queued", record: active };
			}
			if (active.child && active.promptStarted) {
				await active.child.steer(message);
				return { kind: "steered", record: active };
			}
			(active.pendingMessages ??= []).push(message);
			return { kind: "queued", record: active };
		}
		if (active?.status === "queued") {
			(active.pendingMessages ??= []).push(message);
			return { kind: "queued", record: active };
		}
		const record = await this.resume(ctx, id, message, modelSpec, thinking);
		return { kind: "resumed", record };
	}

	async switchOnly(
		ctx: ExtensionContext,
		id: string,
		modelSpec?: string,
		thinking?: string,
	): Promise<TaskRecord | SavedTask> {
		return await this.switchModel(ctx, id, modelSpec, thinking);
	}

	stop(id: string): TaskRecord | undefined {
		const record = this.tasks.get(id);
		if (!record) {
			for (const child of this.tasks.values()) {
				const nested = child.descendants?.stop(id);
				if (nested) return nested;
			}
			return undefined;
		}
		if (record.status === "queued") {
			record.stopRequested = true;
			this.tree.cancel(record);
			record.status = "stopped";
			record.error = "Stopped by user";
			record.endedAt = Date.now();
			record.finished = true;
			this.deliver(record);
			this.renderWidget();
			return record;
		}
		if (record.status === "running") {
			record.status = "stopped";
			record.error = "Stopped by user";
			record.stopRequested = true;
			this.tree.cancel(record);
			record.descendants?.shutdown();
			try {
				record.child?.abort?.();
			} catch {
				// Best effort.
			}
			record.stopTimer = setTimeout(() => this.forceFinish(record), 5000);
			(record.stopTimer as any).unref?.();
			this.renderWidget();
		}
		return record;
	}

	private forceFinish(record: TaskRecord): void {
		if (record.finished || record.finalized) return;
		record.endedAt = Date.now();
		try {
			record.child?.abort?.();
		} catch {
			// Best effort.
		}
		void this.closeChild(record);
		// Report the stop, but do not reuse its slot or transcript until run() settles.
		record.error = "Stopped by user; cleanup is still pending";
		this.deliver(record);
		this.settleWaiters();
		this.renderWidget();
	}

	list(): TaskRecord[] {
		return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
	}

	hasLive(): boolean {
		return [...this.tasks.values()].some(
			(record) =>
				!record.finished || !!record.selectionUpdate ||
				record.status === "queued" ||
				record.status === "running",
		);
	}

	clearFinished(): void {
		for (const [id, record] of this.tasks) {
			if (record.finished && record.finalized && !record.selectionUpdate) this.tasks.delete(id);
		}
	}

	treeRows(ctx: ExtensionContext, includeSaved = true): TaskTreeRow[] {
		const rows: TaskTreeRow[] = [];
		const visited = new Set<string>([ctx.sessionManager.getSessionId()]);
		const walk = (owner: SubagentManager | undefined, sessionId: string, indent: string, nested: boolean) => {
			const live = owner?.list() ?? [];
			const ids = new Set(live.map((record) => record.id));
			const records: Array<TaskRecord | SavedTask> = includeSaved
				? [...live, ...loadSaved(ctx, sessionId).filter((record) => !ids.has(record.id))]
				: live.filter((record) => !record.finished);
			for (const [index, record] of records.entries()) {
				const last = index === records.length - 1;
				rows.push({ record, prefix: nested ? `${indent}${last ? "└─ " : "├─ "}` : "" });
				if (!record.sessionId || visited.has(record.sessionId)) continue;
				visited.add(record.sessionId);
				walk((record as TaskRecord).descendants, record.sessionId,
					nested ? `${indent}${last ? "   " : "│  "}` : "", true);
			}
		};
		walk(this, ctx.sessionManager.getSessionId(), "", false);
		return rows;
	}

	cleanSaved(ctx: ExtensionContext): void {
		if (this.hasLive()) throw new Error("Stop active subagents before cleaning saved sessions");
		sessionDir(ctx);
		const ids = new Set(this.treeRows(ctx).map(({ record }) => record.sessionId).filter((id): id is string => !!id));
		ids.add(ctx.sessionManager.getSessionId());
		for (const id of ids) {
			if (isSafeSessionId(id)) rmSync(join(getAgentDir(), "subagents", id), { recursive: true, force: true });
		}
		this.clearFinished();
	}

	pruneOrphans(ctx: ExtensionContext): void {
		if (CONFIG.autoCleanOrphans === false) return;
		const protectedIds = new Set<string>([ctx.sessionManager.getSessionId()]);
		for (const { record } of this.treeRows(ctx, false)) {
			if (record.sessionId) protectedIds.add(record.sessionId);
		}
		cleanOrphans(protectedIds);
	}

	async listAll(ctx: ExtensionContext): Promise<Array<TaskRecord | SavedTask>> {
		this.pruneOrphans(ctx);
		const active = this.list();
		const saved = loadSaved(ctx).filter((item) => !this.tasks.has(item.id));
		return [...active, ...saved];
	}

	async getAny(ctx: ExtensionContext, id: string): Promise<TaskRecord | SavedTask | undefined> {
		this.pruneOrphans(ctx);
		return this.tasks.get(id) ?? this.treeRows(ctx).find(({ record }) => record.id === id)?.record;
	}

	shutdown(): void {
		if (this.closed) return;
		this.closed = true;
		this.stopTicker();
		try {
			this.ui?.setWidget("subagents", undefined, { placement: "belowEditor" });
		} catch {
			// Best effort.
		}
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = undefined;
		}
		this.pending.length = 0;
		this.sent.clear();
		for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("Session closed"));
		this.signalActivity();
		if (!this.host) this.tree.onChange = undefined;
		for (const record of this.tasks.values()) {
			record.stopRequested = true;
			this.tree.cancel(record);
			record.descendants?.shutdown();
			if (record.stopTimer) {
				clearTimeout(record.stopTimer);
				record.stopTimer = undefined;
			}
			try {
				record.unsubscribe?.();
			} catch {
				// Best effort.
			}
			if (record.status === "queued" || record.status === "running") {
				record.status = "stopped";
				record.error = "Session closed";
				record.endedAt = Date.now();
				if (!record.child) record.finished = true;
			}
			try {
				record.child?.abort?.();
			} catch {
				// Best effort.
			}
			void this.closeChild(record);
		}
	}
}

export default function subagents(pi: ExtensionAPI, tree?: TaskTree, host?: TaskRecord) {
	let manager: SubagentManager | undefined;

	const getManager = (ctx: ExtensionContext): SubagentManager => {
		if (!manager) manager = new SubagentManager(pi, tree, host);
		manager.setContext(ctx);
		return manager;
	};

	pi.on("session_start", (_event, ctx) => {
		const current = getManager(ctx);
		if (!host) current.pruneOrphans(ctx);
	});

	pi.on("session_shutdown", async () => {
		const closing = manager;
		closing?.shutdown();
		await closing?.settled();
		manager = undefined;
	});

	pi.registerTool({
		name: "task",
		label: "Task",
		description: TASK_DESCRIPTION,
		promptSnippet: "Delegate tasks to subagents",
		parameters: TaskParams,
		renderCall(args: any, theme: any) {
			const count = Array.isArray(args?.tasks) ? args.tasks.length : 0;
			return new Text(
				theme.fg("toolTitle", theme.bold("task ")) +
					theme.fg("accent", `${count} subagent${count === 1 ? "" : "s"}`),
				0,
				0,
			);
		},
		renderResult(result: any, _options: any, theme: any) {
			const text = (result?.content ?? [])
				.filter((part: any) => part?.type === "text")
				.map((part: any) => part.text)
				.join("\n");
			return new Text(theme.fg("muted", text || "subagents started"), 0, 0);
		},
		async execute(_toolCallId, params: any, _signal, _onUpdate, ctx) {
			const mgr = getManager(ctx);
			const records = await mgr.start(ctx, params.context, params.tasks);
			const lines = records.map(
				(record) => `${record.id} ${record.agent} ${record.name} started`,
			);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { tasks: records.map((record) => ({ id: record.id, name: record.name, agent: record.agent })) },
			};
		},
	});

	pi.registerTool({
		name: "wait",
		label: "Wait",
		description: WAIT_DESCRIPTION,
		promptSnippet: "Wait for subagent results",
		parameters: WaitParams,
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			const mgr = getManager(ctx);
			const result = await mgr.wait(signal);
			if (result === "auto-delivery") {
				return { content: [{ type: "text", text: "Subagent reports are queued for automatic delivery." }], details: {} };
			}
			if (!result) {
				return { content: [{ type: "text", text: "No running subagents." }], details: {} };
			}
			return { content: [{ type: "text", text: formatDelivery([result]) }], details: result };
		},
	});

	pi.registerTool({
		name: "agent",
		label: "Agent",
		description: AGENT_DESCRIPTION,
		promptSnippet: "Message or resume a subagent",
		parameters: AgentParams,
		async execute(_toolCallId, params: any, _signal, _onUpdate, ctx) {
			const mgr = getManager(ctx);
			const message = params.message?.trim();
			const thinking = thinkingFor(params.thinking);
			if (!message && !params.model && !thinking) {
				return { content: [{ type: "text", text: "Provide message, model, or thinking." }], isError: true, details: {} };
			}
			if (!message) {
				const record = await mgr.switchOnly(ctx, params.id, params.model, thinking);
				return {
					content: [{ type: "text", text: `Switched subagent ${record.id} to ${modelLabel(record.modelSpec, record.thinking)}` }],
					details: { id: record.id, status: record.status, agent: record.agent, name: record.name, kind: "switched" },
				};
			}
			const outcome = await mgr.message(ctx, params.id, message, params.model, thinking);
			const text =
				outcome.kind === "steered"
					? `Message queued to running subagent ${outcome.record.id}`
					: outcome.kind === "queued"
						? `Message queued until subagent ${outcome.record.id} starts`
						: `Resumed subagent ${outcome.record.id} with a follow-up task`;
			return {
				content: [{ type: "text", text }],
				details: {
					id: outcome.record.id,
					status: outcome.record.status,
					agent: outcome.record.agent,
					name: outcome.record.name,
					kind: outcome.kind,
				},
			};
		},
	});

	pi.registerCommand("subagents", {
		description: "List, view, resume, stop or clean subagent sessions: /subagents [view|resume|stop|clean] [id] [task]",
		handler: async (args, ctx) => {
			const mgr = getManager(ctx);
			const parts = args.trim().split(/\s+/);
			const action = parts[0] || "";
			const id = parts[1];
			const rest = parts.slice(2).join(" ").trim();
			if (action === "clean") {
				if (mgr.hasLive()) {
					ctx.ui.notify("Stop active subagents before cleaning saved sessions.", "warning");
					return;
				}
				const dir = sessionDir(ctx);
				if (!existsSync(dir)) {
					ctx.ui.notify("No saved subagent sessions.", "info");
					return;
				}
				if (!ctx.hasUI) {
					ctx.ui.notify("Use /subagents clean in interactive mode.", "warning");
					return;
				}
				const ok = await ctx.ui.confirm(
					"Delete subagent sessions?",
					`Delete ${dir} and its descendant session groups? This cannot be undone.`,
				);
				if (!ok) return;
				mgr.cleanSaved(ctx);
				ctx.ui.notify("Deleted saved subagent sessions.", "info");
				return;
			}
			if (action === "stop" && id) {
				const record = mgr.stop(id);
				if (!record) ctx.ui.notify(`Unknown subagent: ${id}`, "warning");
				else if (record.status === "stopped") ctx.ui.notify(`Stopped ${id}`, "info");
				else ctx.ui.notify(`${id} is ${record.status}`, "info");
				return;
			}
			if (action === "view" && id) {
				const record = await mgr.getAny(ctx, id);
				if (!record?.sessionFile) {
					ctx.ui.notify(`No transcript for ${id}`, "warning");
					return;
				}
				await showTranscript(ctx, id, record);
				return;
			}
			if (action === "resume" && id) {
				if (!rest) {
					ctx.ui.notify("Usage: /subagents resume <id> <task>", "warning");
					return;
				}
				try {
					await mgr.resume(ctx, id, rest);
					ctx.ui.notify(`Resumed ${id}`, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}
			mgr.pruneOrphans(ctx);
			const rows = mgr.treeRows(ctx);
			if (rows.length === 0) {
				ctx.ui.notify("No subagents in this session.", "info");
				return;
			}
			const labels = rows.map(({ record, prefix }) =>
				ctx.ui.theme.fg("dim", prefix) + agentListLabel(record, ctx.ui.theme));
			const choice = await ctx.ui.select("Subagents", labels);
			if (!choice) return;
			const selected = rows[labels.indexOf(choice)]?.record;
			if (!selected) return;
			if (selected.sessionFile) {
				await showTranscript(ctx, selected.id, selected);
			} else {
				const error = "error" in selected ? selected.error : undefined;
				ctx.ui.notify(`${selected.id}: ${selected.status}${error ? ` — ${error}` : ""}`, "info");
			}
		},
	});
}
