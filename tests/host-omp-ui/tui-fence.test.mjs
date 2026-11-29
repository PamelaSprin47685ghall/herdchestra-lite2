import { describe, test, expect } from "bun:test";
import { existsSync } from "node:fs";

const MODULE = "../../host-omp-ui/src/host/tui-fence.mjs";
const OMP_BASE = "/home/kunweiz/.cache/.bun/install/global/node_modules/@oh-my-pi";
const hasLiveOmp193 =
	existsSync(`${OMP_BASE}/pi-tui/src/index.ts`) &&
	existsSync(`${OMP_BASE}/pi-tui/src/native/reconcile.ts`) &&
	existsSync(`${OMP_BASE}/pi-coding-agent/src/ui/composer/composer.tsx`);

async function load() {
	return import(MODULE);
}

function spy(impl = () => {}) {
	const calls = [];
	const fn = (...args) => {
		calls.push(args);
		return impl(...args);
	};
	fn.calls = calls;
	fn.called = () => calls.length > 0;
	return fn;
}

function makeUiTarget() {
	return {
		select: async () => "native-select",
		confirm: async () => true,
		input: async () => "native-input",
		editor: async () => "native-editor",
		askDialog: async () => ({ answers: [] }),
		formDialog: async () => ({ data: { native: "1" } }),
		approve: async () => "once",
		notify: () => {},
		setStatus: () => {},
		setWidget: () => {},
		setTitle: () => {},
		setWorkingMessage: () => {},
	};
}

// trackUserWaits exposes only a get trap; defineProperty must reach the target.
function trackedProxy(target) {
	return new Proxy(target, {
		get(t, key) {
			return t[key];
		},
	});
}

class FakeInteractiveMode {
	#expanded = false;
	constructor(shell, composer) {
		this.shell = shell;
		this.composer = composer;
	}
	get toolOutputExpanded() {
		return this.#expanded;
	}
	set toolOutputExpanded(value) {
		this.#expanded = value;
	}
	initHooksAndCustomTools() {
		return Promise.resolve();
	}
	setWorkingMessage() {}
}

function makeFakeComposer(initialText = "") {
	let currentText = initialText;
	let currentCursor = initialText.length;
	const editListeners = [];
	const pasteChips = [];
	const pendingImages = [];
	const pendingImageLinks = [];
	let completionOpen = false;
	let popupNode = null;

	const field = {
		kind: "editor",
		key: () => "input",
		props: () => ({
			text: currentText,
			sendable: composer.disableSubmit !== true,
			onEdit(ev) {
				currentText =
					currentText.slice(0, ev.from) + ev.text + currentText.slice(ev.to);
				currentCursor = ev.cursor;
				if (/^\/(?!\/)\S*$/.test(currentText)) completionOpen = true;
				for (const fn of editListeners) fn(ev, composer);
				return true;
			},
		}),
		children: () => [],
	};
	const rootNode = {
		kind: "col",
		key: () => undefined,
		props: () => ({}),
		children: () => (popupNode ? [field, popupNode] : [field]),
	};

	const composer = {
		node: rootNode,
		field,
		disableSubmit: false,
		pendingImages,
		pendingImageLinks,
		onSubmit: null,
		text: () => currentText,
		cursor: () => currentCursor,
		completing: () => completionOpen,
		chips: () => [...pasteChips],
		setPopup(open, node = null) {
			completionOpen = open;
			popupNode = node;
		},
		setText(next) {
			currentText = String(next ?? "");
			currentCursor = currentText.length;
			completionOpen = false;
			popupNode = null;
			for (const fn of editListeners) fn({ insert: currentText }, composer);
		},
		setCursor(offset) {
			currentCursor = Math.max(0, Math.min(currentText.length, offset));
		},
		clearDraft() {
			currentText = "";
			currentCursor = 0;
			completionOpen = false;
			popupNode = null;
			pasteChips.length = 0;
			pendingImages.length = 0;
			pendingImageLinks.length = 0;
			for (const fn of editListeners) fn({ insert: "" }, composer);
		},
		type(chars) {
			currentText += chars;
			currentCursor = currentText.length;
			for (const fn of editListeners) fn({ insert: chars, typed: true }, composer);
		},
		chipLabel(kind, n) {
			return `[${kind} #${n}]`;
		},
		insertAtom(label, expansion, options = {}) {
			if (options.image) {
				pendingImages.push(options.image);
				pendingImageLinks.push(options.link);
			}
			currentText += `${label} `;
			currentCursor = currentText.length;
			for (const fn of editListeners) fn({ insert: label }, composer);
		},
		insertTextAttachment(content, expansion = content) {
			const n = pasteChips.length + 1;
			const label = `[paste #${n}]`;
			pasteChips.push({ kind: "paste", n, label, content, expansion });
			currentText += `${label} `;
			currentCursor = currentText.length;
			for (const fn of editListeners) fn({ insert: label }, composer);
		},
		addEditListener(fn) {
			editListeners.push(fn);
			return () => {
				const idx = editListeners.indexOf(fn);
				if (idx >= 0) editListeners.splice(idx, 1);
			};
		},
		submit() {
			const sent = currentText;
			currentText = "";
			currentCursor = 0;
			completionOpen = false;
			popupNode = null;
			composer.onSubmit?.(sent);
		},
	};
	return composer;
}

