// Shared data primitives: shape predicates, result constructors, and amount
// rendering. One home for the helpers that the scope, relay and station layers
// all need, so a fix in one place reaches every caller.
//
// Pure functions only: no imports, no state, no I/O.

// -- Shape predicates -------------------------------------------------------

// "Plain" is a shape, not a realm. The `js` tool compiles model code in its own
// `vm` context, so a payload built there carries that context's
// `Object.prototype`; comparing against this realm's `Object.prototype` refused
// every fork issued from inside a script. What must stay refused is the class
// instance, the Date, the Map, the array: each has a prototype with something
// above it.
function isPlainObject(value) {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	if (proto === null) return true;
	// `Object.prototype` of any realm is itself a plain object whose prototype is
	// null, so a literal's chain ends one link above the literal.
	return Object.getPrototypeOf(proto) === null;
}

// The strict predicate for values this process built itself: the prototype must
// be this realm's `Object.prototype`. Use it at a serialization boundary, where
// a value from another realm means the payload crossed a boundary it should not
// have. `relay/state.mjs` keeps this meaning for its own `isPlainObject`.
function isLocalPlainObject(value) {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

// -- Small value predicates -------------------------------------------------

function isNonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "";
}

// Complex tool arguments may arrive as a live value or as serialized JSON.
// Prefer the live JS object/array, decode only a JSON-looking string, and
// leave every other string alone so a literal payload is never guessed.
function coerceComplex(value) {
	if (typeof value !== "string") return value;
	const text = value.trim();
	if (text === "" || (text[0] !== "{" && text[0] !== "[")) return value;
	try {
		const parsed = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" ? parsed : value;
	} catch {
		return value;
	}
}

// -- Result constructors ----------------------------------------------------

// A refused decision. `details` is omitted from the object when the caller did
// not supply one, so a two-argument result keeps the exact same shape as before.
function failure(code, reason, details) {
	const out = { ok: false, code, reason };
	if (details !== undefined) out.details = details;
	return out;
}

// -- Object helpers ---------------------------------------------------------

// Define an own data property. This is safe for keys such as "__proto__".
function put(object, key, value) {
	Object.defineProperty(object, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

export {
	isPlainObject,
	isLocalPlainObject,
	isNonEmptyString,
	coerceComplex,
	failure,
	put,
};
