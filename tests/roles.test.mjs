import { describe, expect, test } from "bun:test";
import { SCOPE_ID_PATTERN, validScopeId } from "../src/scope/scope-id.mjs";
import { decideAbandonRequest } from "../src/scope/abandon.mjs";
import {
	EXEC_TOOLS,
	INSPECTOR_HOST_TOOLS,
	ROLES,
	canActOn,
	filterRoleBudget,
	roleOfPath,
	roleOfSegment,
	roleRank,
	roleTools,
	runningDevops,
	validRoleSegment,
} from "../src/scope/roles.mjs";

const running = (path, extra = {}) => ({
	path,
	status: "running",
	abandonRequested: false,
	...extra,
});

describe("role names", () => {
	test("root is a manager and a path's role is its last segment", () => {
		expect(roleOfPath("/")).toBe("manager");
		expect(roleOfPath("/manager.tom")).toBe("manager");
		expect(roleOfPath("/manager.tom/devops.alice")).toBe("devops");
		expect(roleOfPath("/manager.tom/devops.alice/editor.eve")).toBe("editor");
		expect(roleOfPath("/manager.tom/inspector.peter")).toBe("inspector");
	});

	test("a segment without a role has none", () => {
		expect(roleOfSegment("worker")).toBeNull();
		expect(roleOfSegment("editor.eve")).toBe("editor");
		expect(roleOfPath("/manager.tom/worker")).toBeNull();
		expect(validRoleSegment("devops.alice")).toBe(true);
		expect(validRoleSegment("alice")).toBe(false);
		expect(validRoleSegment("devops.")).toBe(false);
	});

	test("scope ids require a role segment", () => {
		expect(typeof SCOPE_ID_PATTERN).toBe("string");
		expect(validScopeId("editor.eve")).toBe(true);
		expect(validScopeId("manager.tom")).toBe(true);
		expect(validScopeId("inspector.peter-2")).toBe(true);
		expect(validScopeId("worker")).toBe(false);
		expect(validScopeId("editor.")).toBe(false);
		expect(validScopeId("editor eve")).toBe(false);
	});
});

describe("privilege rank", () => {
	test("rank descends manager > devops > editor > inspector", () => {
		expect(roleRank("manager")).toBe(0);
		expect(roleRank("devops")).toBe(1);
		expect(roleRank("editor")).toBe(2);
		expect(roleRank("inspector")).toBe(3);
		expect(roleRank("worker")).toBeNull();
		expect(ROLES).toEqual(["manager", "devops", "editor", "inspector"]);
	});

	test("a caller acts only on its own role or a narrower one", () => {
		for (const target of ROLES) expect(canActOn("manager", target)).toBe(true);
		expect(canActOn("devops", "manager")).toBe(false);
		expect(canActOn("devops", "devops")).toBe(true);
		expect(canActOn("devops", "editor")).toBe(true);
		expect(canActOn("editor", "devops")).toBe(false);
		expect(canActOn("editor", "editor")).toBe(true);
		expect(canActOn("editor", "inspector")).toBe(true);
		expect(canActOn("inspector", "editor")).toBe(false);
		expect(canActOn("inspector", "inspector")).toBe(true);
		expect(canActOn("manager", "worker")).toBe(false);
	});
});

describe("role tool surface", () => {
	const host = ["read", "grep", "edit", "write", "bash", "eval", "task", "glob"];

	test("manager holds no host tool", () => {
		expect(roleTools("manager", host)).toEqual([]);
		expect(roleTools(null, host)).toEqual([]);
	});

	test("inspector holds only its read-only surface", () => {
		expect(roleTools("inspector", host)).toEqual(["read", "grep", "glob"]);
		for (const name of roleTools("inspector", host)) {
			expect(INSPECTOR_HOST_TOOLS.has(name)).toBe(true);
			expect(EXEC_TOOLS.has(name)).toBe(false);
		}
	});

	test("editor loses every command runner and work spawner", () => {
		const tools = roleTools("editor", host);
		expect(tools).toEqual(["read", "grep", "edit", "write", "glob"]);
		for (const name of ["bash", "eval", "task"]) expect(tools).not.toContain(name);
	});

	test("devops keeps every host tool", () => {
		expect(roleTools("devops", host)).toEqual(host);
	});
});