describe("loadTuiModules", () => {
	test("returns the omp 19.3 module contract and never throws when host packages are absent", async () => {
		const { loadTuiModules } = await load();
		const result = await loadTuiModules({});
		expect(result).toHaveProperty("InteractiveMode");
		expect(result).toHaveProperty("Reconciler");
		expect(result).toHaveProperty("reactive");
		expect(result).toHaveProperty("dispatch");
		expect(Array.isArray(result.errors)).toBe(true);
	});

	test("prefers injected host primitives on pi.pi", async () => {
		const { loadTuiModules } = await load();
		class InjectedMode {}
		class InjectedReconciler {}
		const result = await loadTuiModules({
			pi: {
				InteractiveMode: InjectedMode,
				Reconciler: InjectedReconciler,
			},
		});
		expect(result.InteractiveMode).toBe(InjectedMode);
		expect(result.Reconciler).toBe(InjectedReconciler);
	});
});

describe("installInteractiveModeCapture & probeInteractiveMode", () => {
	test("captures InteractiveMode on initHooksAndCustomTools and via side-effect-free probeInteractiveMode", async () => {
		const { installInteractiveModeCapture, probeInteractiveMode } = await load();
		class ProbeMode extends FakeInteractiveMode {}
		const surface = { main: () => [], dock: () => [], layer: () => [], focused: () => null };
		const shell = { surface };
		const composer = makeFakeComposer();
		const mode = new ProbeMode(shell, composer);
		const captures = [];

		installInteractiveModeCapture({
			InteractiveModeClass: ProbeMode,
			onCaptured: (value) => captures.push(value),
		});

		const ui = { getToolsExpanded: () => mode.toolOutputExpanded };
		const probed = probeInteractiveMode(ui);
		expect(probed.mode).toBe(mode);
		expect(probed.shell).toBe(shell);
		expect(probed.surface).toBe(surface);
		expect(probed.composer).toBe(composer);
		expect(captures).toHaveLength(1);
	});

	test("is idempotent across repeated installs and deduplicates unchanged host notifications", async () => {
		const { installInteractiveModeCapture, subscribeComposerCapture } = await load();
		class QuietMode extends FakeInteractiveMode {}
		const surface = { main: () => [], dock: () => [], layer: () => [] };
		const mode = new QuietMode({ surface }, makeFakeComposer());
		const seen = [];

		installInteractiveModeCapture({ InteractiveModeClass: QuietMode });
		installInteractiveModeCapture({ InteractiveModeClass: QuietMode });
		const off = subscribeComposerCapture((value) => seen.push(value));

		await mode.initHooksAndCustomTools();
		mode.setWorkingMessage("working");
		off();
		mode.setWorkingMessage("again");

		expect(seen).toHaveLength(1);
		expect(seen[0].mode).toBe(mode);
	});
});

