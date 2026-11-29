// The active-tool tray: one inline reactive `tool` node per unsettled tool call,
// mounted above the composer.
//
// A slow call (scope_join, scope_return, any long tool) must not pin the
// transcript retirement frontier, so it lives here until it settles and then
// appends at full size. In omp 19.3+, both Tern and the terminal renderer paint
// `<tool frame="inline" status="running" ... />` natively with animated
// spinners, theme colors and width-bounded truncation, driven reactively by a
// signal with no polling timer.

import { record } from "../diagnostics.mjs";
import { summarizeToolArgs, textBlocks } from "../activity.mjs";
import { getHostTui } from "../tui-runtime.mjs";

function resolveTool(session, toolName) {
	try {
		return session?.getToolByName?.(toolName);
	} catch {
		return undefined;
	}
}

function resolveCwd(session) {
	try {
		return session?.sessionManager?.getCwd?.();
	} catch {
		return undefined;
	}
}

function isBuiltInTool(session, toolName) {
	try {
		return typeof session?.hasBuiltInTool === "function" ? session.hasBuiltInTool(toolName) : undefined;
	} catch {
		return undefined;
	}
}

export { isBuiltInTool, resolveCwd, resolveTool };

function renderEntryNode(tui, entry) {
	const toolNode = tui.jsx("tool", {
		key: entry.label ? "tool" : entry.id,
		frame: "inline",
		status: "running",
		title: entry.title,
		...(entry.target ? { target: entry.target } : {}),
		...(entry.partialText ? { note: entry.partialText } : {}),
	});
	if (!entry.label) return toolNode;
	return tui.jsx("row", {
		key: entry.id,
		gap: "sm",
		align: "center",
		children: [
			tui.jsx("text", {
				key: "scope",
				spans: [{ s: "muted", t: entry.label }],
				wrap: "none",
			}),
			toolNode,
		],
	});
}

/**
 * Build the reactive active-tool tray for one display binding.
 */
export function createActiveToolTray(getUi, current, options = {}) {
	const widgetKey = options.widgetKey ?? "herd-tools";
	const resolveTui = typeof options.tui === "function"
		? options.tui
		: () => options.tui ?? getHostTui();
	const entries = new Map();
	let mounted = false;
	let hostUi = null;
	let revision = null;
	let version = 0;

	function bump() {
		version += 1;
		if (revision) revision.set(version);
		hostUi?.requestRender?.();
	}

	function entryKey(toolCallId, toolName) {
		return typeof toolCallId === "string" && toolCallId !== "" ? toolCallId : `name:${toolName ?? "tool"}`;
	}

	function mapFor(source, create = false) {
		let map = entries.get(source);
		if (!map && create) {
			map = new Map();
			entries.set(source, map);
		}
		return map;
	}

	function totalCount() {
		let count = 0;
		for (const map of entries.values()) count += map.size;
		return count;
	}

	function buildWidget(ui) {
		hostUi = ui ?? null;
		const tui = resolveTui();
		if (typeof tui?.jsx !== "function") return undefined;
		if (!revision && typeof tui.signal === "function") {
			revision = tui.signal(version);
		}
		return () => {
			revision?.();
			const children = [];
			for (const map of entries.values()) {
				for (const entry of map.values()) {
					children.push(renderEntryNode(tui, entry));
				}
			}
			if (children.length === 0) return undefined;
			return tui.jsx("col", { key: widgetKey, children });
		};
	}

	function syncWidget() {
		const ui = getUi();
		if (!current() || typeof ui?.setWidget !== "function") return;
		const count = totalCount();
		if (count === 0) {
			if (!mounted) return;
			mounted = false;
			hostUi = null;
			try {
				ui.setWidget(widgetKey, undefined);
			} catch (error) {
				record("fork", error, { phase: "child-display" });
			}
			return;
		}
		if (!mounted) {
			const tui = resolveTui();
			if (typeof tui?.jsx !== "function") return;
			mounted = true;
			try {
				ui.setWidget(widgetKey, buildWidget, { placement: "aboveEditor" });
			} catch (error) {
				mounted = false;
				hostUi = null;
				record("fork", error, { phase: "child-display" });
			}
			return;
		}
		bump();
	}

	return {
		start(source, label, session, event) {
			const map = mapFor(source, true);
			const key = entryKey(event.toolCallId, event.toolName);
			const definition = resolveTool(session, event.toolName);
			const entry = {
				id: `${label ?? "root"}:${key}`,
				label,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				definition,
				title: definition?.label ?? event.toolName ?? "tool",
				target: summarizeToolArgs(event.toolName, event.args),
				builtIn: isBuiltInTool(session, event.toolName),
				cwd: resolveCwd(session),
				partialResult: null,
				partialText: "",
			};
			map.set(key, entry);
			syncWidget();
		},
		update(source, event) {
			const map = mapFor(source);
			if (!map) return;
			const entry = map.get(entryKey(event.toolCallId, event.toolName));
			if (!entry) return;
			entry.partialResult = event.partialResult ?? null;
			entry.partialText = textBlocks(event.partialResult?.content, "text", "text").split("\n", 1)[0]?.trim() ?? "";
			syncWidget();
		},
		end(source, event) {
			const map = mapFor(source);
			const key = entryKey(event.toolCallId, event.toolName);
			const entry = map?.get(key) ?? null;
			if (entry) {
				map.delete(key);
				if (map.size === 0) entries.delete(source);
				syncWidget();
			}
			return entry;
		},
		clearSource(source) {
			const map = mapFor(source);
			if (!map) return;
			entries.delete(source);
			syncWidget();
		},
		clearAll(uiOverride = null) {
			entries.clear();
			if (!mounted) return;
			mounted = false;
			const ui = uiOverride ?? getUi();
			hostUi = null;
			try {
				ui?.setWidget?.(widgetKey, undefined);
			} catch (error) {
				record("fork", error, { phase: "child-display" });
			}
		},
		get activeCount() {
			return totalCount();
		},
	};
}