describe("role budget filter", () => {
	test("manager budgets strip every key", () => {
		expect(filterRoleBudget("manager", {})).toEqual({});
		expect(filterRoleBudget("manager", { read: 1 })).toEqual({});
		expect(filterRoleBudget("manager", { bash: 1 })).toEqual({});
	});

	test("inspector budgets keep only the read-only surface", () => {
		expect(filterRoleBudget("inspector", {})).toEqual({});
		expect(filterRoleBudget("inspector", { read: 2, grep: 1 })).toEqual({ read: 2, grep: 1 });
		expect(filterRoleBudget("inspector", { bash: 1, read: 2 })).toEqual({ read: 2 });
		expect(filterRoleBudget("inspector", { "ast-grep": 1 })).toEqual({});
	});

	test("editor budgets strip every command runner", () => {
		expect(filterRoleBudget("editor", { edit: 2, write: 1 })).toEqual({ edit: 2, write: 1 });
		expect(filterRoleBudget("editor", { bash: 1, edit: 1 })).toEqual({ edit: 1 });
		expect(filterRoleBudget("editor", { eval: 1 })).toEqual({});
		expect(filterRoleBudget("editor", { task: 1 })).toEqual({});
	});

	test("devops budgets pass through unchanged", () => {
		expect(filterRoleBudget("devops", { bash: 3, eval: 1 })).toEqual({ bash: 3, eval: 1 });
	});
});

describe("devops mutex", () => {
	test("finds the one running devops only", () => {
		expect(runningDevops([])).toBeNull();
		const live = running("/manager.tom/devops.alice");
		expect(runningDevops([live])).toBe(live);
		expect(runningDevops([running("/manager.tom/devops.alice", { status: "done" })])).toBeNull();
		expect(runningDevops([running("/manager.tom/editor.eve")])).toBeNull();
		expect(runningDevops([{ path: "/x/devops.legacy", status: "running", role: "devops" }])).not.toBeNull();
	});
});

describe("abandon privilege", () => {
	test("an inspector cannot abandon a manager or a devops", () => {
		const spy = "/manager.tom/inspector.spy";
		expect(
			decideAbandonRequest({ targetPath: "/manager.tom", callerPath: spy, record: running("/manager.tom") }).code,
		).toBe("ROLE_ESCALATION");
		expect(
			decideAbandonRequest({
				targetPath: "/manager.tom/devops.alice",
				callerPath: spy,
				record: running("/manager.tom/devops.alice"),
			}).code,
		).toBe("ROLE_ESCALATION");
	});

	test("a manager may abandon a narrower role", () => {
		const decision = decideAbandonRequest({
			targetPath: "/manager.tom/editor.eve",
			callerPath: "/manager.tom",
			record: running("/manager.tom/editor.eve"),
		});
		expect(decision.ok).toBe(true);
	});

	test("root cannot be abandoned, a scope cannot abandon itself", () => {
		expect(decideAbandonRequest({ targetPath: "/", callerPath: "/manager.tom" }).code).toBe(
			"CANNOT_ABANDON_ROOT",
		);
		expect(
			decideAbandonRequest({
				targetPath: "/manager.tom/editor.eve",
				callerPath: "/manager.tom/editor.eve",
				record: running("/manager.tom/editor.eve"),
			}).code,
		).toBe("CANNOT_ABANDON_SELF");
	});

	test("a finished scope refuses, a repeated request is idempotent", () => {
		expect(
			decideAbandonRequest({
				targetPath: "/manager.tom/editor.eve",
				callerPath: "/manager.tom",
				record: running("/manager.tom/editor.eve", { status: "done" }),
			}).code,
		).toBe("SCOPE_ALREADY_DONE");
		const again = decideAbandonRequest({
			targetPath: "/manager.tom/editor.eve",
			callerPath: "/manager.tom",
			record: running("/manager.tom/editor.eve", { abandonRequested: true }),
		});
		expect(again.ok).toBe(true);
		expect(again.alreadyAbandoning).toBe(true);
	});
});

import { createBracketLedger, registerFork } from "../src/scope/ledger-brackets.mjs";
import { handleForkCall } from "../src/station/fork-controls.mjs";
import { BASE_TOOLS, projectCapabilities } from "../src/station/domain/capabilities.mjs";

function forkStation(ledger, { identity = null, spawned = [] } = {}) {
	return {
		state: { receipts: [], relay: { generation: 0, fullFlow: false } },
		forkLedgerPort: () => ledger,
		forkIdentityPort: () => identity,
		forkOwnerId: () => identity?.forkId ?? "root",
		contextMessages: () => [],
		currentContextTokens: () => 0,
		tokensPerCharFor: () => 1,
		childOutcomePort: () => null,
		usage: { lastUsageModelKey: null },
		childSpawnPort: () => (spec) => spawned.push(spec),
	};
}