describe("decorateUiContext", () => {
	test("dispose restores native methods without overwriting a newer wrapper", async () => {
		const { decorateUiContext } = await load();
		const ui = makeUiTarget();
		const original = ui.formDialog;
		const first = decorateUiContext({ ui, mode: "tui", bridge: {} });
		const second = decorateUiContext({ ui, mode: "tui", bridge: {} });
		const newer = ui.formDialog;
		first.dispose();
		expect(ui.formDialog).toBe(newer);
		second.dispose();
		expect(ui.formDialog).toBe(original);
	});

	test("defineProperty reaches a shared target through a get-only proxy", async () => {
		const { decorateUiContext } = await load();
		const target = makeUiTarget();
		const first = trackedProxy(target);
		const second = trackedProxy(target);
		const original = second.formDialog;
		const bridge = {
			hasClient: () => false,
			request: async () => ({ data: { web: "1" } }),
			cancel: () => {},
		};

		decorateUiContext({ ui: first, mode: "tui", isSubagent: false, bridge });

		expect(second.formDialog).not.toBe(original);
		expect(Object.getOwnPropertyDescriptor(target, "formDialog").value).toBe(second.formDialog);
	});

	test("does not decorate outside tui mode or in subagents", async () => {
		const { decorateUiContext } = await load();
		const target = makeUiTarget();
		const ui = trackedProxy(target);
		const original = ui.formDialog;
		const bridge = { hasClient: () => false, request: async () => ({}), cancel: () => {} };

		decorateUiContext({ ui, mode: "rpc", isSubagent: false, bridge });
		expect(ui.formDialog).toBe(original);

		decorateUiContext({ ui, mode: "tui", isSubagent: true, bridge });
		expect(ui.formDialog).toBe(original);
	});

	test("a web answer aborts the native formDialog signal and returns the web result", async () => {
		const { decorateUiContext } = await load();
		const target = makeUiTarget();
		let nativeSignal;
		target.formDialog = (_html, options) =>
			new Promise((resolve) => {
				nativeSignal = options.signal;
				options.signal.addEventListener("abort", () => resolve(undefined), { once: true });
			});
		const ui = trackedProxy(target);
		const bridge = {
			hasClient: () => true,
			request: async () => ({ data: { choice: "web" } }),
			cancel: () => {},
		};

		decorateUiContext({ ui, mode: "tui", isSubagent: false, bridge });
		const result = await ui.formDialog("<form></form>", {});

		expect(result).toEqual({ data: { choice: "web" } });
		expect(nativeSignal.aborted).toBe(true);
	});

	test("a native answer aborts only this web interaction and returns the native result", async () => {
		const { decorateUiContext } = await load();
		const target = makeUiTarget();
		target.formDialog = async () => ({ data: { native: "1" } });
		const ui = trackedProxy(target);
		let webSignal;
		const bridge = {
			hasClient: () => true,
			request: (_kind, _args, options) => {
				webSignal = options?.signal;
				return new Promise(() => {});
			},
			cancel: spy(),
		};

		decorateUiContext({ ui, mode: "tui", isSubagent: false, bridge });
		const result = await ui.formDialog("<form></form>", {});

		expect(result).toEqual({ data: { native: "1" } });
		expect(webSignal?.aborted).toBe(true);
		expect(bridge.cancel.called()).toBe(false);
	});
});

describe("bindComposerBridge", () => {
	test("mirrors local edits and submissions without overriding host onSubmit", async () => {
		const { bindComposerBridge } = await load();
		const composer = makeFakeComposer();
		const bridge = { draft: spy(), completion: spy() };
		const hostSubmit = spy();
		composer.onSubmit = hostSubmit;

		const binding = bindComposerBridge({ composer, bridge });
		composer.type("hello\nworld");

		expect(binding.getText()).toBe("hello\nworld");
		expect(binding.getCursor()).toEqual({ line: 1, col: 5 });
		expect(bridge.draft.called()).toBe(true);
		expect(bridge.draft.calls.at(-1)[0].text).toBe("hello\nworld");

		binding.submitRemote("hello\nworld");
		expect(hostSubmit.calls.at(-1)[0]).toBe("hello\nworld");
		expect(bridge.draft.calls.at(-1)[0].text).toBe("");
		binding.dispose();
	});

	test("applying a remote draft never echoes back to the bridge and triggers slash completion via field edit", async () => {
		const { bindComposerBridge } = await load();
		const composer = makeFakeComposer();
		const bridge = { draft: spy(), completion: spy() };
		const dispatch = {
			pathTo: (_roots, target) => [composer.node, target],
			keypathOf: () => "input",
			bubbleEvent: (path, event) => path.at(-1).props().onEdit(event),
		};

		const binding = bindComposerBridge({ composer, bridge, dispatch });

		expect(binding.applyRemoteDraft({ text: "plain remote" })).toBe(true);
		expect(binding.getText()).toBe("plain remote");
		expect(bridge.draft.called()).toBe(false);
		expect(composer.completing()).toBe(false);

		expect(binding.applyRemoteDraft({ text: "/mo" })).toBe(true);
		expect(binding.getText()).toBe("/mo");
		expect(composer.completing()).toBe(true);
		expect(bridge.draft.called()).toBe(false);
		expect(bridge.completion.calls.at(-1)[0]).toMatchObject({ open: true, prefix: "/mo" });

		// Clearing remote draft dismisses completion cleanly.
		expect(binding.applyRemoteDraft({ text: "" })).toBe(true);
		expect(composer.completing()).toBe(false);
		expect(bridge.draft.called()).toBe(false);
		binding.dispose();
	});

	test("rebinding a composer disposes the previous bridge listener", async () => {
		const { bindComposerBridge } = await load();
		const composer = makeFakeComposer();
		const oldBridge = { draft: spy() };
		const newBridge = { draft: spy() };

		bindComposerBridge({ composer, bridge: oldBridge });
		const second = bindComposerBridge({ composer, bridge: newBridge });
		composer.type("next");

		expect(oldBridge.draft.called()).toBe(false);
		expect(newBridge.draft.calls.at(-1)[0].text).toBe("next");
		second.dispose();
	});

	test("extractCompletionState reads omp 19.3 autocomplete overlay list items", async () => {
		const { extractCompletionState } = await load();
		const composer = makeFakeComposer("/sw");
		const listNode = {
			kind: "list",
			key: () => "list",
			props: () => ({ selected: "switch" }),
			children: () => [
				{
					kind: "item",
					key: () => "switch",
					props: () => ({
						term: { label: "/switch", detail: "Switch model for this session" },
						value: [{ t: "Model: gpt-5" }],
					}),
					children: () => [],
				},
			],
		};
		composer.setPopup(true, {
			kind: "overlay",
			key: () => "complete",
			props: () => ({ role: "omp.autocomplete" }),
			children: () => [{ kind: "col", props: () => ({}), children: () => [listNode] }],
		});

		const completion = extractCompletionState(composer);
		expect(completion).toEqual({
			open: true,
			prefix: "/sw",
			items: [
				{
					value: "switch",
					label: "/switch",
					description: "Switch model for this session",
					hint: "Model: gpt-5",
					disabled: false,
				},
			],
			selectedIndex: 0,
			enterAccepts: true,
		});
	});
});