function forkItem(overrides = {}) {
	return {
		path: "editor.eve",
		fsm: "edit the parser",
		profession: "You are a careful editor like Ada Lovelace.",
		n: 1,
		budget: { edit: 1 },
		targets: ["src/parser.mjs"],
		...overrides,
	};
}

const forkCall = (station, ...items) =>
	handleForkCall(station, { id: "call", arguments: { forks: items } });

describe("role gates at the fork handler", () => {
	test("an inspector cannot open a manager above it", () => {
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "spy",
			path: "/manager.tom/inspector.spy",
			ownerId: "root",
			fsm: "look around",
			depth: 1,
		});
		const out = forkCall(forkStation(ledger, { identity: { forkId: "spy" } }), {
			path: "manager.bob",
			fsm: "plan more",
			profession: "You are a planner like Ada Lovelace.",
			n: 1,
		});
		expect(out.isError).toBe(true);
		expect(out.details.code).toBe("ROLE_ESCALATION");
		expect(ledger.order).toEqual(["spy"]);
	});

	test("a second devops is refused while one is running", () => {
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "live",
			path: "/manager.tom/devops.alice",
			ownerId: "root",
			fsm: "run the gate",
			depth: 1,
		});
		const out = forkCall(
			forkStation(ledger),
			forkItem({ path: "devops.bob", budget: { bash: 1 }, targets: ["src/a.mjs"] }),
		);
		expect(out.isError).toBe(true);
		expect(out.details.code).toBe("DEVOPS_ALREADY_RUNNING");
		expect(out.details.activePath).toBe("/manager.tom/devops.alice");
	});

	test("two devops in one batch reject the whole batch", () => {
		const ledger = createBracketLedger();
		const spawned = [];
		const out = forkCall(
			forkStation(ledger, { spawned }),
			forkItem({ path: "devops.a", budget: { bash: 1 }, targets: ["src/a.mjs"] }),
			forkItem({ path: "devops.b", budget: { bash: 1 }, targets: ["src/b.mjs"] }),
		);
		expect(out.isError).toBe(true);
		expect(out.details.code).toBe("DEVOPS_ALREADY_RUNNING");
		expect(out.details.index).toBe(1);
		expect(ledger.order).toEqual([]);
		expect(spawned).toEqual([]);
	});

	test("an editor fork accepts prose targets", () => {
		const ledger = createBracketLedger();
		const spawned = [];
		const out = forkCall(
			forkStation(ledger, { spawned }),
			forkItem({ targets: ["fix the bug you find"] }),
		);
		expect(out.isError).toBeUndefined();
		expect(spawned).toHaveLength(1);
		expect(spawned[0].targets).toEqual(["fix the bug you find"]);
	});

	test("a manager with no budget and no targets starts", () => {
		const ledger = createBracketLedger();
		const spawned = [];
		const out = forkCall(forkStation(ledger, { spawned }), {
			path: "manager.tom",
			fsm: "plan the work",
			profession: "You are a planner like Ada Lovelace.",
			n: 2,
		});
		expect(out.isError).toBeUndefined();
		expect(spawned).toHaveLength(1);
		expect(ledger.order).toEqual(["call"]);
	});

	test("a manager budget strips to empty and the fork starts", () => {
		const ledger = createBracketLedger();
		const spawned = [];
		const out = forkCall(
			forkStation(ledger, { spawned }),
			forkItem({ path: "manager.tom", budget: { read: 1 } }),
		);
		expect(out.isError).toBeUndefined();
		expect(spawned).toHaveLength(1);
		expect(spawned[0].budget).toEqual({});
	});

	test("the projection narrows host tools to the role", () => {
		const hostToolNames = ["read", "edit", "write", "bash", "eval", "task", "grep", "glob"];
		const toolsFor = (role) =>
			projectCapabilities({ isChild: true, role, selfPath: `/x/${role}.a`, hostToolNames }).tools;

		expect(toolsFor("manager")).toEqual([...BASE_TOOLS].sort());
		expect(toolsFor("inspector")).toEqual(["glob", "grep", "read", "scope_abandon", "scope_fork", "scope_join", "scope_return", "wait"]);
		expect(toolsFor("editor")).not.toContain("bash");
		expect(toolsFor("editor")).toContain("edit");
		expect(toolsFor("inspector")).not.toContain("edit");
		expect(toolsFor("devops")).toContain("bash");
		expect(projectCapabilities({ isChild: true, role: "inspector", selfPath: "/x/inspector.a", hostToolNames }).state.role).toBe("inspector");
	});
});