describe("attachSurfaceWatcher & routeSurfaceEvent", () => {
	test("drives a 4-arg omp 19.3 Reconciler, ships JSON-safe overlay summaries, and disposes cleanly", async () => {
		const { attachSurfaceWatcher } = await load();
		let dirtyCallback = null;
		let disposed = false;
		const overlayNode = {
			kind: "picker",
			key: () => "model-picker",
			props: () => ({ title: "Choose a model" }),
			children: () => [{ cyclic: {} }],
		};
		overlayNode.children()[0].cyclic.self = overlayNode;
		const hiddenNode = {
			kind: "overlay",
			key: () => "hidden",
			props: () => ({ hidden: true }),
			children: () => [],
		};
		const surface = {
			main: () => [],
			dock: () => [],
			layer: () => [overlayNode, hiddenNode],
			focused: () => null,
		};
		let nextOps = [["add", "main", "s:web", null, { id: "main", k: "col" }]];
		class FakeReconciler193 {
			constructor(s, root, env, onDirty) {
				this.surface = s;
				this.root = root;
				this.env = env;
				dirtyCallback = onDirty;
			}
			idOf(node) {
				return node === overlayNode ? "layer/model-picker" : undefined;
			}
			reconcile() {
				const out = nextOps;
				nextOps = [];
				return { ops: out, blobs: new Set() };
			}
			dispose() {
				disposed = true;
			}
		}

		const frames = [];
		const watcher = attachSurfaceWatcher({
			surface,
			shell: { size: () => ({ columns: 100, rows: 30 }) },
			ReconcilerClass: FakeReconciler193,
			onFrame: (frame) => frames.push(frame),
		});

		await Promise.resolve();
		expect(frames).toHaveLength(1);
		expect(frames[0].sf).toBe("s:web");
		expect(frames[0].ops).toHaveLength(1);
		expect(frames[0].overlays).toEqual([
			{ id: "layer/model-picker", kind: "picker", title: "Choose a model" },
		]);
		expect(() => JSON.stringify(frames[0])).not.toThrow();

		// Empty reconcile with unchanged overlays emits nothing.
		dirtyCallback();
		await Promise.resolve();
		expect(frames).toHaveLength(1);

		watcher.dispose();
		expect(disposed).toBe(true);
	});

	test("routes decoded raw_keys through shell.input and TSP node events through dispatch.bubbleEvent", async () => {
		const { routeSurfaceEvent } = await load();
		const shellEvents = [];
		const shell = { input: (ev) => shellEvents.push(ev) };
		const bubbled = [];
		const editorField = {
			kind: "editor",
			props: () => ({ sendable: true, text: "hello" }),
		};
		const listNode = {
			kind: "list",
			props: () => ({}),
		};
		const reconciler = {
			resolve: ({ id }) => (id === "dock/input" ? [editorField] : id === "layer/list" ? [listNode] : null),
			itemKey: (_id, item) => `resolved:${item}`,
		};
		const dispatch = {
			decodeInput: (data) => [{ type: "key", key: { id: "up", raw: data } }],
			keypathOf: (path) => (path[0] === editorField ? "line/input" : "list"),
			bubbleEvent: (path, ui) => {
				bubbled.push({ target: path.at(-1), ui });
				return true;
			},
		};
		const afterInput = spy();

		expect(
			routeSurfaceEvent({
				reconciler,
				shell,
				dispatch,
				onAfterInput: afterInput,
				event: { ev: "raw_keys", data: "\u001b[A" },
			}),
		).toEqual({ ok: true });
		expect(shellEvents).toEqual([{ type: "key", key: { id: "up", raw: "\u001b[A" } }]);
		expect(afterInput.called()).toBe(true);

		expect(
			routeSurfaceEvent({
				reconciler,
				shell,
				dispatch,
				event: { ev: "send", id: "dock/input", text: "ship it" },
			}),
		).toEqual({ ok: true });
		expect(bubbled.at(-1).ui).toEqual({ type: "send", key: "line/input", text: "ship it" });

		expect(
			routeSurfaceEvent({
				reconciler,
				shell,
				dispatch,
				event: { ev: "select", id: "layer/list", item: "layer/list/2" },
			}),
		).toEqual({ ok: true });
		expect(bubbled.at(-1).ui).toEqual({ type: "select", key: "list", item: "resolved:layer/list/2" });

		// Rejects unavailable raw input without claiming success.
		expect(routeSurfaceEvent({ event: { ev: "raw_keys", data: "x" } })).toEqual({ ok: false });
	});

	const liveTest = hasLiveOmp193 ? test : test.skip;
	liveTest("integrates end-to-end with live omp 19.3 Surface, Reconciler, and Composer", async () => {
		const { attachSurfaceWatcher, bindComposerBridge, routeSurfaceEvent } = await load();
		const tui = await import(`${OMP_BASE}/pi-tui/src/index.ts`);
		const { Reconciler } = await import(`${OMP_BASE}/pi-tui/src/native/reconcile.ts`);
		const dispatchMod = await import(`${OMP_BASE}/pi-tui/src/dispatch.ts`);
		const { decodeInput } = await import(`${OMP_BASE}/pi-tui/src/driver/input/decoder.ts`);
		const { Composer } = await import(`${OMP_BASE}/pi-coding-agent/src/ui/composer/composer.tsx`);
		const { applyTspOpsToDocument } = await import("../../host-omp-ui/src/station/domain/surface-fence.mjs");

		const composer = new Composer({ shape: "box" });
		const submitted = [];
		composer.onSubmit = (text) => submitted.push(text);

		const surface = tui.createSurface(() => ({
			main: () => [tui.jsx("text", { key: "hello", text: "Transcript ready" })],
			dock: () => [composer.node],
			layer: () => [],
		}));
		surface.focus(composer.field);

		let doc = null;
		const frames = [];
		const watcher = attachSurfaceWatcher({
			surface,
			shell: { size: () => ({ columns: 100, rows: 30 }) },
			ReconcilerClass: Reconciler,
			onFrame: (frame) => {
				frames.push(frame);
				doc = applyTspOpsToDocument(doc, frame.ops);
			},
		});

		await Promise.resolve();
		expect(frames.length).toBeGreaterThan(0);
		expect(JSON.stringify(doc)).toContain("Transcript ready");

		const drafts = [];
		const binding = bindComposerBridge({
			composer,
			bridge: { draft: (d) => drafts.push(d), completion: () => {} },
			reactive: tui,
			dispatch: { ...dispatchMod, decodeInput },
		});

		// Local terminal edit reactive mirror -> Web
		composer.setText("live from tui");
		expect(drafts.at(-1)?.text).toBe("live from tui");

		// Web remote draft -> TUI without echoing back
		const countBefore = drafts.length;
		expect(binding.applyRemoteDraft({ text: "from web browser" })).toBe(true);
		expect(composer.text()).toBe("from web browser");
		expect(drafts.length).toBe(countBefore);

		// Web TSP `send` event routed through real Reconciler + bubbleEvent -> Composer.onSubmit
		const fieldId = watcher.reconciler.idOf(composer.field);
		expect(typeof fieldId).toBe("string");
		const sent = routeSurfaceEvent({
			reconciler: watcher.reconciler,
			surface,
			dispatch: { ...dispatchMod, decodeInput },
			reactive: tui,
			event: { ev: "send", id: fieldId, text: "submitted over tsp" },
		});
		expect(sent).toEqual({ ok: true });
		expect(submitted).toEqual(["submitted over tsp"]);

		binding.dispose();
		watcher.dispose();
		surface.dispose();
	});
});
