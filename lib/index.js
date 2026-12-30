import { randomBytes, randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
import { closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { Client } from "ssh2";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isAbsolute as isAbsolute$1, join as join$1 } from "node:path/posix";
import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { createServer } from "node:net";
import { unlink } from "node:fs/promises";
import { WebSocket, WebSocketServer } from "ws";
import { defineTool } from "@deepseek-ai/dsh-tools";
//#region src/authorization.ts
var AuthorizationError = class extends Error {
	code;
	constructor(code, message, options) {
		super(message, options);
		this.name = "AuthorizationError";
		this.code = code;
	}
};
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function isObject(value) {
	return typeof value === "object" && value !== null;
}
function isDisposer(value) {
	return typeof value === "function";
}
function normalizeBindingId(bindingId) {
	if (typeof bindingId !== "string" || bindingId.length === 0) throw new AuthorizationError("INVALID_BINDING", "binding is invalid");
	return bindingId;
}
function normalizeAgent(agent) {
	if (!isObject(agent) || typeof agent.id !== "string" || agent.id.length === 0) throw new AuthorizationError("INVALID_AGENT", "agent is invalid");
	return agent;
}
function normalizeAlias(alias) {
	if (typeof alias !== "string" || alias.length === 0 || alias.trim() !== alias) throw new AuthorizationError("INVALID_ALIAS", "alias is invalid");
	return alias;
}
function normalizeAliasList(input) {
	const values = typeof input === "string" ? [input] : input;
	if (values === void 0 || values === null || typeof values[Symbol.iterator] !== "function") throw new AuthorizationError("INVALID_ALIAS", "aliases are invalid");
	const result = /* @__PURE__ */ new Set();
	for (const alias of values) result.add(normalizeAlias(alias));
	return result;
}
function sorted(values) {
	return [...values].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}
function sameSet(left, right) {
	if (left.size !== right.size) return false;
	for (const value of left) if (!right.has(value)) return false;
	return true;
}
function callbacksObject(value) {
	if (value === void 0) return {};
	if (typeof value === "function") return { register: value };
	return value;
}
function pickRegistration(local, defaults) {
	const localObject = callbacksObject(local);
	return localObject.register ?? localObject.registerTools ?? localObject.registerScopedTools ?? defaults.register ?? defaults.registerTools ?? defaults.registerScopedTools;
}
function pickNotification(local, defaults) {
	const localObject = callbacksObject(local);
	return localObject.notify ?? localObject.notifyChange ?? localObject.onToolsChange ?? defaults.notify ?? defaults.notifyChange ?? defaults.onToolsChange;
}
function callbacksSpecified(value) {
	return typeof value === "function" || isObject(value) && (hasOwn(value, "register") || hasOwn(value, "registerTools") || hasOwn(value, "registerScopedTools") || hasOwn(value, "notify") || hasOwn(value, "notifyChange") || hasOwn(value, "onToolsChange"));
}
function freezeSnapshot(snapshot) {
	Object.freeze(snapshot.aliases);
	Object.freeze(snapshot.tunnels);
	return Object.freeze(snapshot);
}
/**
* Host-side authorization registry.  All authorization changes for one
* binding are serialized; different bindings do not block one another.
*/
var HostAuthorizationRegistry = class {
	recordsByAgent = /* @__PURE__ */ new Map();
	recordsByBinding = /* @__PURE__ */ new Map();
	retired = /* @__PURE__ */ new WeakMap();
	usedBindings = /* @__PURE__ */ new Set();
	defaultCallbacks;
	resolveLiveAgent;
	isLiveHook;
	operationSequence = 0;
	registryDisposePromise;
	disposed = false;
	constructor(options = {}) {
		this.defaultCallbacks = {
			...options.callbacks,
			register: options.register ?? options.callbacks?.register,
			registerTools: options.registerTools ?? options.callbacks?.registerTools,
			registerScopedTools: options.registerScopedTools ?? options.callbacks?.registerScopedTools,
			notify: options.notify ?? options.callbacks?.notify,
			notifyChange: options.notifyChange ?? options.callbacks?.notifyChange,
			onToolsChange: options.onToolsChange ?? options.callbacks?.onToolsChange
		};
		this.resolveLiveAgent = options.resolveLiveAgent ?? options.liveAgent;
		this.isLiveHook = options.isLiveAgent;
	}
	/**
	* Create the empty authorization state for one exact live Agent object.
	* Binding ids are one-time opaque generations; an id cannot be reused for a
	* different object (or resurrected after disposal).
	*/
	bind(agentInput, bindingIdInput, owner) {
		if (this.disposed) throw new AuthorizationError("REGISTRY_DISPOSED", "authorization registry is disposed");
		const agent = normalizeAgent(agentInput);
		const bindingId = normalizeBindingId(bindingIdInput);
		this.requireLiveForBind(agent);
		const existingByBinding = this.recordsByBinding.get(bindingId);
		if (existingByBinding !== void 0 && existingByBinding.agent !== agent) throw new AuthorizationError("BINDING_CONFLICT", "binding is already in use");
		const existing = this.recordsByAgent.get(agent);
		if (existing !== void 0 && existing.bindingId !== bindingId) this.invalidateForReplacement(existing);
		if (existing !== void 0 && existing.bindingId === bindingId) {
			if (owner !== void 0) {
				existing.owner = owner;
				existing.ownerDisposer = this.ownerDisposer(owner);
				existing.ownerDisposed = false;
			}
			return this.makeSnapshot(existing);
		}
		if (this.usedBindings.has(bindingId)) throw new AuthorizationError("BINDING_CONFLICT", "binding is no longer valid");
		const record = {
			agent,
			bindingId,
			owner,
			ownerDisposer: this.ownerDisposer(owner),
			aliases: /* @__PURE__ */ new Set(),
			epoch: 0,
			operations: /* @__PURE__ */ new Set(),
			tunnels: /* @__PURE__ */ new Map(),
			queue: Promise.resolve(),
			disposed: false,
			ownerDisposed: false
		};
		this.usedBindings.add(bindingId);
		this.recordsByAgent.set(agent, record);
		this.recordsByBinding.set(bindingId, record);
		return this.makeSnapshot(record);
	}
	/**
	* Add aliases.  Concurrent calls on one binding are merged in invocation
	* order, so independent additions are never lost and duplicate additions are
	* no-ops.
	*/
	authorize(agentInput, bindingIdInput, aliasesInput, callbacks) {
		let record;
		let aliases;
		try {
			record = this.requireRecord(agentInput, bindingIdInput);
			aliases = normalizeAliasList(aliasesInput);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.enqueue(record, async () => {
			this.ensureCurrent(record);
			const nextAliases = new Set(record.aliases);
			for (const alias of aliases) nextAliases.add(alias);
			if (sameSet(nextAliases, record.aliases)) return this.makeSnapshot(record);
			return this.commitAuthorization(record, nextAliases, "authorize", callbacks);
		});
	}
	/**
	* Remove aliases.  Omitting aliases revokes the complete allowlist.  An
	* explicit empty collection is a deterministic idempotent no-op.
	*/
	revoke(agentInput, bindingIdInput, aliasesOrCallbacks, callbacks) {
		let record;
		let aliases;
		let transactionCallbacks = callbacks;
		try {
			record = this.requireRecord(agentInput, bindingIdInput);
			if (aliasesOrCallbacks === void 0) aliases = void 0;
			else if (callbacksSpecified(aliasesOrCallbacks)) {
				aliases = void 0;
				transactionCallbacks = aliasesOrCallbacks;
			} else aliases = normalizeAliasList(aliasesOrCallbacks);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.enqueue(record, async () => {
			this.ensureCurrent(record);
			const nextAliases = aliases === void 0 ? /* @__PURE__ */ new Set() : new Set([...record.aliases].filter((alias) => !aliases.has(alias)));
			if (sameSet(nextAliases, record.aliases)) return this.makeSnapshot(record);
			return this.commitAuthorization(record, nextAliases, "revoke", transactionCallbacks);
		});
	}
	snapshot(agentInput, bindingIdInput) {
		if (agentInput === void 0) return [...this.recordsByAgent.values()].filter((record) => !record.disposed).sort((a, b) => a.agent.id.localeCompare(b.agent.id) || a.bindingId.localeCompare(b.bindingId)).map((record) => this.makeSnapshot(record));
		const agent = normalizeAgent(agentInput);
		const record = this.recordsByAgent.get(agent);
		if (record === void 0 || record.disposed) return void 0;
		if (bindingIdInput !== void 0 && record.bindingId !== bindingIdInput) return void 0;
		return this.makeSnapshot(record);
	}
	/**
	* Assert the exact Agent object, binding generation, current liveness, alias,
	* and (when supplied) closure epoch.  This is the execution-time guard used
	* by old tool closures.
	*/
	assertAuthorized(agentInput, bindingIdInput, aliasInput, expectedEpoch) {
		const agent = normalizeAgent(agentInput);
		const bindingId = normalizeBindingId(bindingIdInput);
		const alias = normalizeAlias(aliasInput);
		const record = this.recordsByAgent.get(agent);
		if (record === void 0) throw new AuthorizationError("NOT_BOUND", "agent is not authorized");
		if (record.bindingId !== bindingId) throw new AuthorizationError("BINDING_MISMATCH", "binding is not authorized");
		if (record.disposed) throw new AuthorizationError("DISPOSED", "agent is disposed");
		if (!this.isCurrentLive(record)) throw new AuthorizationError("NOT_LIVE", "agent is no longer live");
		if (expectedEpoch !== void 0 && record.epoch !== expectedEpoch) throw new AuthorizationError("STALE_EPOCH", "authorization generation is stale");
		if (!record.aliases.has(alias)) throw new AuthorizationError("UNAUTHORIZED", "alias is not authorized");
		return this.makeSnapshot(record);
	}
	/** Return whether an exact object/binding is still present and live. */
	isLive(agentInput, bindingIdInput) {
		let agent;
		try {
			agent = normalizeAgent(agentInput);
		} catch {
			return false;
		}
		const record = this.recordsByAgent.get(agent);
		if (record === void 0 || record.disposed) return false;
		if (bindingIdInput !== void 0 && record.bindingId !== bindingIdInput) return false;
		return this.isCurrentLive(record);
	}
	/**
	* Register a cooperative operation.  Revoking its alias aborts the
	* controller and makes both `active` and `assertActive()` fail closed.
	*/
	registerOperation(agentInput, bindingIdInput, aliasInput, options) {
		const record = this.requireRecord(agentInput, bindingIdInput);
		const current = this.assertAuthorized(agentInput, bindingIdInput, aliasInput);
		const alias = normalizeAlias(aliasInput);
		let operationId;
		let controller;
		let externalSignal;
		if (typeof options === "string") operationId = options;
		else if (typeof AbortController !== "undefined" && options instanceof AbortController) controller = options;
		else if (isObject(options)) {
			operationId = typeof options.id === "string" ? options.id : void 0;
			controller = options.controller instanceof AbortController ? options.controller : void 0;
			externalSignal = options.signal instanceof AbortSignal ? options.signal : void 0;
		}
		if (operationId !== void 0 && operationId.length === 0) throw new AuthorizationError("INVALID_OPERATION", "operation is invalid");
		controller ??= new AbortController();
		if (externalSignal?.aborted === true) controller.abort(externalSignal.reason);
		const id = operationId ?? `operation-${++this.operationSequence}`;
		const internal = {
			id,
			alias,
			epoch: current.epoch,
			controller,
			lease: void 0
		};
		const lease = {
			id,
			alias,
			epoch: current.epoch,
			controller,
			signal: controller.signal,
			get active() {
				return !internal.controller.signal.aborted && record.operations.has(internal) && !record.disposed && record.aliases.has(internal.alias) && record.epoch >= internal.epoch && thisRegistry.isCurrentLive(record);
			},
			release: () => {
				if (!record.operations.delete(internal)) return;
				internal.detachExternalSignal?.();
			},
			assertActive: () => {
				if (!lease.active) throw new AuthorizationError("UNAUTHORIZED", "operation is no longer authorized");
			}
		};
		const thisRegistry = this;
		internal.lease = lease;
		if (externalSignal !== void 0 && !externalSignal.aborted) {
			const onAbort = () => controller.abort(externalSignal.reason);
			externalSignal.addEventListener("abort", onAbort, { once: true });
			internal.detachExternalSignal = () => externalSignal.removeEventListener("abort", onAbort);
		}
		record.operations.add(internal);
		return lease;
	}
	registerTunnel(agentInput, bindingIdInput, registrationOrId, aliasInput, ownerInput, disposerInput) {
		const record = this.requireRecord(agentInput, bindingIdInput);
		const registration = typeof registrationOrId === "string" ? {
			id: registrationOrId,
			alias: aliasInput ?? "",
			owner: ownerInput,
			dispose: disposerInput
		} : registrationOrId;
		if (typeof registration.id !== "string" || registration.id.length === 0 || typeof registration.alias !== "string") throw new AuthorizationError("INVALID_TUNNEL", "tunnel is invalid");
		const alias = normalizeAlias(registration.alias);
		this.assertAuthorized(agentInput, bindingIdInput, alias);
		if (record.tunnels.has(registration.id)) {
			const existing = record.tunnels.get(registration.id);
			if (existing.alias !== alias) throw new AuthorizationError("TUNNEL_CONFLICT", "tunnel id is already owned");
			return this.tunnelSnapshot(existing);
		}
		const tunnel = {
			id: registration.id,
			alias,
			bindingId: record.bindingId,
			epoch: record.epoch,
			owner: registration.owner === void 0 ? record.owner : registration.owner,
			disposer: registration.dispose ?? registration.disposer
		};
		record.tunnels.set(tunnel.id, tunnel);
		return this.tunnelSnapshot(tunnel);
	}
	/** Return only tunnels owned by the exact Agent/binding pair. */
	ownedTunnels(agentInput, bindingIdInput) {
		const record = this.recordsByAgent.get(agentInput);
		if (record === void 0 || record.disposed || record.bindingId !== bindingIdInput) return [];
		return [...record.tunnels.values()].sort((a, b) => a.id.localeCompare(b.id)).map((tunnel) => this.tunnelSnapshot(tunnel));
	}
	/** Explicitly release one owned tunnel. */
	async unregisterTunnel(agentInput, bindingIdInput, tunnelId) {
		const record = this.recordsByAgent.get(agentInput);
		if (record === void 0 || record.disposed || record.bindingId !== bindingIdInput) return false;
		const tunnel = record.tunnels.get(tunnelId);
		if (tunnel === void 0) return false;
		record.tunnels.delete(tunnelId);
		await this.callDisposer(tunnel.disposer);
		return true;
	}
	/**
	* Dispose one Agent binding.  State is made fail-closed synchronously, while
	* scoped disposers, tunnel owners, and lifecycle notifications are awaited.
	* Repeating the call returns the same cleanup promise.
	*/
	disposeAgent(agentInput, bindingIdInput) {
		let agent;
		try {
			agent = normalizeAgent(agentInput);
		} catch {
			return Promise.resolve();
		}
		const record = this.recordsByAgent.get(agent);
		if (record === void 0 || bindingIdInput !== void 0 && record.bindingId !== bindingIdInput) {
			if (bindingIdInput !== void 0) return this.retired.get(agent)?.get(bindingIdInput) ?? Promise.resolve();
			return Promise.resolve();
		}
		return this.startDisposal(record);
	}
	/** Dispose every current binding and the registry itself, idempotently. */
	dispose() {
		if (this.registryDisposePromise !== void 0) return this.registryDisposePromise;
		this.disposed = true;
		const records = [...this.recordsByAgent.values()];
		this.registryDisposePromise = Promise.all(records.map((record) => this.startDisposal(record))).then(() => void 0);
		return this.registryDisposePromise;
	}
	requireLiveForBind(agent) {
		if (this.resolveLiveAgent !== void 0 && this.resolveLiveAgent(agent.id) !== agent) throw new AuthorizationError("NOT_LIVE", "agent is not live");
		if (this.isLiveHook !== void 0 && !this.isLiveHook(agent)) throw new AuthorizationError("NOT_LIVE", "agent is not live");
	}
	isCurrentLive(record) {
		if (record.disposed || this.recordsByAgent.get(record.agent) !== record || this.recordsByBinding.get(record.bindingId) !== record) return false;
		try {
			if (this.resolveLiveAgent !== void 0 && this.resolveLiveAgent(record.agent.id) !== record.agent) return false;
			if (this.isLiveHook !== void 0 && !this.isLiveHook(record.agent)) return false;
		} catch {
			return false;
		}
		return true;
	}
	requireRecord(agentInput, bindingIdInput) {
		const agent = normalizeAgent(agentInput);
		const bindingId = normalizeBindingId(bindingIdInput);
		const record = this.recordsByAgent.get(agent);
		if (record === void 0) throw new AuthorizationError("NOT_BOUND", "agent is not authorized");
		if (record.bindingId !== bindingId) throw new AuthorizationError("BINDING_MISMATCH", "binding is not authorized");
		if (record.disposed) throw new AuthorizationError("DISPOSED", "agent is disposed");
		if (!this.isCurrentLive(record)) throw new AuthorizationError("NOT_LIVE", "agent is no longer live");
		return record;
	}
	ensureCurrent(record) {
		if (record.disposed) throw new AuthorizationError("DISPOSED", "agent is disposed");
		if (!this.isCurrentLive(record)) throw new AuthorizationError("NOT_LIVE", "agent is no longer live");
	}
	enqueue(record, task) {
		const next = record.queue.then(task, task);
		record.queue = next.then(() => void 0, () => void 0);
		return next;
	}
	makeSnapshot(record, disposed = record.disposed) {
		return freezeSnapshot({
			agent: record.agent,
			agentId: record.agent.id,
			bindingId: record.bindingId,
			aliases: Object.freeze(sorted(record.aliases)),
			epoch: record.epoch,
			owner: record.owner,
			disposed,
			activeOperations: [...record.operations].filter((operation) => !operation.controller.signal.aborted).length,
			tunnels: Object.freeze([...record.tunnels.values()].sort((a, b) => a.id.localeCompare(b.id)).map((tunnel) => this.tunnelSnapshot(tunnel)))
		});
	}
	tunnelSnapshot(tunnel) {
		return Object.freeze({
			id: tunnel.id,
			alias: tunnel.alias,
			bindingId: tunnel.bindingId,
			epoch: tunnel.epoch,
			owner: tunnel.owner
		});
	}
	async commitAuthorization(record, nextAliases, kind, callbacks) {
		const previous = this.makeSnapshot(record);
		const nextEpoch = record.epoch + 1;
		const proposed = this.snapshotForValues(record, nextAliases, nextEpoch, false);
		const registration = pickRegistration(callbacks, this.defaultCallbacks);
		const notification = pickNotification(callbacks, this.defaultCallbacks);
		let nextDisposer;
		let replaceDisposer = kind === "revoke" || registration !== void 0;
		let phase = "registration";
		try {
			if (registration !== void 0) {
				const registered = await registration({
					...proposed,
					previous,
					kind
				});
				nextDisposer = registered === void 0 ? void 0 : isDisposer(registered) ? registered : void 0;
				if (registered !== void 0 && nextDisposer === void 0) throw new Error("tool registration did not return a disposer");
			}
			phase = "notification";
			if (notification !== void 0) await notification(proposed, previous, kind);
			this.ensureCurrent(record);
		} catch (error) {
			if (nextDisposer !== void 0) await this.callDisposer(nextDisposer);
			const code = phase === "registration" ? "REGISTRATION_FAILED" : "NOTIFICATION_FAILED";
			throw new AuthorizationError(code, code === "REGISTRATION_FAILED" ? "scoped authorization registration failed" : "authorization change notification failed", { cause: error });
		}
		const oldDisposer = record.disposer;
		record.aliases = nextAliases;
		record.epoch = nextEpoch;
		record.disposer = replaceDisposer ? nextDisposer : oldDisposer;
		if (oldDisposer !== void 0 && oldDisposer !== record.disposer) await this.callDisposer(oldDisposer);
		if (kind === "revoke") {
			const revoked = new Set([...previous.aliases].filter((alias) => !nextAliases.has(alias)));
			await this.abortOperations(record, revoked);
			await this.retireTunnels(record, revoked);
		}
		return this.makeSnapshot(record);
	}
	snapshotForValues(record, aliases, epoch, disposed) {
		return freezeSnapshot({
			agent: record.agent,
			agentId: record.agent.id,
			bindingId: record.bindingId,
			aliases: Object.freeze(sorted(aliases)),
			epoch,
			owner: record.owner,
			disposed,
			activeOperations: [...record.operations].filter((operation) => !operation.controller.signal.aborted).length,
			tunnels: Object.freeze([...record.tunnels.values()].sort((a, b) => a.id.localeCompare(b.id)).map((tunnel) => this.tunnelSnapshot(tunnel)))
		});
	}
	async abortOperations(record, revoked) {
		for (const operation of [...record.operations]) {
			if (!revoked.has(operation.alias)) continue;
			record.operations.delete(operation);
			operation.detachExternalSignal?.();
			if (!operation.controller.signal.aborted) operation.controller.abort(new AuthorizationError("UNAUTHORIZED", "operation authorization was revoked"));
		}
	}
	async retireTunnels(record, revoked) {
		for (const tunnel of [...record.tunnels.values()]) {
			if (!revoked.has(tunnel.alias)) continue;
			record.tunnels.delete(tunnel.id);
			await this.callDisposer(tunnel.disposer);
		}
	}
	ownerDisposer(owner) {
		if (!isObject(owner) || typeof owner.dispose !== "function") return void 0;
		return () => owner.dispose();
	}
	async callDisposer(disposer) {
		if (disposer === void 0) return;
		try {
			await disposer();
		} catch {}
	}
	invalidateForReplacement(record) {
		if (record.disposed) return;
		record.disposed = true;
		record.epoch += 1;
		record.aliases.clear();
		for (const operation of record.operations) {
			operation.detachExternalSignal?.();
			if (!operation.controller.signal.aborted) operation.controller.abort(new AuthorizationError("DISPOSED", "binding was replaced"));
		}
		this.recordsByAgent.delete(record.agent);
		if (this.recordsByBinding.get(record.bindingId) === record) this.recordsByBinding.delete(record.bindingId);
		this.startDisposal(record);
	}
	startDisposal(record) {
		if (record.disposePromise !== void 0) return record.disposePromise;
		record.disposed = true;
		record.epoch += 1;
		record.aliases.clear();
		for (const operation of record.operations) {
			operation.detachExternalSignal?.();
			if (!operation.controller.signal.aborted) operation.controller.abort(new AuthorizationError("DISPOSED", "agent was disposed"));
		}
		this.recordsByAgent.delete(record.agent);
		if (this.recordsByBinding.get(record.bindingId) === record) this.recordsByBinding.delete(record.bindingId);
		const retiredForAgent = this.retired.get(record.agent) ?? /* @__PURE__ */ new Map();
		this.retired.set(record.agent, retiredForAgent);
		const cleanup = record.queue.catch(() => void 0).then(async () => {
			await this.callDisposer(record.disposer);
			record.disposer = void 0;
			for (const tunnel of record.tunnels.values()) await this.callDisposer(tunnel.disposer);
			record.tunnels.clear();
			record.operations.clear();
			if (!record.ownerDisposed) {
				record.ownerDisposed = true;
				await this.callDisposer(record.ownerDisposer);
			}
			const notification = pickNotification(void 0, this.defaultCallbacks);
			if (notification !== void 0) {
				const empty = this.snapshotForValues(record, /* @__PURE__ */ new Set(), record.epoch, true);
				try {
					await notification(empty, empty, "dispose");
				} catch {}
			}
		});
		record.disposePromise = cleanup;
		retiredForAgent.set(record.bindingId, cleanup);
		return cleanup;
	}
};
//#endregion
//#region src/binding.ts
/** Non-sensitive fail-closed error used by routes and client adapters. */
var BindingError = class extends Error {
	code;
	constructor(code, message, options) {
		super(message, options);
		this.name = "BindingError";
		this.code = code;
	}
};
function validOpaque(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 512;
}
function requireGeneration(value) {
	if (!validOpaque(value)) throw new BindingError("INVALID_REQUEST", "authorization binding is invalid");
	return value;
}
function statusOf(snapshot, generation) {
	return Object.freeze({
		generation,
		revision: snapshot.epoch,
		epoch: snapshot.epoch,
		authorizedAliases: Object.freeze([...snapshot.aliases])
	});
}
/**
* Capability-backed Host authorization service.
*
* `issue()` is deliberately object-based: integrations must pass the exact
* Agent instance obtained from the official live-agent registry.  The route
* layer never exposes issue() and never turns a submitted session id into an
* Agent.  Every read and mutation resolves the capability again and checks
* exact object identity, liveness, and generation.
*/
var HostBindingAdapter = class {
	options;
	records = /* @__PURE__ */ new Map();
	recordsByAgent = /* @__PURE__ */ new WeakMap();
	usedCapabilities = /* @__PURE__ */ new Set();
	usedBindingIds = /* @__PURE__ */ new Set();
	queues = /* @__PURE__ */ new Map();
	disposed = false;
	/** The registry is exposed for trusted Host integrations and scoped-tool adapters. */
	registry;
	constructor(options) {
		this.options = options;
		this.registry = options.registry;
	}
	/** Issue a generation-bound capability for an already trusted exact Agent. */
	issue(agent, owner) {
		this.ensureAvailable();
		const existing = this.recordsByAgent.get(agent);
		if (existing !== void 0) {
			this.assertExactLive(agent);
			const snapshot = this.options.registry.snapshot(agent, existing.bindingId);
			if (snapshot !== void 0 && !snapshot.disposed) return Object.freeze({
				capability: existing.capability,
				generation: existing.generation,
				revision: snapshot.epoch,
				epoch: snapshot.epoch
			});
			this.records.delete(existing.capability);
			this.recordsByAgent.delete(agent);
		}
		this.assertExactLive(agent, false);
		const generation = this.readGeneration();
		const capability = this.createUnique(this.options.createCapability, "capability");
		const existingSnapshot = this.options.registry.snapshot(agent);
		const bindingId = existingSnapshot === void 0 ? this.createUnique(this.options.createBindingId, "binding") : existingSnapshot.bindingId;
		const snapshot = existingSnapshot === void 0 ? this.options.registry.bind(agent, bindingId, owner) : existingSnapshot;
		if (existingSnapshot === void 0) this.usedBindingIds.add(bindingId);
		this.usedCapabilities.add(capability);
		const record = {
			capability,
			generation,
			agent,
			bindingId
		};
		this.records.set(capability, record);
		this.recordsByAgent.set(agent, record);
		return Object.freeze({
			capability,
			generation,
			revision: snapshot.epoch,
			epoch: snapshot.epoch
		});
	}
	/**
	* Issue a capability only for the exact Agent that the trusted Remote Context
	* resolver selected for this invocation. The caller must already be inside a
	* Host Remote method whose `agent` parameter was resolved by the official
	* Typert lookup/context adapter; no wire identity is accepted here.
	*/
	issueForResolvedAgent(agent, owner) {
		return this.issue(agent, owner);
	}
	/** Explicitly invalidate one capability and its exact Agent binding. */
	async revokeCapability(request) {
		const resolved = this.resolve(request);
		this.records.delete(resolved.capability);
		this.recordsByAgent.delete(resolved.agent);
		await this.options.registry.disposeAgent(resolved.agent, resolved.bindingId);
	}
	/** Resolve a capability, never a raw session id, to an exact live Agent. */
	resolve(request) {
		this.ensureAvailable();
		const capability = this.requireCapability(request?.capability);
		const generation = requireGeneration(request?.generation);
		const record = this.records.get(capability);
		if (record === void 0) throw new BindingError("CAPABILITY_NOT_FOUND", "authorization binding unavailable");
		if (record.generation !== generation) throw new BindingError("STALE_CAPABILITY", "authorization binding is stale");
		if (this.readGeneration() !== generation) throw new BindingError("STALE_GENERATION", "authorization generation is stale");
		this.assertExactLive(record.agent);
		const snapshot = this.options.registry.snapshot(record.agent, record.bindingId);
		if (snapshot === void 0 || snapshot.disposed) throw new BindingError("STALE_CAPABILITY", "authorization binding is stale");
		return Object.freeze({
			agent: record.agent,
			bindingId: record.bindingId,
			capability,
			generation,
			snapshot
		});
	}
	/** Return current state for a capability. */
	status(request) {
		const resolved = this.resolve(request);
		return statusOf(resolved.snapshot, resolved.generation);
	}
	/** Add aliases only if the caller presents the current revision. */
	authorize(request, aliases, expectedRevision) {
		return this.enqueue(request, expectedRevision, async (resolved) => {
			return statusOf(await this.options.registry.authorize(resolved.agent, resolved.bindingId, aliases), resolved.generation);
		});
	}
	/** Remove aliases only if the caller presents the current revision. */
	revoke(request, aliases, expectedRevision) {
		return this.enqueue(request, expectedRevision, async (resolved) => {
			return statusOf(aliases === void 0 ? await this.options.registry.revoke(resolved.agent, resolved.bindingId) : await this.options.registry.revoke(resolved.agent, resolved.bindingId, aliases), resolved.generation);
		});
	}
	/** Invalidate every capability and prevent future issuance. */
	async dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.records.clear();
		await this.options.registry.dispose();
	}
	enqueue(request, expectedRevision, operation) {
		if (!Number.isInteger(expectedRevision) || expectedRevision < 0) return Promise.reject(new BindingError("INVALID_REQUEST", "authorization revision is invalid"));
		const capability = this.requireCapability(request?.capability);
		const next = (this.queues.get(capability) ?? Promise.resolve()).then(async () => {
			const resolved = this.resolve(request);
			if (resolved.snapshot.epoch !== expectedRevision) throw new BindingError("STALE_REVISION", "authorization revision is stale");
			return operation(resolved);
		});
		const queued = next.then(() => void 0, () => void 0);
		this.queues.set(capability, queued);
		queued.then(() => {
			if (this.queues.get(capability) === queued) this.queues.delete(capability);
		}, () => {
			if (this.queues.get(capability) === queued) this.queues.delete(capability);
		});
		return next;
	}
	ensureAvailable() {
		if (this.disposed) throw new BindingError("ADAPTER_DISPOSED", "authorization binding unavailable");
	}
	requireCapability(value) {
		if (!validOpaque(value)) throw new BindingError("INVALID_REQUEST", "authorization binding is invalid");
		return value;
	}
	readGeneration() {
		try {
			return requireGeneration(this.options.currentGeneration());
		} catch (error) {
			if (error instanceof BindingError) throw error;
			throw new BindingError("STALE_GENERATION", "authorization generation is unavailable", { cause: error });
		}
	}
	assertExactLive(agent, requireRegistryLive = true) {
		if (agent === null || typeof agent !== "object" || typeof agent.id !== "string" || agent.id.length === 0) throw new BindingError("AGENT_NOT_LIVE", "authorization binding unavailable");
		let resolved;
		try {
			resolved = this.options.resolveLiveAgent(agent.id);
		} catch (error) {
			throw new BindingError("AGENT_NOT_LIVE", "authorization binding unavailable", { cause: error });
		}
		if (resolved !== agent || requireRegistryLive && !this.options.registry.isLive(agent)) throw new BindingError("AGENT_NOT_LIVE", "authorization binding unavailable");
	}
	createUnique(factory, kind) {
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const value = factory();
			if (!validOpaque(value)) throw new BindingError("INVALID_REQUEST", `${kind} generator is invalid`);
			if (kind === "capability" && !this.usedCapabilities.has(value)) return value;
			if (kind === "binding" && !this.usedBindingIds.has(value)) return value;
		}
		throw new BindingError("INVALID_REQUEST", `${kind} generator collided`);
	}
};
//#endregion
//#region src/binding-contract.ts
/** npm package that owns these Remote methods. */
const REMOTE_PACKAGE = "@dsh-session-ssh/ssh";
/** Wire namespace and Cordis service key of the binding bridge. */
const REMOTE_NAMESPACE = "sshBinding";
const REMOTE_SERVICE = "sshBindingRemote";
/** Methods this package exports; the client namespace mirrors them one-to-one. */
const REMOTE_METHODS = [
	"issue",
	"status",
	"authorize",
	"revoke"
];
const strictString = (typeSymbol) => ({
	mode: "strict",
	typeSymbol,
	create: () => ({ parse: (value) => {
		if (typeof value !== "string" || value.length === 0) throw new TypeError("expected a non-empty string");
		return value;
	} })
});
const strictNumber = () => ({
	mode: "strict",
	typeSymbol: "number",
	create: () => ({ parse: (value) => {
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new TypeError("expected a non-negative integer");
		return value;
	} })
});
const jsonCodec = (typeSymbol) => ({
	mode: "strict",
	typeSymbol,
	create: () => ({ parse: (value) => value })
});
function descriptor(method) {
	const parameters = [{
		name: "agent",
		wire: "agentId",
		source: "lookup",
		lookup: "agent",
		codec: strictString("@deepseek-ai/dsh-session/types#SessionId")
	}];
	if (method === "authorize") parameters.push({
		name: "aliases",
		wire: "aliases",
		source: "json",
		codec: jsonCodec(`${REMOTE_PACKAGE}#Aliases`)
	}, {
		name: "revision",
		wire: "revision",
		source: "json",
		codec: strictNumber()
	});
	if (method === "revoke") parameters.push({
		name: "aliases",
		wire: "aliases",
		source: "json",
		acceptsUndefined: true,
		codec: jsonCodec(`${REMOTE_PACKAGE}#Aliases`)
	}, {
		name: "revision",
		wire: "revision",
		source: "json",
		codec: strictNumber()
	});
	return {
		id: `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/${method}`,
		service: REMOTE_SERVICE,
		namespace: REMOTE_NAMESPACE,
		method,
		invocation: { kind: "direct" },
		scope: {
			context: "agent",
			wire: "agentId"
		},
		parameters,
		result: jsonCodec(`${REMOTE_PACKAGE}#${method === "issue" ? "SshBindingGrant" : "SshAuthorizationStatus"}`)
	};
}
Object.freeze({
	package: REMOTE_PACKAGE,
	descriptors: REMOTE_METHODS.map(descriptor)
});
//#endregion
//#region src/binding-remote.ts
/**
* Host-side Remote service. The bridge is only installed when HostBindingAdapter exists.
*
* Intentionally avoids extending `@deepseek-ai/dsh-typert-protocol`'s runtime
* `TypertRemoteService` base class: when loaded from a linked source checkout
* whose devDependencies carry an older `@deepseek-ai/dsh-typert-protocol`
* (0.2.0-rc.2), that base class calls `ctx.root.reflect.props`, which throws
* `cannot get property "root" without inject` under cordis@4.3.0 (DSH 0.4.0-rc.1).
* Registering directly via `ctx.reflect.provide()` works across both cordis 4.0 and 4.3.
*/
var SshBindingRemoteService = class {
	authorization;
	static inject = ["typert"];
	ctx;
	name = REMOTE_SERVICE;
	typertRemote;
	constructor(ctx, authorization) {
		this.authorization = authorization;
		this.ctx = ctx;
		this.typertRemote = Object.freeze({
			service: this,
			serviceKey: REMOTE_SERVICE,
			namespace: REMOTE_NAMESPACE
		});
		ctx.reflect.provide(REMOTE_SERVICE, this);
	}
	/**
	* Mint (or recover) the opaque capability for the Agent this invocation was
	* resolved to. Issuing is idempotent per exact Agent object, so opening the
	* selector repeatedly never accumulates bindings.
	*/
	issue(agent) {
		return this.authorization.issueForResolvedAgent(agent);
	}
	status(agent) {
		return toStatus(this.authorization.status(this.authorization.issueForResolvedAgent(agent)));
	}
	authorize(agent, aliases, revision) {
		const grant = this.authorization.issueForResolvedAgent(agent);
		return this.authorization.authorize(grant, aliases, revision).then(toStatus);
	}
	revoke(agent, aliases, revision) {
		const grant = this.authorization.issueForResolvedAgent(agent);
		return this.authorization.revoke(grant, aliases, revision).then(toStatus);
	}
};
function toStatus(status) {
	return {
		...status,
		authorizedAliases: [...status.authorizedAliases]
	};
}
Object.defineProperty(SshBindingRemoteService.prototype, "@deepseek-ai/dsh-typert-protocol/remote-methods", {
	configurable: false,
	enumerable: false,
	writable: false,
	value: Object.freeze({
		version: 1,
		methods: Object.freeze([
			{
				method: "issue",
				invocation: Object.freeze({ kind: "direct" })
			},
			{
				method: "status",
				invocation: Object.freeze({ kind: "direct" })
			},
			{
				method: "authorize",
				invocation: Object.freeze({ kind: "direct" })
			},
			{
				method: "revoke",
				invocation: Object.freeze({ kind: "direct" })
			}
		])
	})
});
//#endregion
//#region src/dsh-home.ts
/**
* DSH_HOME resolution shared by the plugin family's Host halves: the
* environment override wins, the platform home fallback follows. Mirrors
* what dsh-pet and dsh-liangshen each used to implement locally.
*/
/** Expand a leading ~ (or ~user) in a path, platform-style. */
function expandHome$1(path, home = homedir()) {
	const j = home.startsWith("/") ? join$1 : join;
	if (path === "~") return home;
	if (path.startsWith("~/") || path.startsWith("~\\")) return j(home, path.slice(2));
	return path;
}
/**
* Resolve the DSH home directory.
* @param env - process environment to read DSH_HOME from.
* @param home - platform home directory fallback (test seam).
* @returns the absolute DSH home path.
*/
function resolveDshHome(env = process.env, home = homedir()) {
	const isPosix = home.startsWith("/");
	const j = isPosix ? join$1 : join;
	const isAbs = isPosix ? isAbsolute$1 : isAbsolute;
	const raw = env.DSH_HOME;
	if (raw !== void 0 && raw.trim() !== "") {
		const expanded = expandHome$1(raw.trim(), home);
		return isAbs(expanded) ? expanded : j(process.cwd(), expanded);
	}
	return j(home, ".dsh");
}
/** Resolve the DSH home directory from the live environment. */
function dshHome() {
	return resolveDshHome();
}
//#endregion
//#region src/ssh-config.ts
/**
* Minimal `~/.ssh/config` reader for the one-shot host import: Host blocks with
* `Include` expansion and explicit skip reasons. Values stay raw strings; the
* store maps them onto a HostPayload.
*
* Deliberate simplifications (documented in the package README):
*   - `Match` blocks are skipped — their options are conditional and must never
*     merge into the Host block above them.
*   - A multi-pattern `Host a b` line only exposes its first pattern.
*   - Include pathnames accept `~`, globs, and several whitespace-separated
*     pathnames, but not environment variables, `%` tokens, or quoting.
*   - Relative Include pathnames resolve against the directory of the config
*     file the import started from (OpenSSH: `~/.ssh` for a user config).
*   - A file that already contributed lines is never read twice, which doubles
*     as the Include cycle guard.
*/
/** Include recursion guard: a cycle or a runaway chain stops here. */
const MAX_INCLUDE_DEPTH = 16;
/** The only line shape ssh_config knows: `Keyword value...` (case-insensitive). */
const LINE_RE = /^([A-Za-z0-9_-]+)\s+(.+)$/;
/** Expand a leading `~` the way OpenSSH does for user configuration files. */
function expandTilde(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}
/** Turn one glob segment into a matcher (`*` and `?` only). */
function segmentMatcher(segment) {
	const escaped = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	return new RegExp("^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}
/**
* Expand a segment list against the filesystem. Wildcards match whole segments
* only; matches are sorted so a glob import stays deterministic.
*/
function globSegments(prefix, segments) {
	const [head, ...rest] = segments;
	if (head === void 0) return [prefix];
	if (!/[*?]/.test(head)) return globSegments(join(prefix, head), rest);
	let names;
	try {
		names = readdirSync(prefix);
	} catch {
		return [];
	}
	const matcher = segmentMatcher(head);
	return names.filter((name) => matcher.test(name)).sort().flatMap((name) => globSegments(join(prefix, name), rest));
}
/** Resolve one Include pathname into the existing regular files it names. */
function resolveInclude(spec, baseDir) {
	const expanded = expandTilde(spec);
	const full = isAbsolute(expanded) ? expanded : join(baseDir, expanded);
	if (!/[*?]/.test(full)) return existsSync(full) ? [full] : [];
	const root = /^([A-Za-z]:[\\/]|[\\/])/.exec(full)?.[1] ?? "";
	const segments = full.slice(root.length).split(/[\\/]+/).filter((part) => part !== "");
	return globSegments(root === "" ? "." : root, segments).filter((path) => {
		try {
			return statSync(path).isFile();
		} catch {
			return false;
		}
	});
}
/** Read one file into lines, splicing every `Include` in place. */
function readLines(file, baseDir, visited, depth) {
	if (depth > MAX_INCLUDE_DEPTH) return [];
	let key;
	try {
		key = realpathSync(file);
	} catch {
		return [];
	}
	if (visited.has(key)) return [];
	visited.add(key);
	let text;
	try {
		text = readFileSync(key, "utf8");
	} catch {
		return [];
	}
	const out = [];
	for (const raw of text.split(/\r?\n/)) {
		const match = LINE_RE.exec(raw.trim());
		if (match === null || match[1].toLowerCase() !== "include") {
			out.push(raw);
			continue;
		}
		for (const spec of match[2].trim().split(/\s+/).filter((part) => part !== "")) for (const included of resolveInclude(spec, baseDir)) out.push(...readLines(included, baseDir, visited, depth + 1));
	}
	return out;
}
/**
* Parse one ssh_config file (Include expanded) into Host blocks plus the
* `Match` blocks that were deliberately skipped.
*/
function readSshConfigBlocks(configPath) {
	const blocks = [];
	const skipped = [];
	const lines = readLines(configPath, dirname(configPath), /* @__PURE__ */ new Set(), 0);
	let current;
	for (const raw of lines) {
		const match = LINE_RE.exec(raw.trim());
		if (match === null) continue;
		const key = match[1].toLowerCase();
		const value = match[2].trim();
		if (key === "host") {
			current = {
				pattern: value,
				props: {}
			};
			blocks.push(current);
			continue;
		}
		if (key === "match") {
			skipped.push({
				name: "Match " + value,
				reason: "match"
			});
			current = void 0;
			continue;
		}
		if (current !== void 0) current.props[key] = value;
	}
	return {
		blocks,
		skipped
	};
}
//#endregion
//#region src/store.ts
/**
* Host config store: one JSON file (`$DSH_HOME/dsh-ssh.json`, defaulting
* to `~/.dsh`) holding every
* SSH host entry, written atomically (tmp + rename). Also parses the user's
* standard `~/.ssh/config` for one-shot import. Secrets (passwords,
* passphrases) live in this user-owned file in plaintext — same trust model
* as ssh-skill's annotated ssh-config comments; document it, never log it.
*/
/** File format version. */
const FORMAT_VERSION = 1;
/** Store file location: $DSH_HOME/dsh-ssh.json (defaults to ~/.dsh). */
function storePath() {
	return join(dshHome(), "dsh-ssh.json");
}
/** The user's standard OpenSSH config path. */
function sshConfigPath() {
	return join(homedir(), ".ssh", "config");
}
/** Validate the wire shape of a host payload; returns a message or undefined. */
function validateHostPayload(payload) {
	if (typeof payload !== "object" || payload === null) return "body must be a JSON object";
	const p = payload;
	if (typeof p.host !== "string" || p.host.trim() === "") return "host is required";
	if (typeof p.user !== "string" || p.user.trim() === "") return "user is required";
	const auth = p.auth;
	if (auth !== void 0) {
		if (typeof auth !== "object" || auth === null) return "auth must be an object";
		if (auth.kind !== "key" && auth.kind !== "password" && auth.kind !== "agent") return "auth.kind must be key, password or agent";
		if (auth.kind === "key" && (typeof auth.keyPath !== "string" || auth.keyPath.trim() === "")) return "auth.keyPath is required for key auth";
		if (auth.kind === "password" && auth.password !== void 0 && typeof auth.password !== "string") return "auth.password must be a string when provided";
		if (auth.kind === "agent" && auth.agentPath !== void 0 && typeof auth.agentPath !== "string") return "auth.agentPath must be a string when provided";
	}
	if (p.port !== void 0 && (typeof p.port !== "number" || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535)) return "port must be an integer in 1..65535";
	if (p.proxyJump !== void 0 && (!Array.isArray(p.proxyJump) || p.proxyJump.some((x) => typeof x !== "string" || x === ""))) return "proxyJump must be an array of alias strings";
	if (p.proxyCommand !== void 0 && typeof p.proxyCommand !== "string") return "proxyCommand must be a string when provided";
	const proxyCommand = typeof p.proxyCommand === "string" ? normalizeProxyCommand(p.proxyCommand) : void 0;
	const proxyJump = Array.isArray(p.proxyJump) ? p.proxyJump : [];
	if (proxyCommand !== void 0 && proxyJump.length > 0) return "proxyCommand and proxyJump cannot be combined — pick one transport per host";
	if (p.tags !== void 0 && (!Array.isArray(p.tags) || p.tags.some((x) => typeof x !== "string"))) return "tags must be an array of strings";
}
/** Alias grammar: letters/digits plus dots, hyphens, underscores (IP/domain aliases included). */
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
/** Validate an alias for creation. */
function validateAlias(alias) {
	if (!ALIAS_RE.test(alias)) return "alias must be letters, digits, dots, hyphens or underscores";
}
/**
* The host store. Pure file I/O — no cordis dependency, unit-testable.
*/
var HostStore = class {
	/** The JSON file path. */
	path;
	/** Optional override of the ~/.ssh/config path (tests). */
	sshConfigOverride;
	/**
	* @param path - store file path (defaults to the standard location).
	* @param sshConfigOverride - ssh config path override (tests only).
	*/
	constructor(path, sshConfigOverride) {
		this.path = resolve(path ?? storePath());
		this.sshConfigOverride = sshConfigOverride;
	}
	/** Load all entries (empty store when the file is absent). */
	list() {
		return this.load().hosts;
	}
	/** Find one entry by alias. */
	find(alias) {
		return this.list().find((entry) => entry.alias === alias);
	}
	/** Secret-free projection for the browser and agent surfaces. */
	summarize(entry) {
		let keyReady = true;
		if (entry.auth.kind === "key" && entry.auth.keyPath) keyReady = existsSync(expandHome(entry.auth.keyPath));
		else if (entry.auth.kind === "agent") keyReady = false;
		return {
			alias: entry.alias,
			host: entry.host,
			port: entry.port,
			user: entry.user,
			auth: entry.auth.kind,
			keyReady,
			proxyJump: [...entry.proxyJump],
			...entry.proxyCommand !== void 0 ? { proxyCommand: entry.proxyCommand } : {},
			...entry.description !== void 0 ? { description: entry.description } : {},
			...entry.environment !== void 0 ? { environment: entry.environment } : {},
			tags: [...entry.tags],
			...entry.location !== void 0 ? { location: entry.location } : {},
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt
		};
	}
	/** Create one entry. Throws on alias collision or invalid payload. */
	create(payload) {
		const alias = payload.alias?.trim();
		if (!alias) throw new Error("alias is required");
		const aliasError = validateAlias(alias);
		if (aliasError !== void 0) throw new Error(aliasError);
		const bodyError = validateHostPayload(payload);
		if (bodyError !== void 0) throw new Error(bodyError);
		if (payload.auth === void 0) throw new Error("auth is required");
		const file = this.load();
		if (file.hosts.some((entry) => entry.alias === alias)) throw new Error(`alias '${alias}' already exists`);
		const now = Date.now();
		const entry = {
			alias,
			host: payload.host.trim(),
			port: payload.port ?? 22,
			user: payload.user.trim(),
			auth: {
				kind: payload.auth.kind,
				keyPath: payload.auth.kind === "key" ? expandHome(payload.auth.keyPath?.trim() ?? "") : void 0,
				passphrase: payload.auth.kind === "key" ? payload.auth.passphrase ?? void 0 : void 0,
				password: payload.auth.kind === "password" ? payload.auth.password : void 0,
				agentPath: payload.auth.kind === "agent" ? normalizeAgentPath(payload.auth.agentPath) : void 0
			},
			proxyJump: [...payload.proxyJump ?? []],
			proxyCommand: normalizeProxyCommand(payload.proxyCommand),
			description: payload.description?.trim() || void 0,
			environment: payload.environment?.trim() || void 0,
			tags: [...payload.tags ?? []].map((tag) => tag.trim()).filter((tag) => tag !== ""),
			location: payload.location?.trim() || void 0,
			createdAt: now,
			updatedAt: now
		};
		file.hosts.push(entry);
		this.save(file);
		return entry;
	}
	/** Update the fields present in `patch`; unknown aliases throw. */
	update(alias, patch) {
		const file = this.load();
		const entry = file.hosts.find((candidate) => candidate.alias === alias);
		if (entry === void 0) throw new Error(`alias '${alias}' not found`);
		if (patch.host !== void 0 && (typeof patch.host !== "string" || patch.host.trim() === "")) throw new Error("host is required");
		if (patch.user !== void 0 && (typeof patch.user !== "string" || patch.user.trim() === "")) throw new Error("user is required");
		if (patch.port !== void 0 && (typeof patch.port !== "number" || !Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)) throw new Error("port must be an integer in 1..65535");
		if (patch.proxyJump !== void 0 && (!Array.isArray(patch.proxyJump) || patch.proxyJump.some((x) => typeof x !== "string" || x === ""))) throw new Error("proxyJump must be an array of alias strings");
		if (patch.proxyCommand !== void 0 && typeof patch.proxyCommand !== "string") throw new Error("proxyCommand must be a string when provided");
		const mergedProxyCommand = patch.proxyCommand !== void 0 ? normalizeProxyCommand(patch.proxyCommand) : entry.proxyCommand;
		if (mergedProxyCommand !== void 0 && (patch.proxyJump ?? entry.proxyJump).length > 0) throw new Error("proxyCommand and proxyJump cannot be combined — pick one transport per host");
		if (patch.tags !== void 0 && (!Array.isArray(patch.tags) || patch.tags.some((x) => typeof x !== "string"))) throw new Error("tags must be an array of strings");
		if (patch.host !== void 0) entry.host = patch.host.trim();
		if (patch.port !== void 0) entry.port = patch.port;
		if (patch.user !== void 0) entry.user = patch.user.trim();
		if (patch.auth !== void 0) {
			const auth = patch.auth;
			if (auth.kind !== "key" && auth.kind !== "password" && auth.kind !== "agent") throw new Error("auth.kind must be key, password or agent");
			if (auth.kind === "key" && (typeof auth.keyPath !== "string" || auth.keyPath.trim() === "")) throw new Error("auth.keyPath is required for key auth");
			if (auth.kind === "password" && auth.password !== void 0 && typeof auth.password !== "string") throw new Error("auth.password must be a string when provided");
			if (auth.kind === "agent" && auth.agentPath !== void 0 && typeof auth.agentPath !== "string") throw new Error("auth.agentPath must be a string when provided");
			const keyChanged = auth.kind === "key" && auth.keyPath !== void 0 && expandHome(auth.keyPath.trim()) !== entry.auth.keyPath;
			entry.auth = {
				kind: auth.kind,
				keyPath: auth.kind === "key" ? expandHome(auth.keyPath?.trim() ?? "") : void 0,
				passphrase: auth.kind === "key" ? auth.passphrase !== void 0 ? auth.passphrase : keyChanged ? void 0 : entry.auth.passphrase : void 0,
				password: auth.kind === "password" ? auth.password : void 0,
				agentPath: auth.kind === "agent" ? auth.agentPath !== void 0 ? normalizeAgentPath(auth.agentPath) : entry.auth.agentPath : void 0
			};
		}
		if (patch.proxyJump !== void 0) entry.proxyJump = [...patch.proxyJump];
		if (patch.proxyCommand !== void 0) entry.proxyCommand = mergedProxyCommand;
		if (patch.description !== void 0) entry.description = patch.description.trim() || void 0;
		if (patch.environment !== void 0) entry.environment = patch.environment.trim() || void 0;
		if (patch.tags !== void 0) entry.tags = [...patch.tags].map((tag) => tag.trim()).filter((tag) => tag !== "");
		if (patch.location !== void 0) entry.location = patch.location.trim() || void 0;
		entry.updatedAt = Date.now();
		this.save(file);
		return entry;
	}
	/** Remove one entry. */
	delete(alias) {
		const file = this.load();
		const index = file.hosts.findIndex((candidate) => candidate.alias === alias);
		if (index < 0) throw new Error(`alias '${alias}' not found`);
		file.hosts.splice(index, 1);
		this.save(file);
	}
	/**
	* Import hosts from `~/.ssh/config`: Host blocks with a single non-wildcard
	* pattern become entries (a missing HostName falls back to the pattern
	* itself; key auth via IdentityFile; jump hosts via ProxyJump; ProxyCommand
	* kept verbatim). `Include` files are expanded, and `Match` blocks,
	* wildcard patterns, and aliases that already exist are skipped with a
	* reason instead of silently disappearing.
	* @returns import statistics.
	*/
	importFromSshConfig() {
		this.skippedBlocks = [];
		const configPath = this.sshConfigOverride ?? sshConfigPath();
		if (!existsSync(configPath)) return {
			parsed: 0,
			added: 0,
			skipped: 0,
			skippedBlocks: []
		};
		const { blocks, skipped } = readSshConfigBlocks(configPath);
		this.skippedBlocks = [...skipped];
		const skip = (name, reason) => {
			if (name === "") return;
			if (this.skippedBlocks.some((block) => block.name === name)) return;
			this.skippedBlocks.push({
				name,
				reason
			});
		};
		let added = 0;
		for (const block of blocks) {
			const pattern = block.pattern.split(/\s+/)[0];
			if (pattern.includes("*") || pattern.includes("?")) {
				skip(pattern, "wildcard");
				continue;
			}
			if (this.list().some((entry) => entry.alias === pattern)) {
				skip(pattern, "existing");
				continue;
			}
			const payload = {
				alias: pattern,
				host: block.props.hostname !== void 0 && block.props.hostname !== "" ? block.props.hostname : pattern,
				port: block.props.port !== void 0 ? Number.parseInt(block.props.port, 10) : 22,
				user: block.props.user ?? process.env.USER ?? "root",
				auth: {
					kind: block.props.identityfile !== void 0 ? "key" : block.props.identityagent !== void 0 && block.props.identityagent.toLowerCase() !== "none" ? "agent" : "password",
					keyPath: block.props.identityfile,
					password: block.props.password,
					agentPath: block.props.identityagent !== void 0 && block.props.identityagent.toLowerCase() !== "none" ? normalizeAgentPath(block.props.identityagent) : void 0
				},
				proxyJump: block.props.proxyjump !== void 0 ? block.props.proxyjump.split(",").map((hop) => hop.trim()).filter((hop) => hop !== "") : [],
				proxyCommand: block.props.proxycommand,
				description: block.props.description,
				environment: block.props.environment,
				tags: (block.props.tags ?? "").split(",").map((tag) => tag.trim()).filter((tag) => tag !== ""),
				location: block.props.location
			};
			try {
				this.create(payload);
				added += 1;
			} catch {
				skip(pattern, "invalid");
			}
		}
		return {
			parsed: blocks.length,
			added,
			skipped: this.skippedBlocks.length,
			skippedBlocks: [...this.skippedBlocks]
		};
	}
	skippedBlocks = [];
	/**
	* Last parsed store keyed by file identity. list/find ride every acquire
	* and GUI refresh; re-reading and re-parsing the whole file each call is
	* wasted work when the file has not changed. Any save invalidates.
	*/
	cache;
	load() {
		let stats;
		try {
			stats = statSync(this.path);
		} catch {
			this.cache = void 0;
			return {
				version: FORMAT_VERSION,
				hosts: []
			};
		}
		if (this.cache !== void 0 && this.cache.mtimeMs === stats.mtimeMs && this.cache.size === stats.size) return this.cache.file;
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			if (typeof parsed !== "object" || parsed === null || !Array.isArray(parsed.hosts)) throw new Error("store file shape invalid");
			this.cache = {
				mtimeMs: stats.mtimeMs,
				size: stats.size,
				file: parsed
			};
			return parsed;
		} catch {
			this.cache = void 0;
			try {
				renameSync(this.path, `${this.path}.corrupt-${Date.now()}`);
			} catch {}
			return {
				version: FORMAT_VERSION,
				hosts: []
			};
		}
	}
	save(file) {
		const dir = dirname(this.path);
		if (!existsSync(dir)) mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		const tmp = this.path + ".tmp";
		writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", {
			encoding: "utf8",
			mode: 384
		});
		renameSync(tmp, this.path);
		this.cache = void 0;
	}
};
/** Normalize an agent endpoint for storage: trim, expand `~`, and resolve the SSH_AUTH_SOCK token. */
function normalizeAgentPath(agentPath) {
	const trimmed = agentPath?.trim();
	if (trimmed === void 0 || trimmed === "") return void 0;
	if (trimmed === "SSH_AUTH_SOCK" || trimmed === "$SSH_AUTH_SOCK") {
		const sock = process.env.SSH_AUTH_SOCK;
		return sock !== void 0 && sock !== "" ? sock : void 0;
	}
	return expandHome(trimmed);
}
/**
* Normalize a ProxyCommand for storage: trim, and treat an empty value or
* OpenSSH's `none` keyword as "no proxy command" (an explicit clear).
*/
function normalizeProxyCommand(raw) {
	const trimmed = raw?.trim();
	if (trimmed === void 0 || trimmed === "") return void 0;
	if (trimmed.toLowerCase() === "none") return void 0;
	return trimmed;
}
/** Expand a leading `~` in a filesystem path. */
function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}
//#endregion
//#region src/engine/proxy-command.ts
/**
* OpenSSH-compatible ProxyCommand transport: run the command with the user's
* shell and expose its stdio as a Duplex that ssh2 accepts as `sock`.
*
* The command comes verbatim from the user's own 0600 store file and runs with
* the DSH host process's privileges — the same trust the `ssh(1)` client gives
* the identical line in `~/.ssh/config`.
*/
/** How long a killed proxy command may linger before SIGKILL (ms). */
const KILL_GRACE_MS = 2e3;
/** Expand the OpenSSH ProxyCommand tokens; unknown %X sequences stay verbatim. */
function expandProxyTokens(command, target) {
	return command.replace(/%[hprn%]/g, (token) => {
		switch (token) {
			case "%h": return target.host;
			case "%p": return String(target.port);
			case "%r": return target.user;
			case "%n": return target.alias;
			default: return "%";
		}
	});
}
/**
* The shell OpenSSH itself would use on this platform: the user's shell with
* `-c` on POSIX, cmd.exe on Windows (where the whole command must stay one
* verbatim argument, exactly as Node's own `shell: true` does it).
*/
function spawnSpec(command) {
	if (process.platform === "win32") return {
		file: process.env.ComSpec ?? "cmd.exe",
		args: [
			"/d",
			"/s",
			"/c",
			"\"" + command + "\""
		],
		windowsVerbatimArguments: true
	};
	return {
		file: process.env.SHELL ?? "/bin/sh",
		args: ["-c", command]
	};
}
/**
* Start one ProxyCommand and bridge its stdio into a Duplex.
*
* Failure modes are reported through the stream: a spawn error, or an exit
* before the SSH handshake finished, destroys it with the exit status and the
* tail of the command's stderr instead of letting ssh2 wait for its own
* `readyTimeout`.
*/
function startProxyCommand(rawCommand, target) {
	const spec = spawnSpec(expandProxyTokens(rawCommand, target));
	const child = spawn(spec.file, spec.args, {
		stdio: [
			"pipe",
			"pipe",
			"pipe"
		],
		windowsHide: true,
		...spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {},
		...process.platform === "win32" ? {} : { detached: true }
	});
	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-4096);
	});
	let killed = false;
	const kill = () => {
		if (killed) return;
		killed = true;
		const pid = child.pid;
		const group = process.platform !== "win32" && pid !== void 0;
		try {
			if (group) process.kill(-pid, "SIGTERM");
			else child.kill();
		} catch {}
		setTimeout(() => {
			try {
				if (group) process.kill(-pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {}
		}, KILL_GRACE_MS).unref();
	};
	function formatExitError(code, signal, stderrDetail) {
		const status = signal !== null ? "signal " + signal : "code " + String(code ?? "unknown");
		const detail = stderrDetail.trim();
		return /* @__PURE__ */ new Error("ProxyCommand exited (" + status + ")" + (detail === "" ? "" : ": " + detail));
	}
	const stream = new Duplex({
		read() {
			child.stdout?.resume();
		},
		write(chunk, _encoding, callback) {
			const stdin = child.stdin;
			if (stream.destroyed || stdin === null || stdin.destroyed) {
				callback(/* @__PURE__ */ new Error("ProxyCommand stdin is already closed"));
				return;
			}
			stdin.write(chunk, (err) => {
				if (!err) {
					callback();
					return;
				}
				if (child.exitCode !== null && child.exitCode !== 0 || child.signalCode !== null) {
					const exitErr = formatExitError(child.exitCode, child.signalCode, stderr);
					fail(exitErr);
					callback(exitErr);
					return;
				}
				let resolved = false;
				const onExit = (code, signal) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timer);
					const exitErr = code !== null && code !== 0 || signal !== null ? formatExitError(code, signal, stderr) : /* @__PURE__ */ new Error("ProxyCommand transport write failed: " + err.message);
					fail(exitErr);
					callback(exitErr);
				};
				const timer = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					child.removeListener("exit", onExit);
					const transportErr = /* @__PURE__ */ new Error("ProxyCommand transport write failed: " + err.message);
					fail(transportErr);
					callback(transportErr);
				}, 200);
				timer.unref();
				child.once("exit", onExit);
			});
		},
		final(callback) {
			const stdin = child.stdin;
			if (stdin === null || stdin.destroyed) {
				callback();
				return;
			}
			stdin.end((err) => {
				if (err) callback(/* @__PURE__ */ new Error("ProxyCommand transport close failed: " + err.message));
				else callback();
			});
		},
		destroy(error, callback) {
			kill();
			callback(error);
		}
	});
	stream.on("error", () => {});
	let failed = false;
	const fail = (error) => {
		if (failed || stream.destroyed) return;
		failed = true;
		stream.destroy(error);
	};
	let stdoutEnded = false;
	let exited = false;
	const finishIfClean = () => {
		if (exited && stdoutEnded && !failed && !stream.destroyed) stream.push(null);
	};
	child.stdout?.on("data", (chunk) => {
		if (stream.push(chunk) === false) child.stdout?.pause();
	});
	child.stdout?.on("end", () => {
		stdoutEnded = true;
		finishIfClean();
	});
	child.stdout?.on("error", (error) => {
		fail(/* @__PURE__ */ new Error("ProxyCommand stdout error: " + error.message));
	});
	child.stdin?.on("error", (error) => {
		if (child.exitCode !== null && child.exitCode !== 0 || child.signalCode !== null) {
			fail(formatExitError(child.exitCode, child.signalCode, stderr));
			return;
		}
		const timer = setTimeout(() => {
			fail(/* @__PURE__ */ new Error("ProxyCommand transport error: " + error.message));
		}, 200);
		timer.unref();
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			if (code !== null && code !== 0 || signal !== null) fail(formatExitError(code, signal, stderr));
		});
	});
	child.on("error", (error) => {
		fail(/* @__PURE__ */ new Error("ProxyCommand could not start: " + error.message));
	});
	child.on("exit", (code, signal) => {
		exited = true;
		if (code !== null && code !== 0 || signal !== null) {
			fail(formatExitError(code, signal, stderr));
			return;
		}
		finishIfClean();
	});
	return {
		stream,
		child
	};
}
//#endregion
//#region src/engine/connection-pool.ts
/**
* Connection pool: per-alias persistent ssh2 connections with multi-hop jump
* support, the acquire / dispose / sweep lifecycle, and the pooled exec path.
*/
/** Default engine knobs (applied when an option is omitted). */
const DEFAULTS = {
	idleTimeoutMs: 30 * 6e4,
	connectTimeoutMs: 15e3,
	keepaliveIntervalMs: 15e3,
	maxOutputBytes: 2 * 1024 * 1024,
	defaultExecTimeoutMs: 6e4,
	defaultMaxWorkers: 8,
	sftpConcurrency: 8
};
/** Build the ssh2 connect config for one entry (key read from disk). */
function buildConnectConfig(entry, sock, opts) {
	const config = {
		host: entry.host,
		port: entry.port,
		username: entry.user,
		readyTimeout: opts.connectTimeoutMs,
		keepaliveInterval: opts.keepaliveIntervalMs,
		keepaliveCountMax: 3,
		tryKeyboard: true
	};
	if (sock !== void 0) config.sock = sock;
	if (entry.auth.kind === "password") config.password = entry.auth.password;
	else if (entry.auth.kind === "agent") {
		const agentPath = resolveAgentPath(entry.auth.agentPath);
		if (agentPath === void 0) throw new Error("ssh-agent is not available: set SSH_AUTH_SOCK or configure an agent path (use 'pageant' for PuTTY Pageant on Windows)");
		config.agent = agentPath;
	} else {
		const keyPath = entry.auth.keyPath === void 0 ? void 0 : expandHome(entry.auth.keyPath);
		if (keyPath === void 0 || !existsSync(keyPath)) throw new Error("private key not found: " + (entry.auth.keyPath ?? "(unset)"));
		config.privateKey = readFileSync(keyPath, "utf8");
		if (entry.auth.passphrase !== void 0 && entry.auth.passphrase !== "") config.passphrase = entry.auth.passphrase;
	}
	return config;
}
/** Resolve the ssh2 agent path for 'agent' auth. */
function resolveAgentPath(agentPath) {
	const explicit = normalizeAgentPath(agentPath);
	if (explicit !== void 0) return explicit;
	const sock = process.env.SSH_AUTH_SOCK;
	if (sock !== void 0 && sock !== "") return sock;
	if (process.platform === "win32") return "pageant";
}
/** Connect one ssh2 client (resolve on ready, reject on error/close). */
function connectClient(config, onKeyboardInteractive) {
	return new Promise((resolve, reject) => {
		const client = new Client();
		let settled = false;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			const sock = config.sock;
			if (sock !== void 0 && typeof sock.destroy === "function") try {
				sock.destroy();
			} catch {}
			try {
				client.destroy();
			} catch {}
			reject(error instanceof Error ? error : new Error(String(error)));
		};
		client.once("ready", () => {
			if (settled) return;
			settled = true;
			resolve(client);
		});
		client.on("keyboard-interactive", (name, instructions, instructionsLang, prompts, finish) => {
			if (onKeyboardInteractive !== void 0) {
				onKeyboardInteractive(name, instructions, instructionsLang, prompts.map((p) => ({
					prompt: p.prompt,
					echo: Boolean(p.echo)
				})), finish);
				return;
			}
			if (config.password !== void 0 && prompts.length > 0 && prompts.every((p) => /password/i.test(p.prompt))) {
				finish(prompts.map(() => config.password));
				return;
			}
			fail(/* @__PURE__ */ new Error("Authentication failed (keyboard-interactive): " + (prompts.map((p) => p.prompt.trim()).join(", ") || "unsupported interactive challenge")));
		});
		client.on("error", fail);
		try {
			client.connect(config);
		} catch (error) {
			fail(error);
		}
	});
}
/** Cap captured output at the configured byte budget (marks truncation). */
function appendOutput(target, chunk, maxBytes) {
	if (target.truncated) return;
	if (target.text.length + chunk.length > maxBytes) {
		let cut = chunk.toString("utf8").slice(0, maxBytes - target.text.length);
		if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
		target.text += cut + "…[output truncated]";
		target.truncated = true;
		return;
	}
	target.text += chunk.toString("utf8");
}
/** The ProxyCommand token source for one entry. */
function proxyTargetOf(entry) {
	return {
		host: entry.host,
		port: entry.port,
		user: entry.user,
		alias: entry.alias
	};
}
/**
* Parse an OpenSSH jump hop written as an address: `[user@]host[:port]`
* (an IPv6 literal must be bracketed). Returns undefined when the value is not
* an address at all.
*/
function parseJumpSpec(spec) {
	const trimmed = spec.trim();
	if (trimmed === "") return void 0;
	const at = trimmed.lastIndexOf("@");
	const user = at >= 0 ? trimmed.slice(0, at) : void 0;
	const rest = at >= 0 ? trimmed.slice(at + 1) : trimmed;
	if (rest === "") return void 0;
	let host = rest;
	let portText;
	if (rest.startsWith("[")) {
		const end = rest.indexOf("]");
		if (end < 0) return void 0;
		host = rest.slice(1, end);
		const tail = rest.slice(end + 1);
		if (tail.startsWith(":")) portText = tail.slice(1);
		else if (tail !== "") return void 0;
	} else {
		const colon = rest.indexOf(":");
		if (colon >= 0) {
			host = rest.slice(0, colon);
			portText = rest.slice(colon + 1);
		}
	}
	if (host === "") return void 0;
	let port;
	if (portText !== void 0) {
		port = Number(portText);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
	}
	return {
		host,
		...port !== void 0 ? { port } : {},
		...user !== void 0 && user !== "" ? { user } : {}
	};
}
/**
* Resolve one ProxyJump spec: an alias configured in this plugin wins, and any
* other value is read as an OpenSSH address whose credentials come from the
* target entry (an ad-hoc hop has no stored auth of its own).
*/
function resolveHop(engine, entry, spec) {
	const configured = engine.store.find(spec);
	if (configured !== void 0) return configured;
	const parsed = parseJumpSpec(spec);
	if (parsed === void 0) throw new Error("proxyJump '" + spec + "' is neither a configured alias nor a [user@]host[:port] address");
	const now = Date.now();
	return {
		alias: spec,
		host: parsed.host,
		port: parsed.port ?? 22,
		user: parsed.user ?? process.env.USER ?? entry.user,
		auth: entry.auth,
		proxyJump: [],
		tags: [],
		createdAt: now,
		updatedAt: now
	};
}
/**
* Build one full jump chain for an entry: hop clients connected through in
* order, each forwarding a stream to the next destination, ending with the
* target client. Shared by the pool and standalone shell sessions.
*
* A ProxyCommand is the transport that reaches its own host, so the entry's
* own command seeds the chain when there is no jump chain, and the first hop's
* command is used when the hop carries one.
*/
async function connectChain(engine, entry, onKeyboardInteractive) {
	const hops = [];
	const chain = entry.proxyJump;
	if (chain.length > 0 && entry.proxyCommand !== void 0) throw new Error("entry '" + entry.alias + "' declares both proxyCommand and proxyJump — pick one transport per host");
	/** Transports this call started; destroyed on every failure path. */
	const transports = [];
	const startTransport = (owner) => {
		const { stream } = startProxyCommand(owner.proxyCommand, proxyTargetOf(owner));
		transports.push(stream);
		return stream;
	};
	let sock = entry.proxyCommand !== void 0 ? startTransport(entry) : void 0;
	try {
		for (let index = 0; index < chain.length; index += 1) {
			const spec = chain[index];
			const hop = resolveHop(engine, entry, spec);
			if (index > 0 && hop.proxyCommand !== void 0) throw new Error("proxyJump hop '" + spec + "' declares a proxyCommand, which is only supported on the first hop");
			const hopSock = index === 0 && hop.proxyCommand !== void 0 ? startTransport(hop) : sock;
			let hopClient;
			try {
				hopClient = await connectClient(buildConnectConfig(hop, hopSock, engine.opts), onKeyboardInteractive);
			} catch (error) {
				throw new Error("proxyJump hop '" + spec + "' (" + hop.user + "@" + hop.host + ":" + hop.port + "): " + (error instanceof Error ? error.message : String(error)));
			}
			hops.push(hopClient);
			const next = index + 1 < chain.length ? resolveHop(engine, entry, chain[index + 1]) : void 0;
			const nextHost = next !== void 0 ? next.host : entry.host;
			const nextPort = next !== void 0 ? next.port : entry.port;
			sock = await new Promise((resolve, reject) => {
				hopClient.forwardOut("127.0.0.1", 0, nextHost, nextPort, (error, stream) => {
					if (error !== void 0) reject(/* @__PURE__ */ new Error("proxyJump hop '" + spec + "' could not forward to " + nextHost + ":" + nextPort + ": " + error.message));
					else resolve(stream);
				});
			});
		}
	} catch (error) {
		for (const client of hops) client.end();
		for (const stream of transports) try {
			stream.destroy();
		} catch {}
		throw error;
	}
	let target;
	try {
		target = await connectClient(buildConnectConfig(entry, sock, engine.opts), onKeyboardInteractive);
		return {
			client: target,
			hops
		};
	} catch (error) {
		for (const client of hops) client.end();
		for (const stream of transports) try {
			stream.destroy();
		} catch {}
		if (target !== void 0) try {
			target.destroy();
		} catch {}
		throw error;
	}
}
/** Connect (or reuse) the pooled chain for one alias; pins nothing. */
async function acquire(engine, alias) {
	const pending = engine.acquireQueue.get(alias);
	if (pending !== void 0) return pending;
	const task = doAcquire(engine, alias);
	engine.acquireQueue.set(alias, task);
	try {
		return await task;
	} finally {
		if (engine.acquireQueue.get(alias) === task) engine.acquireQueue.delete(alias);
	}
}
async function doAcquire(engine, alias) {
	const entry = engine.store.find(alias);
	if (entry === void 0) throw new Error("alias '" + alias + "' not found — add it first");
	const { client, hops } = await connectChain(engine, entry);
	const record = {
		client,
		hops,
		idleAt: Date.now(),
		pinned: false,
		broken: false,
		inFlight: 0
	};
	client.on("error", () => {
		record.broken = true;
	});
	client.on("close", () => {
		record.broken = true;
	});
	engine.pool.set(alias, record);
	return record;
}
/**
* Tear down one alias's record. When `record` is given and no longer the
* pooled record for the alias (a concurrent acquire replaced it), nothing
* is torn down — the connection belongs to someone else now.
*/
function disposeRecord(engine, alias, record) {
	const current = engine.pool.get(alias);
	if (record !== void 0 && current !== record) return;
	if (current === void 0) return;
	engine.pool.delete(alias);
	endRecordChain(current);
}
/** End one record's client and hop chain (best-effort, safe to repeat). */
function endRecordChain(record) {
	try {
		record.client.end();
	} catch {}
	for (const hop of record.hops) try {
		hop.end();
	} catch {}
}
/** Close connections idle beyond the threshold (skips pinned and in-flight). */
function sweepPool(engine) {
	const cutoff = Date.now() - engine.opts.idleTimeoutMs;
	for (const [alias, record] of engine.pool) if (!record.pinned && record.inFlight === 0 && record.idleAt < cutoff) disposeRecord(engine, alias, record);
}
/**
* Run `fn` with a live client for `alias`, reconnecting (up to the
* attempt budget) when the connection broke mid-flight.
*/
async function withClient(engine, alias, fn, attempts = 3, signal) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		let record = engine.pool.get(alias);
		if (record === void 0 || record.broken) {
			if (record !== void 0) disposeRecord(engine, alias, record);
			record = await acquire(engine, alias);
		}
		record.idleAt = Date.now();
		record.inFlight += 1;
		try {
			const result = await fn(record.client);
			record.idleAt = Date.now();
			return result;
		} catch (error) {
			lastError = error;
			if (signal?.aborted === true) throw error;
			if (!record.broken) throw error;
			disposeRecord(engine, alias, record);
		} finally {
			record.inFlight -= 1;
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
/** Run one command on `alias` (reusing the pooled connection). */
async function execCommand(engine, alias, command, timeoutMs, signal) {
	const started = Date.now();
	const budget = timeoutMs !== void 0 && timeoutMs > 0 ? timeoutMs : engine.opts.defaultExecTimeoutMs;
	return withClient(engine, alias, async (client) => {
		return await new Promise((resolve, reject) => {
			let aborted = signal !== void 0 && signal.aborted;
			let kill = () => {};
			const onAbort = () => {
				aborted = true;
				kill();
			};
			if (signal !== void 0 && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true });
			client.exec(command, (error, stream) => {
				if (error !== void 0) {
					signal?.removeEventListener("abort", onAbort);
					reject(error);
					return;
				}
				kill = () => {
					try {
						stream.signal("KILL");
					} catch {}
					try {
						stream.close();
					} catch {}
				};
				if (aborted) kill();
				const stdout = {
					text: "",
					truncated: false
				};
				const stderr = {
					text: "",
					truncated: false
				};
				let timedOut = false;
				let settled = false;
				/** One cancelled outcome: the remote channel was killed on caller request. */
				const cancelledResult = () => ({
					success: false,
					exitCode: null,
					timedOut: false,
					stdout: stdout.text,
					stderr: stderr.text,
					durationMs: Date.now() - started,
					error: "command cancelled by the caller"
				});
				const finish = () => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					resolve({
						success: false,
						exitCode: null,
						timedOut,
						stdout: stdout.text,
						stderr: stderr.text,
						durationMs: Date.now() - started,
						error: timedOut ? "command timed out after " + budget + " ms" : void 0
					});
				};
				const timer = setTimeout(() => {
					timedOut = true;
					try {
						stream.signal("KILL");
					} catch {}
					try {
						stream.close();
					} catch {}
					finish();
				}, budget);
				stream.on("data", (chunk) => appendOutput(stdout, chunk, engine.opts.maxOutputBytes));
				stream.stderr.on("data", (chunk) => appendOutput(stderr, chunk, engine.opts.maxOutputBytes));
				stream.on("close", (code) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					if (aborted) {
						resolve(cancelledResult());
						return;
					}
					if (typeof code !== "number" && !timedOut) {
						reject(/* @__PURE__ */ new Error("ssh: connection lost mid-flight (channel closed without an exit status)"));
						return;
					}
					resolve({
						success: code === 0,
						exitCode: code,
						timedOut,
						stdout: stdout.text,
						stderr: stderr.text,
						durationMs: Date.now() - started
					});
				});
				stream.on("error", (streamError) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					if (aborted) {
						resolve(cancelledResult());
						return;
					}
					reject(streamError);
				});
			});
		});
	});
}
//#endregion
//#region src/engine/pty.ts
/**
* PTY shell sessions for the web terminal: a standalone (non-pooled)
* ssh2 connection with a long-lived shell channel, resize, and pausable
* output delivery.
*/
/**
* Open a PTY shell session for the web terminal (standalone connection).
* The shell is a long-lived exclusive stream: it uses its own connection so
* closing it can never tear down a pooled exec/tunnel sharing the alias.
*/
async function openShell(engine, alias, size, onKeyboardInteractive) {
	const entry = engine.store.find(alias);
	if (entry === void 0) throw new Error("alias '" + alias + "' not found — add it first");
	const { client, hops } = await connectChain(engine, entry, onKeyboardInteractive);
	return await new Promise((resolve, reject) => {
		client.shell({
			term: "xterm-256color",
			cols: size.cols,
			rows: size.rows
		}, (error, stream) => {
			if (error !== void 0) {
				try {
					client.end();
				} catch {}
				for (const hop of hops) try {
					hop.end();
				} catch {}
				reject(error);
				return;
			}
			let tornDown = false;
			const teardown = () => {
				if (tornDown) return;
				tornDown = true;
				try {
					client.end();
				} catch {}
				for (const hop of hops) try {
					hop.end();
				} catch {}
			};
			const session = {
				send: (data) => {
					try {
						stream.write(data);
					} catch {}
				},
				resize: (cols, rows) => {
					try {
						stream.setWindow(rows, cols, rows, cols);
					} catch {}
				},
				close: () => {
					try {
						stream.close();
					} catch {}
					teardown();
				},
				pause: () => {
					try {
						stream.pause();
					} catch {}
				},
				resume: () => {
					try {
						stream.resume();
					} catch {}
				}
			};
			stream.on("data", (chunk) => {
				session.onData?.(chunk);
			});
			stream.on("close", (code) => {
				teardown();
				session.onExit?.(code);
			});
			stream.on("error", (streamError) => {
				teardown();
				session.onExit?.(null, streamError instanceof Error ? streamError.message : String(streamError));
			});
			resolve(session);
		});
	});
}
//#endregion
//#region src/engine/sftp.ts
/**
* SFTP transfers: upload (file or recursive tree), single-file download, and
* remote directory listing. Every channel is opened once per operation and
* released exactly once so sshd's MaxSessions cap is never exhausted.
*/
/** Walk a local directory, collecting relative paths of every file. */
function walkLocalDir(root) {
	const files = [];
	const visit = (dir) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) visit(full);
			else if (stat.isFile()) files.push(relative(root, full).replaceAll("\\", "/"));
		}
	};
	visit(root);
	return files;
}
/** Upload one local file (or directory tree) to a remote path. */
async function upload(engine, alias, localPath, remotePath, recursive, onProgress, signal) {
	if (!remotePath.startsWith("/")) throw new Error("remotePath must be an absolute path (got '" + remotePath + "')");
	const local = resolve(localPath);
	if (!existsSync(local)) throw new Error("local path not found: '" + localPath + "'");
	return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
		if (signal?.aborted) throw signal.reason ?? /* @__PURE__ */ new Error("operation aborted");
		const stat = statSync(local);
		let files;
		if (stat.isDirectory()) {
			if (!recursive) throw new Error("'" + localPath + "' is a directory — enable recursive upload");
			files = walkLocalDir(local);
			await ensureRemoteDir(sftp, remotePath);
		} else {
			files = [""];
			await ensureRemoteDir(sftp, dirname(remotePath));
		}
		let bytes = 0;
		for (const rel of files) {
			if (signal?.aborted) throw signal.reason ?? /* @__PURE__ */ new Error("operation aborted");
			const src = rel === "" ? local : join(local, rel);
			const remoteRel = rel.split(/[\\/]/).join("/");
			await fastPut(sftp, src, rel === "" ? remotePath : remotePath.replace(/\/$/, "") + "/" + remoteRel, engine.opts.sftpConcurrency, onProgress);
			bytes += statSync(src).size;
		}
		return {
			bytes,
			files: files.length
		};
	}), 3, signal);
}
/** Download one remote file to a local path. */
async function download(engine, alias, remotePath, localPath, onProgress, signal) {
	return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
		if (signal?.aborted === true) throw signal.reason ?? /* @__PURE__ */ new Error("operation aborted");
		if ((await new Promise((resolve, reject) => {
			sftp.stat(remotePath, (error, stats) => error !== void 0 ? reject(error) : resolve(stats));
		})).isDirectory()) throw new Error("'" + remotePath + "' is a directory — directory download is not supported yet (download individual files)");
		const local = resolve(localPath);
		if (!existsSync(dirname(local))) mkdirSync(dirname(local), { recursive: true });
		await fastGet(sftp, remotePath, local, engine.opts.sftpConcurrency, onProgress);
		return { bytes: statSync(local).size };
	}), 3, signal);
}
/** List a remote directory (file browser). */
async function ls(engine, alias, path) {
	return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
		return await new Promise((resolve, reject) => {
			sftp.readdir(path, (error, list) => {
				if (error !== void 0) {
					reject(error);
					return;
				}
				resolve(list.map((item) => ({
					name: item.filename,
					type: item.attrs.isDirectory() ? "dir" : item.attrs.isFile() ? "file" : "other",
					size: item.attrs.size,
					mtimeMs: item.attrs.mtime * 1e3,
					mode: item.attrs.mode
				})));
			});
		});
	}));
}
/**
* Open one SFTP channel, run the operation, and release the channel exactly
* once when the operation settles (success or error). ssh2 keeps each
* subsystem channel open until end(); without this, every transfer leaks a
* channel until sshd's MaxSessions cap makes all later opens fail.
*/
async function withSftp(client, run) {
	const sftp = await sftpChannel(client);
	let ended = false;
	const endOnce = () => {
		if (ended) return;
		ended = true;
		try {
			sftp.end();
		} catch {}
	};
	sftp.once("close", endOnce);
	try {
		return await run(sftp);
	} finally {
		endOnce();
	}
}
function sftpChannel(client) {
	return new Promise((resolve, reject) => {
		client.sftp((error, sftp) => error !== void 0 ? reject(error) : resolve(sftp));
	});
}
/** Create a remote directory chain (stat-then-mkdir per segment). */
function ensureRemoteDir(sftp, remote) {
	return new Promise((resolve, reject) => {
		const segments = remote.replace(/^\/+/, "").split("/").filter((segment) => segment !== "");
		const walk = (index) => {
			if (index >= segments.length) {
				resolve();
				return;
			}
			const current = "/" + segments.slice(0, index + 1).join("/");
			sftp.stat(current, (statError) => {
				if (statError === void 0) {
					walk(index + 1);
					return;
				}
				sftp.mkdir(current, (mkdirError) => {
					if (mkdirError !== void 0) {
						reject(mkdirError);
						return;
					}
					walk(index + 1);
				});
			});
		};
		walk(0);
	});
}
/** One fastPut/fastGet transfer with throttled progress (the two directions share everything but the verb). */
function fastTransfer(sftp, kind, src, dst, concurrency, onProgress) {
	return new Promise((resolve, reject) => {
		const file = kind === "put" ? dst : src;
		const finalSize = () => statSync(kind === "put" ? src : dst).size;
		let last = 0;
		let lastEmit = 0;
		const started = Date.now();
		if (kind === "put") onProgress?.({
			phase: "transferring",
			file,
			transferred: 0,
			total: statSync(src).size,
			percent: 0
		});
		const step = (transferred, _chunk, total) => {
			const now = Date.now();
			if (now - lastEmit < 100 && transferred < total) return;
			lastEmit = now;
			const elapsed = (now - started) / 1e3;
			onProgress?.({
				phase: "transferring",
				file,
				transferred,
				total,
				percent: total > 0 ? Math.round(transferred / total * 1e3) / 10 : 0,
				speedBps: elapsed > 0 ? Math.round((transferred - last) / elapsed) : void 0
			});
			last = transferred;
		};
		const done = (error) => {
			if (error !== void 0) {
				onProgress?.({
					phase: "error",
					file,
					transferred: 0,
					total: 0,
					percent: 0,
					error: String(error)
				});
				reject(error);
			} else {
				onProgress?.({
					phase: "done",
					file,
					transferred: finalSize(),
					total: finalSize(),
					percent: 100
				});
				resolve();
			}
		};
		if (kind === "put") sftp.fastPut(src, dst, {
			concurrency,
			step
		}, done);
		else sftp.fastGet(src, dst, {
			concurrency,
			step
		}, done);
	});
}
function fastPut(sftp, src, dst, concurrency, onProgress) {
	return fastTransfer(sftp, "put", src, dst, concurrency, onProgress);
}
function fastGet(sftp, src, dst, concurrency, onProgress) {
	return fastTransfer(sftp, "get", src, dst, concurrency, onProgress);
}
//#endregion
//#region src/engine/tunnel.ts
/**
* Local port-forward tunnels: one loopback-only listener per tunnel, pinned
* to a pooled connection so an idle sweep never closes it, with per-tunnel
* socket tracking and stop (single / alias-scoped / all).
*/
/** Destroy one socket or channel stream, tolerating an already-dead peer. */
function destroyQuietly(target) {
	try {
		target.destroy();
	} catch {}
}
/**
* Tear down one tunnel because the SSH link behind it is gone. Idempotent: the
* tunnel registry is the guard, so a socket callback or a link-death hook that
* arrives after a manual stop does nothing instead of tearing down twice, and
* no teardown error can escape into the net connection handler — an exception
* there terminates the whole host process.
*/
function abortTunnel(engine, id) {
	try {
		stopTunnel(engine, id);
	} catch {}
}
/** Start a local port-forward tunnel (listens on 127.0.0.1 only). */
async function startTunnel(engine, alias, options) {
	if (!Number.isInteger(options.remotePort) || options.remotePort < 1 || options.remotePort > 65535) throw new Error("remotePort must be an integer in 1..65535");
	if (options.localPort !== void 0 && (!Number.isInteger(options.localPort) || options.localPort < 1 || options.localPort > 65535)) throw new Error("localPort must be an integer in 1..65535");
	if (engine.store.find(alias) === void 0) throw new Error("alias '" + alias + "' not found — add it first");
	const remoteHost = options.remoteHost ?? "127.0.0.1";
	const id = "tun-" + engine.nextTunnelId;
	engine.nextTunnelId += 1;
	const info = {
		id,
		alias,
		localPort: 0,
		remoteHost,
		remotePort: options.remotePort,
		state: "connecting",
		startedAt: Date.now()
	};
	const existing = engine.pool.get(alias);
	if (existing !== void 0 && existing.broken) disposeRecord(engine, alias, existing);
	const record = engine.pool.get(alias) ?? await acquire(engine, alias);
	const client = record.client;
	const sockets = /* @__PURE__ */ new Set();
	const onLinkClosed = () => {
		abortTunnel(engine, id);
	};
	const detachLink = () => {
		client.off("close", onLinkClosed);
	};
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => {
			sockets.delete(socket);
		});
		if (record.broken) {
			destroyQuietly(socket);
			abortTunnel(engine, id);
			return;
		}
		try {
			client.forwardOut("127.0.0.1", 0, remoteHost, options.remotePort, (error, stream) => {
				if (error !== void 0) {
					destroyQuietly(socket);
					return;
				}
				const destroy = () => {
					destroyQuietly(socket);
					try {
						stream.close();
					} catch {}
				};
				stream.on("error", destroy);
				socket.on("error", destroy);
				stream.on("close", destroy);
				socket.on("close", destroy);
				stream.pipe(socket).pipe(stream);
			});
		} catch {
			destroyQuietly(socket);
			abortTunnel(engine, id);
		}
	});
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(options.localPort ?? 0, "127.0.0.1", () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
	} catch (error) {
		if (!record.pinned && record.inFlight === 0) disposeRecord(engine, alias, record);
		throw error;
	}
	record.pinned = true;
	const address = server.address();
	info.localPort = typeof address === "object" && address !== null ? address.port : 0;
	info.state = "forwarding";
	engine.tunnels.set(id, {
		info,
		server,
		alias,
		record,
		sockets,
		detachLink
	});
	client.once("close", onLinkClosed);
	if (record.broken) {
		info.state = "failed";
		info.error = "ssh link closed while the tunnel was starting";
		abortTunnel(engine, id);
	}
	return info;
}
/** All active tunnels. */
function listTunnels(engine) {
	return [...engine.tunnels.values()].map((tunnel) => ({ ...tunnel.info }));
}
/** Stop one tunnel (closes the listener, live sockets, and the pinned connection). */
function stopTunnel(engine, id) {
	const tunnel = engine.tunnels.get(id);
	if (tunnel === void 0) return false;
	engine.tunnels.delete(id);
	try {
		tunnel.detachLink?.();
	} catch {}
	try {
		tunnel.server.close();
	} catch {}
	for (const socket of tunnel.sockets) destroyQuietly(socket);
	tunnel.sockets.clear();
	if (![...engine.tunnels.values()].some((candidate) => candidate.record === tunnel.record)) if (engine.pool.get(tunnel.alias) === tunnel.record) disposeRecord(engine, tunnel.alias, tunnel.record);
	else endRecordChain(tunnel.record);
	return true;
}
/** Stop all tunnels (optionally for one alias). */
function stopAllTunnels(engine, alias) {
	let count = 0;
	for (const [id, tunnel] of [...engine.tunnels]) if (alias === void 0 || tunnel.alias === alias) {
		stopTunnel(engine, id);
		count += 1;
	}
	return count;
}
//#endregion
//#region src/engine/cluster.ts
/** Run one command against many hosts concurrently. */
async function cluster(engine, options) {
	const hasAliases = Array.isArray(options.aliases) && options.aliases.some((alias) => typeof alias === "string" && alias.trim() !== "");
	const hasEnvironment = typeof options.environment === "string" && options.environment.trim() !== "";
	const hasTags = Array.isArray(options.tags) && options.tags.some((tag) => typeof tag === "string" && tag.trim() !== "");
	if (!hasAliases && !hasEnvironment && !hasTags) throw new Error("ssh_cluster requires aliases, environment, or tags to limit the target set");
	let targets = engine.store.list();
	if (options.aliases !== void 0 && options.aliases.length > 0) targets = targets.filter((entry) => options.aliases.includes(entry.alias));
	if (options.environment !== void 0 && options.environment !== "") targets = targets.filter((entry) => entry.environment === options.environment);
	if (options.tags !== void 0 && options.tags.length > 0) targets = targets.filter((entry) => options.tags.every((tag) => entry.tags.includes(tag)));
	if (targets.length === 0) return [];
	if (options.maxWorkers !== void 0 && (!Number.isInteger(options.maxWorkers) || options.maxWorkers < 1)) throw new Error("maxWorkers must be a positive integer");
	const workers = Math.min(engine.opts.defaultMaxWorkers, options.maxWorkers ?? engine.opts.defaultMaxWorkers, targets.length);
	const results = [];
	const queue = [...targets];
	const run = async () => {
		while (queue.length > 0) {
			const entry = queue.shift();
			try {
				const result = await execCommand(engine, entry.alias, options.command, options.timeoutMs, options.signal);
				results.push({
					alias: entry.alias,
					ok: result.success,
					exitCode: result.exitCode,
					timedOut: result.timedOut,
					stdout: result.stdout,
					stderr: result.stderr,
					durationMs: result.durationMs
				});
			} catch (error) {
				results.push({
					alias: entry.alias,
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				});
			}
		}
	};
	await Promise.all(Array.from({ length: workers }, () => run()));
	return results;
}
//#endregion
//#region src/engine.ts
/**
* The engine. Owns the pool, tunnels, and all operations. One instance per
* plugin apply; dispose() closes every connection.
*/
var SshEngine = class {
	store;
	opts;
	pool = /* @__PURE__ */ new Map();
	acquireQueue = /* @__PURE__ */ new Map();
	tunnels = /* @__PURE__ */ new Map();
	nextTunnelId = 1;
	sweepTimer;
	/**
	* @param store - the host config store.
	* @param options - engine knobs (defaults applied).
	*/
	constructor(store, options) {
		this.store = store;
		this.opts = {
			...DEFAULTS,
			...options
		};
		this.sweepTimer = setInterval(() => sweepPool(this), Math.max(1e4, this.opts.idleTimeoutMs / 4));
		this.sweepTimer.unref?.();
	}
	/** Secret-free host list (filtered by the optional query). */
	list(query) {
		const needle = query?.trim().toLowerCase();
		return this.store.list().filter((entry) => needle === void 0 || needle === "" || entry.alias.toLowerCase().includes(needle) || (entry.description ?? "").toLowerCase().includes(needle) || entry.host.toLowerCase().includes(needle) || entry.tags.some((tag) => tag.toLowerCase().includes(needle))).map((entry) => this.store.summarize(entry));
	}
	/** One host summary by alias. */
	find(alias) {
		const entry = this.store.find(alias);
		return entry === void 0 ? void 0 : this.store.summarize(entry);
	}
	/** Run one command on `alias` (reusing the pooled connection). */
	async exec(alias, command, timeoutMs, signal) {
		return execCommand(this, alias, command, timeoutMs, signal);
	}
	/** Run one command against many hosts concurrently. */
	async cluster(options) {
		return cluster(this, options);
	}
	/** Open a PTY shell session for the web terminal (standalone connection). */
	async openShell(alias, size, onKeyboardInteractive) {
		return openShell(this, alias, size, onKeyboardInteractive);
	}
	/** Upload one local file (or directory tree) to a remote path. */
	async upload(alias, localPath, remotePath, recursive, onProgress, signal) {
		return upload(this, alias, localPath, remotePath, recursive, onProgress, signal);
	}
	/** Download one remote file to a local path. */
	async download(alias, remotePath, localPath, onProgress, signal) {
		return download(this, alias, remotePath, localPath, onProgress, signal);
	}
	/** List a remote directory (file browser). */
	async ls(alias, path) {
		return ls(this, alias, path);
	}
	/** Start a local port-forward tunnel (listens on 127.0.0.1 only). */
	async startTunnel(alias, options) {
		return startTunnel(this, alias, options);
	}
	/** All active tunnels. */
	listTunnels() {
		return listTunnels(this);
	}
	/** Stop one tunnel (closes the listener, live sockets, and the pinned connection). */
	stopTunnel(id) {
		return stopTunnel(this, id);
	}
	/** Stop all tunnels (optionally for one alias). */
	stopAllTunnels(alias) {
		return stopAllTunnels(this, alias);
	}
	/**
	* Drop every live artifact bound to one alias: stop its tunnels and close
	* the pooled connection. Host entries that are deleted or whose connection
	* fields change must never keep serving a stale, previously authenticated
	* connection — the next operation re-connects from the current config.
	*/
	dropAlias(alias) {
		stopAllTunnels(this, alias);
		disposeRecord(this, alias);
	}
	/** Probe connectivity with a cross-platform shell command. */
	async test(alias) {
		const started = Date.now();
		try {
			const result = await this.exec(alias, "echo ok", 1e4);
			return result.success ? {
				ok: true,
				latencyMs: result.durationMs
			} : {
				ok: false,
				latencyMs: result.durationMs,
				error: "remote exit code " + result.exitCode
			};
		} catch (error) {
			return {
				ok: false,
				latencyMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}
	/** Close every pooled connection and tunnel. */
	dispose() {
		if (this.sweepTimer !== void 0) clearInterval(this.sweepTimer);
		for (const id of [...this.tunnels.keys()]) stopTunnel(this, id);
		for (const alias of [...this.pool.keys()]) disposeRecord(this, alias);
	}
};
//#endregion
//#region src/engine/terminal-sessions.ts
/**
* Host-side terminal sessions for the web terminal.
*
* The PTY shell is owned here, not by the browser view: a view can detach
* (panel switch, page unmount, a dropped socket) and reattach by session id
* without tearing the remote shell down, which is what makes the terminal
* survival property the old DOM takeover used to provide. A session with no
* attached socket is reaped after an idle window, and an exited one is kept
* for a short grace window so a reattaching view still sees the final screen.
*/
/** Pause the shell when an attached socket's send buffer exceeds this… */
const BACKPRESSURE_HIGH_WATER = 1024 * 1024;
/** …and resume once every attached socket drains below this. */
const BACKPRESSURE_LOW_WATER = 512 * 1024;
/** Scrollback retained for a reattaching view (bytes of UTF-8 output). */
const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;
/** A detached session is reaped after this long. */
const DEFAULT_IDLE_MS = 600 * 1e3;
/** An exited session is kept this long for a reattaching view. */
const DEFAULT_EXIT_GRACE_MS = 60 * 1e3;
/**
* The host's terminal session table: open one session per connect, attach any
* number of sockets, and keep the shell alive across detach.
*/
var TerminalSessionRegistry = class {
	sessions = /* @__PURE__ */ new Map();
	deps;
	maxBufferBytes;
	idleMs;
	exitGraceMs;
	constructor(deps) {
		this.deps = deps;
		this.maxBufferBytes = deps.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
		this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
		this.exitGraceMs = deps.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
	}
	/** Open a new session for the alias and attach the requesting socket to it. */
	async open(ws, alias, size) {
		const session = {
			id: randomBytes(9).toString("hex"),
			alias,
			sockets: /* @__PURE__ */ new Set(),
			buffer: [],
			bufferBytes: 0,
			exited: false
		};
		this.sessions.set(session.id, session);
		this.bind(ws, session);
		try {
			const shell = await this.deps.openShell(alias, size, this.keyboardInteractive(session));
			if (!this.sessions.has(session.id)) {
				shell.close();
				return;
			}
			session.shell = shell;
			shell.onData = (data) => {
				this.pushOutput(session, data.toString("utf8"));
			};
			shell.onExit = (code, error) => {
				this.finish(session, code, error);
			};
			this.send(session, {
				type: "ready",
				alias,
				sessionId: session.id
			});
		} catch (error) {
			this.sessions.delete(session.id);
			this.send(session, {
				type: "exit",
				code: null,
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}
	/**
	* Attach a socket to an existing session, replaying its scrollback first.
	* @returns false when the session is unknown (expired or already reaped).
	*/
	attach(ws, sessionId, size) {
		const session = this.sessions.get(sessionId);
		if (session === void 0) return false;
		this.bind(ws, session);
		this.clearReap(session);
		for (const chunk of session.buffer) this.sendTo(session, ws, {
			type: "output",
			data: chunk
		});
		this.sendTo(session, ws, {
			type: "ready",
			alias: session.alias,
			sessionId: session.id
		});
		if (session.exited) {
			this.sendTo(session, ws, {
				type: "exit",
				code: session.exit?.code ?? null,
				error: session.exit?.error
			});
			this.scheduleReap(session, this.exitGraceMs);
		} else {
			session.shell?.resize(Math.max(2, size.cols), Math.max(1, size.rows));
			session.shell?.resume();
		}
		return true;
	}
	/** End every session (host teardown, plugin dispose). */
	dispose() {
		for (const session of [...this.sessions.values()]) this.end(session, false);
		this.sessions.clear();
	}
	/** Number of live sessions (introspection for tests and diagnostics). */
	size() {
		return this.sessions.size;
	}
	/** Wire one socket's frames and lifecycle onto a session. */
	bind(ws, session) {
		session.sockets.add(ws);
		ws.on("message", (data) => {
			let frame;
			try {
				frame = JSON.parse(String(data));
			} catch {
				return;
			}
			if (frame.type === "input") session.shell?.send(frame.data ?? "");
			else if (frame.type === "resize") session.shell?.resize(Math.max(2, frame.cols ?? 80), Math.max(1, frame.rows ?? 24));
			else if (frame.type === "auth_response") {
				const finish = session.pendingAuthFinish;
				session.pendingAuthFinish = void 0;
				try {
					finish?.(frame.responses ?? []);
				} catch {}
			} else if (frame.type === "close") this.end(session, true);
			else if (frame.type === "detach") this.detach(ws);
		});
		ws.on("close", () => {
			this.detach(ws);
		});
		ws.on("error", () => {
			this.detach(ws);
		});
	}
	/** Remove a socket from its session, keeping the shell alive. */
	detach(ws) {
		for (const session of this.sessions.values()) {
			if (!session.sockets.delete(ws)) continue;
			if (session.sockets.size === 0) this.scheduleReap(session, session.exited ? this.exitGraceMs : this.idleMs);
			return;
		}
	}
	/** End the session a socket is attached to (explicit close from the view). */
	end(session, notify) {
		this.clearReap(session);
		if (this.sessions.delete(session.id) && notify) {
			if (session.pendingAuthFinish !== void 0) {
				const finish = session.pendingAuthFinish;
				session.pendingAuthFinish = void 0;
				try {
					finish([]);
				} catch {}
			}
		}
		try {
			session.shell?.close();
		} catch {}
	}
	/** Mark a session exited and keep it briefly so a reattaching view sees it. */
	finish(session, code, error) {
		if (session.exited) return;
		session.exited = true;
		session.exit = {
			code,
			error
		};
		this.send(session, {
			type: "exit",
			code,
			error
		});
		for (const ws of [...session.sockets]) {
			session.sockets.delete(ws);
			try {
				ws.close(1e3);
			} catch {}
		}
		this.scheduleReap(session, this.exitGraceMs);
	}
	/** Append output to the replay buffer, trimmed to the byte cap. */
	pushOutput(session, data) {
		session.buffer.push(data);
		session.bufferBytes += Buffer.byteLength(data);
		while (session.bufferBytes > this.maxBufferBytes && session.buffer.length > 1) {
			const dropped = session.buffer.shift();
			session.bufferBytes -= Buffer.byteLength(dropped ?? "");
		}
		this.send(session, {
			type: "output",
			data
		});
	}
	/** Broadcast one frame to every attached socket, honoring backpressure. */
	send(session, frame) {
		for (const ws of session.sockets) this.sendTo(session, ws, frame);
		this.applyBackpressure(session);
	}
	sendTo(session, ws, frame) {
		if (ws.readyState !== WebSocket.OPEN) return;
		try {
			ws.send(JSON.stringify(frame));
		} catch {}
	}
	/** Pause while any attached socket is backed up; resume once all drained. */
	applyBackpressure(session) {
		const shell = session.shell;
		if (shell === void 0) return;
		let high = false;
		let low = true;
		for (const ws of session.sockets) {
			if (ws.bufferedAmount > BACKPRESSURE_HIGH_WATER) high = true;
			if (ws.bufferedAmount > BACKPRESSURE_LOW_WATER) low = false;
		}
		if (high) shell.pause();
		else if (low) shell.resume();
	}
	/** Answer a keyboard-interactive challenge through whoever is attached. */
	keyboardInteractive(session) {
		return (name, instructions, _lang, prompts, finish) => {
			session.pendingAuthFinish = finish;
			this.send(session, {
				type: "auth_prompt",
				name,
				instructions,
				prompts: prompts.map((p) => ({
					prompt: p.prompt,
					echo: p.echo
				}))
			});
		};
	}
	scheduleReap(session, delayMs) {
		this.clearReap(session);
		const timer = setTimeout(() => {
			session.reapTimer = void 0;
			if (session.sockets.size > 0) return;
			this.end(session, false);
		}, delayMs);
		timer.unref?.();
		session.reapTimer = timer;
	}
	clearReap(session) {
		if (session.reapTimer !== void 0) {
			clearTimeout(session.reapTimer);
			session.reapTimer = void 0;
		}
	}
};
//#endregion
//#region src/http.ts
/** Default body cap for readJsonBody: 64 KiB. */
const DEFAULT_JSON_BODY_MAX_BYTES = 64 * 1024;
/** Family-default JSON response headers; callers may append or override. */
const JSON_HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer"
};
/**
* Lenient bounded body reader: parse a request body as JSON, or null on an
* empty body, invalid JSON, or a body past maxBytes (default 64 KiB).
* Overflow destroys the request instead of draining the remainder (no drain
* call, matching the current repo-wide behavior); callers must not keep
* reading the request afterwards. With objectOnly, non-JSON-object payloads
* also yield null.
*/
async function readJsonBody(req, opts = {}) {
	const maxBytes = opts.maxBytes ?? DEFAULT_JSON_BODY_MAX_BYTES;
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = chunk;
		size += buffer.length;
		if (size > maxBytes) {
			req.destroy();
			return null;
		}
		chunks.push(buffer);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text === "") return null;
	try {
		const parsed = JSON.parse(text);
		if (opts.objectOnly && !isJsonObject(parsed)) return null;
		return parsed;
	} catch {
		return null;
	}
}
/** Whether a value is a JSON object: typeof object, not null, not an array. */
function isJsonObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Write one JSON response. Default headers are the family defaults
* (content-type and referrer-policy); caller headers are appended or
* override them.
*/
function writeJson(res, status, body, headers = {}) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		...JSON_HEADERS,
		...headers
	});
	res.end(payload);
}
//#endregion
//#region src/loopback.ts
/** IPv4 127/8 predicate (four decimal octets, first == 127). */
function isIPv4Loopback(v4) {
	const parts = v4.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/** Whether a socket remote address names the loopback range (127/8, ::1, IPv4-mapped). */
function isLoopbackAddress(address) {
	if (address === void 0) return false;
	const normalized = address.toLowerCase();
	if (normalized === "::1") return true;
	if (normalized.startsWith("::ffff:")) return isIPv4Loopback(normalized.slice(7));
	return isIPv4Loopback(normalized);
}
/** Whether a normalized URL hostname names the loopback authority (localhost, [::1], 127/8). */
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	return isIPv4Loopback(hostname);
}
/**
* Request-level trust fence: a loopback socket address AND a loopback Host
* header, plus browser same-origin markers. The socket address is
* authoritative; X-Forwarded-For is never trusted.
*/
function isLoopbackRequest(request) {
	if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
	const host = request.headers.host;
	if (typeof host !== "string") return false;
	let hostUrl;
	try {
		hostUrl = new URL("http://" + host);
	} catch {
		return false;
	}
	if (!isLoopbackHostname(hostUrl.hostname)) return false;
	if (request.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = request.headers.origin;
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
//#endregion
//#region src/protocol.ts
const SSH_API = {
	hosts: "/api/dsh-ssh/hosts",
	importSshConfig: "/api/dsh-ssh/hosts/import-ssh-config",
	test: "/api/dsh-ssh/test",
	exec: "/api/dsh-ssh/exec",
	cluster: "/api/dsh-ssh/cluster",
	upload: "/api/dsh-ssh/upload",
	download: "/api/dsh-ssh/download",
	ls: "/api/dsh-ssh/ls",
	tunnel: "/api/dsh-ssh/tunnel",
	terminal: "/api/dsh-ssh/terminal",
	authorizationStatus: "/api/dsh-ssh/authorization/status",
	authorizationAuthorize: "/api/dsh-ssh/authorization/authorize",
	authorizationRevoke: "/api/dsh-ssh/authorization/revoke"
};
//#endregion
//#region src/routes.ts
/**
* The /api/dsh-ssh route family: host CRUD, exec, cluster, SFTP transfer
* (NDJSON progress stream for uploads, binary stream for downloads), remote
* listing, tunnels, and the WebSocket PTY terminal upgrade. Every route
* carries a loopback-only trust fence (plus browser same-origin markers) —
* these endpoints execute commands on remote servers, so LAN-exposed dsh web
* deployments must not serve them.
*/
/** Cap on declared upload bodies (staged to disk before SFTP). */
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;
/**
* One noServer WebSocket server for terminal upgrades: the browser half uses
* a standards-compliant WebSocket, so the host must speak real RFC 6455
* frames (the webserver hands us the raw upgraded socket).
*/
const terminalWss = new WebSocketServer({ noServer: true });
/** URL query helper (first value, decoded). */
function queryParam(url, name) {
	const value = url.searchParams.get(name);
	return value === null ? void 0 : value;
}
/**
* Build every /api/dsh-ssh route (exact paths) plus the terminal upgrade.
* @param deps - store, engine, staging dir.
* @returns routes and the upgrade route.
*/
function makeRoutes(deps) {
	const { store, engine, authorization } = deps;
	const staging = deps.stagingDir ?? join(tmpdir(), "dsh-ssh-uploads");
	const maxUploadBytes = deps.maxUploadBytes ?? MAX_UPLOAD_BYTES;
	mkdirSync(staging, {
		recursive: true,
		mode: 448
	});
	/** Guard helper: fence + method check. */
	const guard = (req, res, method) => {
		if (!isLoopbackRequest(req)) {
			writeJson(res, 403, { error: "forbidden: loopback-only" });
			return false;
		}
		if (req.method !== method) {
			writeJson(res, 405, { error: `method not allowed: ${req.method}` });
			return false;
		}
		return true;
	};
	const bindingRequest = (body) => {
		if (typeof body?.capability !== "string" || typeof body?.generation !== "string") return void 0;
		return {
			capability: body.capability,
			generation: body.generation
		};
	};
	const bindingError = (res, error) => {
		if (error instanceof BindingError) {
			writeJson(res, 403, {
				error: error.message,
				code: error.code
			});
			return;
		}
		writeJson(res, 403, {
			error: "authorization binding unavailable",
			code: "BINDING_UNAVAILABLE"
		});
	};
	const routes = [
		{
			kind: "exact",
			path: SSH_API.authorizationStatus,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				if (authorization === void 0) {
					writeJson(res, 503, {
						error: "authorization binding unavailable",
						code: "BINDING_UNAVAILABLE"
					});
					return;
				}
				const body = await readJsonBody(req);
				const request = bindingRequest(body);
				if (request === void 0) {
					writeJson(res, 400, {
						error: "capability and generation are required",
						code: "INVALID_REQUEST"
					});
					return;
				}
				try {
					writeJson(res, 200, { status: authorization.status(request) });
				} catch (error) {
					bindingError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.authorizationAuthorize,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				if (authorization === void 0) {
					writeJson(res, 503, {
						error: "authorization binding unavailable",
						code: "BINDING_UNAVAILABLE"
					});
					return;
				}
				const body = await readJsonBody(req);
				const request = bindingRequest(body);
				const aliases = Array.isArray(body?.aliases) ? body.aliases.filter((alias) => typeof alias === "string") : void 0;
				const revision = typeof body?.revision === "number" ? body.revision : void 0;
				if (request === void 0 || aliases === void 0 || revision === void 0) {
					writeJson(res, 400, {
						error: "capability, generation, aliases and revision are required",
						code: "INVALID_REQUEST"
					});
					return;
				}
				try {
					writeJson(res, 200, { status: await authorization.authorize(request, aliases, revision) });
				} catch (error) {
					bindingError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.authorizationRevoke,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				if (authorization === void 0) {
					writeJson(res, 503, {
						error: "authorization binding unavailable",
						code: "BINDING_UNAVAILABLE"
					});
					return;
				}
				const body = await readJsonBody(req);
				const request = bindingRequest(body);
				const aliases = body?.aliases === void 0 ? void 0 : Array.isArray(body.aliases) ? body.aliases.filter((alias) => typeof alias === "string") : null;
				const revision = typeof body?.revision === "number" ? body.revision : void 0;
				if (request === void 0 || aliases === null || revision === void 0) {
					writeJson(res, 400, {
						error: "capability, generation and revision are required",
						code: "INVALID_REQUEST"
					});
					return;
				}
				try {
					writeJson(res, 200, { status: await authorization.revoke(request, aliases, revision) });
				} catch (error) {
					bindingError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.hosts,
			handler: async (req, res) => {
				const method = req.method ?? "GET";
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				if (method === "GET") {
					writeJson(res, 200, { hosts: engine.list(queryParam(url, "query")) });
					return;
				}
				if (method === "POST") {
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						const entry = store.create(body);
						writeJson(res, 201, { host: store.summarize(entry) });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method !== "PATCH" && method !== "DELETE") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const alias = queryParam(url, "alias");
				if (alias === void 0 || alias === "") {
					writeJson(res, 400, { error: "alias query parameter is required" });
					return;
				}
				if (method === "PATCH") {
					const body = await readJsonBody(req);
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						const entry = store.update(alias, body);
						const patch = body;
						if ([
							"host",
							"port",
							"user",
							"auth",
							"proxyJump",
							"proxyCommand"
						].some((key) => patch[key] !== void 0)) engine.dropAlias(alias);
						writeJson(res, 200, { host: store.summarize(entry) });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method === "DELETE") {
					try {
						engine.dropAlias(alias);
						store.delete(alias);
						writeJson(res, 200, { ok: true });
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				writeJson(res, 405, { error: `method not allowed: ${method}` });
			}
		},
		{
			kind: "exact",
			path: SSH_API.importSshConfig,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				try {
					writeJson(res, 200, { result: store.importFromSshConfig() });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.test,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const alias = typeof body?.alias === "string" ? body.alias : "";
				if (alias === "") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				try {
					writeJson(res, 200, { result: await engine.test(alias) });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.exec,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const alias = typeof body?.alias === "string" ? body.alias : "";
				const command = typeof body?.command === "string" ? body.command : "";
				if (alias === "" || command === "") {
					writeJson(res, 400, { error: "alias and command are required" });
					return;
				}
				const timeoutMs = typeof body?.timeoutMs === "number" ? body.timeoutMs : void 0;
				try {
					writeJson(res, 200, { result: await engine.exec(alias, command, timeoutMs) });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.cluster,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const command = typeof body?.command === "string" ? body.command : "";
				if (command === "") {
					writeJson(res, 400, { error: "command is required" });
					return;
				}
				const aliases = Array.isArray(body?.aliases) ? body.aliases.filter((x) => typeof x === "string") : void 0;
				const tags = Array.isArray(body?.tags) ? body.tags.filter((x) => typeof x === "string") : void 0;
				const environment = typeof body?.environment === "string" ? body.environment : void 0;
				const timeoutMs = typeof body?.timeoutMs === "number" ? body.timeoutMs : void 0;
				const maxWorkers = typeof body?.maxWorkers === "number" ? body.maxWorkers : void 0;
				const hasAliases = aliases?.some((alias) => alias.trim() !== "") === true;
				const hasEnvironment = typeof environment === "string" && environment.trim() !== "";
				const hasTags = tags?.some((tag) => tag.trim() !== "") === true;
				if (!hasAliases && !hasEnvironment && !hasTags) {
					writeJson(res, 400, { error: "ssh_cluster requires aliases, environment, or tags to limit the target set" });
					return;
				}
				try {
					writeJson(res, 200, { results: await engine.cluster({
						command,
						aliases,
						environment,
						tags,
						timeoutMs,
						maxWorkers
					}) });
				} catch (error) {
					writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.ls,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const path = queryParam(url, "path") ?? "/";
				if (alias === void 0 || alias === "") {
					writeJson(res, 400, { error: "alias query parameter is required" });
					return;
				}
				try {
					writeJson(res, 200, { entries: await engine.ls(alias, path) });
				} catch (error) {
					writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: SSH_API.tunnel,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const body = await readJsonBody(req);
				const action = typeof body?.action === "string" ? body.action : "";
				if (action === "list") {
					writeJson(res, 200, { tunnels: engine.listTunnels() });
					return;
				}
				if (action === "start") {
					const alias = typeof body?.alias === "string" ? body.alias : "";
					const remotePort = typeof body?.remotePort === "number" ? body.remotePort : void 0;
					if (alias === "" || remotePort === void 0) {
						writeJson(res, 400, { error: "alias and remotePort are required" });
						return;
					}
					try {
						writeJson(res, 200, { tunnel: await engine.startTunnel(alias, {
							remotePort,
							remoteHost: typeof body?.remoteHost === "string" && body.remoteHost !== "" ? body.remoteHost : void 0,
							localPort: typeof body?.localPort === "number" ? body.localPort : void 0
						}) });
					} catch (error) {
						writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (action === "stop") {
					const id = typeof body?.tunnelId === "string" ? body.tunnelId : "";
					if (id === "") {
						writeJson(res, 400, { error: "tunnelId is required" });
						return;
					}
					writeJson(res, 200, { ok: engine.stopTunnel(id) });
					return;
				}
				if (action === "stop-all") {
					const alias = typeof body?.alias === "string" ? body.alias : void 0;
					writeJson(res, 200, { stopped: engine.stopAllTunnels(alias === "" ? void 0 : alias) });
					return;
				}
				writeJson(res, 400, { error: `unknown action '${action}'` });
			}
		},
		{
			kind: "exact",
			path: SSH_API.upload,
			handler: async (req, res) => {
				if (!guard(req, res, "POST")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const remotePath = queryParam(url, "remotePath");
				if (alias === void 0 || remotePath === void 0) {
					writeJson(res, 400, { error: "alias and remotePath query parameters are required" });
					return;
				}
				const declared = Number(req.headers["content-length"]);
				if (Number.isFinite(declared) && declared > maxUploadBytes) {
					writeJson(res, 413, { error: "upload body too large" });
					return;
				}
				res.writeHead(200, {
					"content-type": "application/x-ndjson; charset=utf-8",
					"cache-control": "no-cache",
					"referrer-policy": "no-referrer"
				});
				const emit = (line) => {
					try {
						res.write(JSON.stringify(line) + "\n");
					} catch {}
				};
				const tmp = join(staging, `upload-${randomBytes(6).toString("hex")}`);
				const sink = createWriteStream(tmp, { mode: 384 });
				let settled = false;
				const fail = (error) => {
					if (settled) return;
					settled = true;
					emit({
						type: "result",
						ok: false,
						error: error instanceof Error ? error.message : String(error)
					});
					const cleanup = () => {
						unlink(tmp).catch(() => void 0).finally(() => {
							try {
								res.end();
							} catch {}
						});
					};
					if (sink.destroyed) cleanup();
					else {
						sink.once("close", cleanup);
						try {
							sink.destroy();
						} catch {
							cleanup();
						}
					}
				};
				const done = () => {
					if (settled) return;
					settled = true;
					try {
						res.end();
					} catch {}
				};
				sink.on("error", (error) => fail(error));
				req.on("error", (error) => fail(error));
				req.on("aborted", () => fail("upload aborted by the client"));
				res.on("error", () => fail("response stream closed"));
				res.on("close", () => {
					if (!res.writableEnded) fail("connection closed");
				});
				let received = 0;
				let capped = false;
				req.on("data", (chunk) => {
					received += chunk.byteLength;
					if (received > maxUploadBytes && !capped) {
						capped = true;
						fail("upload body too large");
						res.on("finish", () => {
							try {
								req.destroy();
							} catch {}
						});
						req.resume();
					}
				});
				req.pipe(sink);
				sink.on("finish", async () => {
					if (settled) return;
					emit({
						type: "progress",
						progress: {
							phase: "connecting",
							file: remotePath,
							transferred: 0,
							total: 0,
							percent: 0
						}
					});
					try {
						const outcome = await engine.upload(alias, tmp, remotePath, false, (progress) => emit({
							type: "progress",
							progress
						}));
						emit({
							type: "result",
							ok: true,
							transferredBytes: outcome.bytes
						});
					} catch (error) {
						emit({
							type: "result",
							ok: false,
							error: error instanceof Error ? error.message : String(error)
						});
					} finally {
						await unlink(tmp).catch(() => void 0);
						done();
					}
				});
			}
		},
		{
			kind: "exact",
			path: SSH_API.download,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const remotePath = queryParam(url, "remotePath");
				if (alias === void 0 || remotePath === void 0) {
					writeJson(res, 400, { error: "alias and remotePath query parameters are required" });
					return;
				}
				const tmp = join(staging, `download-${randomBytes(6).toString("hex")}`);
				try {
					closeSync(openSync(tmp, "w", 384));
					const outcome = await engine.download(alias, remotePath, tmp);
					res.writeHead(200, {
						"content-type": "application/octet-stream",
						"content-length": String(outcome.bytes),
						"content-disposition": `attachment; filename="${basename(remotePath).replace(/"/g, "")}"`,
						"referrer-policy": "no-referrer"
					});
					await new Promise((resolve, reject) => {
						const source = createReadStream(tmp);
						source.on("error", reject);
						res.on("error", reject);
						source.pipe(res);
						source.on("end", resolve);
					});
				} catch (error) {
					if (!res.headersSent) writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					else res.destroy();
				} finally {
					await unlink(tmp).catch(() => void 0);
				}
			}
		}
	];
	const terminalSessions = new TerminalSessionRegistry({ openShell: (alias, size, onKeyboardInteractive) => engine.openShell(alias, size, onKeyboardInteractive) });
	return {
		routes,
		upgrade: {
			path: SSH_API.terminal,
			handler: (req, socket, head) => {
				if (!isLoopbackRequest(req)) {
					socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
					socket.destroy();
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const sessionId = queryParam(url, "session");
				if (alias === void 0 && sessionId === void 0) {
					socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
					socket.destroy();
					return;
				}
				const cols = Number.parseInt(queryParam(url, "cols") ?? "80", 10);
				const rows = Number.parseInt(queryParam(url, "rows") ?? "24", 10);
				const size = {
					cols: Number.isFinite(cols) ? cols : 80,
					rows: Number.isFinite(rows) ? rows : 24
				};
				terminalWss.handleUpgrade(req, socket, head, (ws) => {
					if (sessionId !== void 0) {
						if (terminalSessions.attach(ws, sessionId, size)) return;
						const expired = {
							type: "exit",
							code: null,
							error: "terminal session expired"
						};
						try {
							ws.send(JSON.stringify(expired));
						} catch {}
						try {
							ws.close(1e3);
						} catch {}
						return;
					}
					terminalSessions.open(ws, alias, size);
				});
			}
		},
		terminalSessions
	};
}
//#endregion
//#region src/tools.ts
/**
* Agent tools: the DSH-native counterpart of ssh-skill's CLI. Every tool
* talks to the same engine the web UI uses, so a host configured in the GUI
* is immediately operable by any agent, and vice versa.
*/
function denied(message = "SSH authorization is not active") {
	return new Error(message);
}
/** Validate the immutable scope captured by one tool definition. */
function assertScope(auth, exec, expectedEpoch) {
	if (auth === void 0) return void 0;
	if (exec.agent !== auth.agent) throw denied("SSH authorization Agent mismatch");
	const snapshot = auth.snapshot();
	if (snapshot.agent !== auth.agent || snapshot.agentId !== auth.agent.id) throw denied("SSH authorization Agent mismatch");
	if (snapshot.bindingId !== auth.bindingId) throw denied("SSH authorization binding mismatch");
	if (snapshot.disposed) throw denied("SSH authorization is disposed");
	if (expectedEpoch !== void 0 && snapshot.epoch !== expectedEpoch) throw denied("SSH authorization generation is stale");
	auth.assertAgent?.(exec, expectedEpoch);
	return snapshot;
}
function assertAlias(auth, exec, alias, expectedEpoch) {
	if (auth === void 0) return;
	const snapshot = assertScope(auth, exec, expectedEpoch);
	if (snapshot !== void 0 && !snapshot.aliases.includes(alias)) throw denied("SSH alias is not authorized");
	auth.assertAlias(exec, alias);
	assertScope(auth, exec, expectedEpoch);
}
function visibleAliases(auth, exec, expectedEpoch) {
	const snapshot = assertScope(auth, exec, expectedEpoch);
	return snapshot === void 0 ? void 0 : new Set(snapshot.aliases);
}
function assertClusterAliases(auth, exec, aliases, expectedEpoch) {
	if (auth === void 0) return;
	for (const alias of aliases) assertAlias(auth, exec, alias, expectedEpoch);
}
function hostMatchesQuery(host, query) {
	const needle = query?.trim().toLowerCase();
	return needle === void 0 || needle === "" || host.alias.toLowerCase().includes(needle) || (host.description ?? "").toLowerCase().includes(needle) || host.host.toLowerCase().includes(needle) || host.tags.some((tag) => tag.toLowerCase().includes(needle));
}
/** Build the six definitions for an exact live Agent authorization scope. */
function scopedSshTools(engine, auth) {
	return [
		sshListTool(engine, auth),
		sshExecTool(engine, auth),
		sshUploadTool(engine, auth),
		sshDownloadTool(engine, auth),
		sshTunnelTool(engine, auth),
		sshClusterTool(engine, auth)
	];
}
/** One text content block (the only render shape these tools emit). */
function text(value) {
	return [{
		type: "text",
		text: value
	}];
}
/** Project one summary onto the agent-facing row shape. */
function toAgentHostRow(host) {
	const { proxyCommand, ...rest } = host;
	return {
		...rest,
		proxyCommandConfigured: proxyCommand !== void 0
	};
}
/** Host table render shared by list surfaces. */
function renderHosts(hosts, query) {
	if (hosts.length === 0) {
		const needle = query?.trim();
		return needle === void 0 || needle === "" ? "no authorized hosts configured" : `no authorized hosts matched the query "${needle}"`;
	}
	return [
		"alias | host | port | user | auth | proxy | environment | tags | description",
		"--- | --- | --- | --- | --- | --- | --- | --- | ---",
		...hosts.map((host) => [
			host.alias,
			host.host,
			String(host.port),
			host.user,
			host.auth,
			host.proxyJump.length > 0 ? "jump:" + host.proxyJump.join(",") : host.proxyCommandConfigured ? "proxy-command" : "-",
			host.environment ?? "-",
			host.tags.length > 0 ? host.tags.join(",") : "-",
			host.description ?? ""
		].join(" | "))
	].join("\n");
}
/** Render one exec result (mirrors the bash-tool exit-code convention). */
function renderExec(result) {
	const parts = [result.timedOut ? "[timed out]" : `[exit code: ${result.exitCode ?? "null"}]`];
	if (result.stdout !== "") parts.push("stdout:\n" + result.stdout);
	if (result.stderr !== "") parts.push("stderr:\n" + result.stderr);
	if (result.error !== void 0) parts.push("error: " + result.error);
	parts.push(`duration: ${result.durationMs} ms`);
	return parts.join("\n");
}
/** Per-host output budget in one cluster summary (a wide fan-out stays readable). */
const CLUSTER_OUTPUT_LIMIT = 2e3;
/** Keep one host's stream bounded and say so instead of silently dropping it. */
function clipClusterOutput(value) {
	if (value.length <= CLUSTER_OUTPUT_LIMIT) return value;
	return value.slice(0, CLUSTER_OUTPUT_LIMIT) + `\n… [truncated ${value.length - CLUSTER_OUTPUT_LIMIT} chars]`;
}
/**
* Render cluster outcomes compactly — with the actual remote output.
*
* A status line alone is useless to the caller: the reason to fan out is the
* per-host stdout/stderr. Each stream is bounded so a wide cluster run cannot
* flood the transcript, and truncation is stated rather than silent.
*/
function renderCluster(results) {
	if (results.length === 0) return "no hosts matched";
	return results.map((result) => {
		const status = result.ok ? "ok" : result.timedOut === true ? "timed out" : "failed";
		const duration = typeof result.durationMs === "number" ? ` (${result.durationMs} ms)` : "";
		const tail = result.error !== void 0 ? " (" + result.error + ")" : "";
		const parts = [`${result.alias}: ${status} [exit code: ${result.exitCode ?? "null"}]${duration}${tail}`];
		if (result.stdout !== void 0 && result.stdout !== "") parts.push("stdout:\n" + clipClusterOutput(result.stdout));
		if (result.stderr !== void 0 && result.stderr !== "") parts.push("stderr:\n" + clipClusterOutput(result.stderr));
		return parts.join("\n");
	}).join("\n");
}
/** One tunnel line. */
function renderTunnel(tunnel) {
	return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`;
}
/** The host-list tool. */
function sshListTool(engine, auth) {
	return defineTool({
		name: "ssh_list",
		description: "List configured SSH hosts (alias, host, user, auth, environment, tags, description). Use ssh_exec etc. with the alias.",
		parameters: { query: {
			type: "string",
			description: "Optional fuzzy match against alias, description, host, and tags."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { hosts: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							alias: {
								type: "string",
								required: true
							},
							host: {
								type: "string",
								required: true
							},
							port: {
								type: "integer",
								required: true
							},
							user: {
								type: "string",
								required: true
							},
							auth: {
								type: "string",
								enum: [
									"key",
									"password",
									"agent"
								],
								required: true
							},
							keyReady: {
								type: "boolean",
								required: true
							},
							proxyJump: {
								type: "array",
								items: { type: "string" },
								required: true
							},
							proxyCommandConfigured: {
								type: "boolean",
								required: true
							},
							description: { type: "string" },
							environment: { type: "string" },
							tags: {
								type: "array",
								items: { type: "string" },
								required: true
							},
							location: { type: "string" },
							createdAt: {
								type: "integer",
								required: true
							},
							updatedAt: {
								type: "integer",
								required: true
							}
						}
					}
				} }
			},
			render: (args, value) => text(renderHosts(value.hosts ?? [], args.query))
		},
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const aliases = visibleAliases(auth, exec);
			return { hosts: engine.list().map(toAgentHostRow).filter((host) => aliases === void 0 || aliases.has(host.alias)).filter((host) => hostMatchesQuery(host, args.query)) };
		}
	});
}
/** The command-execution tool. */
function sshExecTool(engine, auth) {
	return defineTool({
		name: "ssh_exec",
		description: "Execute a shell command on a REMOTE SSH host by alias; the command runs on the remote host, never on this machine. For commands on this machine, use the local bash tool. Prefer combining independent read-only queries into one command.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				...auth?.authorizedAliases === void 0 ? {} : { enum: [...auth.authorizedAliases] },
				description: "Host alias from ssh_list."
			},
			command: {
				type: "string",
				required: true,
				description: "The shell command to run remotely."
			},
			timeoutMs: {
				type: "integer",
				description: "Timeout in milliseconds (default 60000)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					success: {
						type: "boolean",
						required: true
					},
					exitCode: {
						oneOf: [{ type: "integer" }, { type: "null" }],
						required: true
					},
					timedOut: {
						type: "boolean",
						required: true
					},
					stdout: {
						type: "string",
						required: true
					},
					stderr: {
						type: "string",
						required: true
					},
					durationMs: {
						type: "integer",
						required: true
					},
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(renderExec(value))
		},
		async execute(args, exec) {
			assertAlias(auth, exec, args.alias, auth?.epoch);
			try {
				return await engine.exec(args.alias, args.command, args.timeoutMs, exec.signal);
			} catch (error) {
				return {
					success: false,
					exitCode: null,
					timedOut: false,
					stdout: "",
					stderr: "",
					durationMs: 0,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
	});
}
/** The upload tool. */
function sshUploadTool(engine, auth) {
	return defineTool({
		name: "ssh_upload",
		description: "Transfer a file FROM this machine (the dsh host) TO a remote SSH host. Use this only when the file must be copied to the remote host. Files that stay on this machine are handled with the local file tools (read / write / edit), not ssh_upload.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				...auth?.authorizedAliases === void 0 ? {} : { enum: [...auth.authorizedAliases] },
				description: "Host alias from ssh_list."
			},
			localPath: {
				type: "string",
				required: true,
				description: "Absolute path of the source file on THIS machine (the dsh host) — not a path on the remote host."
			},
			remotePath: {
				type: "string",
				required: true,
				description: "Absolute destination path on the remote SSH host (parent dirs are created)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: {
						type: "boolean",
						required: true
					},
					transferredBytes: { type: "integer" },
					files: { type: "integer" },
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(value.ok ? `uploaded ${value.files ?? 1} file(s), ${value.transferredBytes ?? 0} bytes` : `upload failed: ${value.error ?? "unknown error"}`)
		},
		async execute(args, exec) {
			assertAlias(auth, exec, args.alias, auth?.epoch);
			try {
				const outcome = await engine.upload(args.alias, args.localPath, args.remotePath, false, void 0, exec.signal);
				return {
					ok: true,
					transferredBytes: outcome.bytes,
					files: outcome.files
				};
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
	});
}
/** The download tool. */
function sshDownloadTool(engine, auth) {
	return defineTool({
		name: "ssh_download",
		description: "Copy a remote FILE from a configured SSH host to this machine (the dsh host). Use this only when the source is on the remote host; files already on this machine are read with the local file tools (read / write / edit), not ssh_download. Directory download is not supported — download files individually.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				...auth?.authorizedAliases === void 0 ? {} : { enum: [...auth.authorizedAliases] },
				description: "Host alias from ssh_list."
			},
			remotePath: {
				type: "string",
				required: true,
				description: "Absolute path of the source file on the remote SSH host."
			},
			localPath: {
				type: "string",
				required: true,
				description: "Absolute destination path on THIS machine (the dsh host)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: {
						type: "boolean",
						required: true
					},
					bytes: { type: "integer" },
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(value.ok ? `downloaded ${value.bytes ?? 0} bytes` : `download failed: ${value.error ?? "unknown error"}`)
		},
		async execute(args, exec) {
			assertAlias(auth, exec, args.alias, auth?.epoch);
			try {
				return {
					ok: true,
					bytes: (await engine.download(args.alias, args.remotePath, args.localPath, void 0, exec.signal)).bytes
				};
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
	});
}
/** The tunnel tool. */
function sshTunnelTool(engine, auth) {
	return defineTool({
		name: "ssh_tunnel",
		description: "Manage local port-forward tunnels to a configured SSH host. Start a tunnel to reach a remote internal service (database, web UI, API) through 127.0.0.1 on this machine.",
		parameters: {
			action: {
				type: "string",
				required: true,
				enum: [
					"start",
					"list",
					"stop",
					"stop-all"
				],
				description: "start / list / stop / stop-all."
			},
			alias: {
				type: "string",
				...auth?.authorizedAliases === void 0 ? {} : { enum: [...auth.authorizedAliases] },
				description: "Host alias (required for start, optional for stop-all)."
			},
			remotePort: {
				type: "integer",
				description: "Port on the remote side (required for start)."
			},
			remoteHost: {
				type: "string",
				description: "Remote host to forward to (default 127.0.0.1 — the server itself)."
			},
			localPort: {
				type: "integer",
				description: "Local listening port (default: auto-assigned)."
			},
			tunnelId: {
				type: "string",
				description: "Tunnel id (required for stop)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					ok: {
						type: "boolean",
						required: true
					},
					tunnel: {
						type: "object",
						additionalProperties: false,
						properties: {
							id: {
								type: "string",
								required: true
							},
							alias: {
								type: "string",
								required: true
							},
							localPort: {
								type: "integer",
								required: true
							},
							remoteHost: {
								type: "string",
								required: true
							},
							remotePort: {
								type: "integer",
								required: true
							},
							state: {
								type: "string",
								enum: [
									"forwarding",
									"connecting",
									"failed"
								],
								required: true
							},
							error: { type: "string" },
							startedAt: {
								type: "integer",
								required: true
							}
						}
					},
					tunnels: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								id: {
									type: "string",
									required: true
								},
								alias: {
									type: "string",
									required: true
								},
								localPort: {
									type: "integer",
									required: true
								},
								remoteHost: {
									type: "string",
									required: true
								},
								remotePort: {
									type: "integer",
									required: true
								},
								state: {
									type: "string",
									enum: [
										"forwarding",
										"connecting",
										"failed"
									],
									required: true
								},
								error: { type: "string" },
								startedAt: {
									type: "integer",
									required: true
								}
							}
						}
					},
					stopped: { type: "integer" },
					error: { type: "string" }
				}
			},
			render: (_args, value) => {
				if (value.error !== void 0) return text(`tunnel error: ${value.error}`);
				if (value.tunnel !== void 0) {
					if (value.tunnel.state === "failed") return text(`tunnel failed: ${value.tunnel.error ?? "unknown error"}`);
					return text(`tunnel started: ${renderTunnel(value.tunnel)}`);
				}
				if (value.tunnels !== void 0) return text(value.tunnels.length === 0 ? "no active tunnels" : value.tunnels.map(renderTunnel).join("\n"));
				return text(`stopped ${value.stopped ?? 0} tunnel(s)`);
			}
		},
		async execute(args, exec) {
			const expectedEpoch = auth?.epoch;
			const initial = auth === void 0 ? void 0 : assertScope(auth, exec, expectedEpoch);
			if (args.action === "list") {
				if (auth === void 0) return {
					ok: true,
					tunnels: engine.listTunnels()
				};
				const owned = new Set((initial?.tunnels ?? []).map((tunnel) => tunnel.id));
				return {
					ok: true,
					tunnels: engine.listTunnels().filter((tunnel) => owned.has(tunnel.id))
				};
			}
			if (args.action === "start") {
				if (args.alias === void 0 || args.remotePort === void 0) throw new Error("alias and remotePort are required for start");
				assertAlias(auth, exec, args.alias, expectedEpoch);
				let startedTunnel;
				try {
					const tunnel = await engine.startTunnel(args.alias, {
						remotePort: args.remotePort,
						remoteHost: args.remoteHost,
						localPort: args.localPort
					});
					startedTunnel = tunnel;
					if (auth !== void 0) {
						assertScope(auth, exec, expectedEpoch);
						if (tunnel.state !== "failed" && tunnel.id !== "") try {
							await auth.registerTunnel(tunnel, () => {
								engine.stopTunnel(tunnel.id);
							});
							assertScope(auth, exec, expectedEpoch);
						} catch (error) {
							await auth.unregisterTunnel?.(tunnel.id);
							engine.stopTunnel(tunnel.id);
							throw error;
						}
					}
					return {
						ok: true,
						tunnel
					};
				} catch (error) {
					if (auth !== void 0 && startedTunnel !== void 0 && startedTunnel.id !== "") {
						try {
							engine.stopTunnel(startedTunnel.id);
						} catch {}
						try {
							await auth.unregisterTunnel?.(startedTunnel.id);
						} catch {}
					}
					return {
						ok: false,
						tunnel: {
							id: "",
							alias: args.alias,
							localPort: 0,
							remoteHost: args.remoteHost ?? "127.0.0.1",
							remotePort: args.remotePort,
							state: "failed",
							error: error instanceof Error ? error.message : String(error),
							startedAt: Date.now()
						}
					};
				}
			}
			if (args.action === "stop") {
				if (args.tunnelId === void 0) throw new Error("tunnelId is required for stop");
				if (auth === void 0) return engine.stopTunnel(args.tunnelId) ? {
					ok: true,
					stopped: 1
				} : {
					ok: false,
					stopped: 0,
					error: `tunnel '${args.tunnelId}' not found`
				};
				const owned = initial?.tunnels.find((tunnel) => tunnel.id === args.tunnelId);
				if (owned === void 0 || !auth.ownsTunnel(args.tunnelId)) return {
					ok: false,
					stopped: 0,
					error: `tunnel '${args.tunnelId}' not found`
				};
				assertAlias(auth, exec, owned.alias, expectedEpoch);
				const stopped = engine.stopTunnel(args.tunnelId);
				if (stopped) await auth.unregisterTunnel?.(args.tunnelId);
				return stopped ? {
					ok: true,
					stopped: 1
				} : {
					ok: false,
					stopped: 0,
					error: `tunnel '${args.tunnelId}' not found`
				};
			}
			if (args.action === "stop-all") {
				if (auth === void 0) return {
					ok: true,
					stopped: engine.stopAllTunnels(args.alias)
				};
				if (args.alias !== void 0) assertAlias(auth, exec, args.alias, expectedEpoch);
				const tunnels = (initial?.tunnels ?? []).filter((tunnel) => args.alias === void 0 || tunnel.alias === args.alias);
				let stopped = 0;
				for (const tunnel of tunnels) {
					assertScope(auth, exec, expectedEpoch);
					assertAlias(auth, exec, tunnel.alias, expectedEpoch);
					if (engine.stopTunnel(tunnel.id)) {
						stopped += 1;
						await auth.unregisterTunnel?.(tunnel.id);
					}
				}
				return {
					ok: true,
					stopped
				};
			}
			throw new Error(`unknown action '${String(args.action)}'`);
		}
	});
}
/** The cluster tool. */
function sshClusterTool(engine, auth) {
	return defineTool({
		name: "ssh_cluster",
		description: "Run one command concurrently across selected SSH hosts; at least one aliases, environment, or tags filter is required.",
		parameters: {
			command: {
				type: "string",
				required: true,
				description: "The shell command to run on every matched host."
			},
			aliases: {
				type: "array",
				items: { type: "string" },
				description: "Optional alias filter; at least one of aliases, environment, or tags is required."
			},
			environment: {
				type: "string",
				description: "Optional environment filter; at least one selector is required."
			},
			tags: {
				type: "array",
				items: { type: "string" },
				description: "Optional ALL-tags filter; at least one selector is required."
			},
			timeoutMs: {
				type: "integer",
				description: "Per-host timeout in milliseconds."
			},
			maxWorkers: {
				type: "integer",
				description: "Concurrency cap (default 8)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { results: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							alias: {
								type: "string",
								required: true
							},
							ok: {
								type: "boolean",
								required: true
							},
							exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
							timedOut: { type: "boolean" },
							stdout: { type: "string" },
							stderr: { type: "string" },
							durationMs: { type: "integer" },
							error: { type: "string" }
						}
					}
				} }
			},
			render: (_args, value) => text(renderCluster(value.results ?? []))
		},
		async execute(args, exec) {
			if (!(Array.isArray(args.aliases) && args.aliases.some((alias) => typeof alias === "string" && alias.trim() !== "") || typeof args.environment === "string" && args.environment.trim() !== "" || Array.isArray(args.tags) && args.tags.some((tag) => typeof tag === "string" && tag.trim() !== ""))) throw new Error("ssh_cluster requires aliases, environment, or tags to limit the target set");
			const expectedEpoch = auth?.epoch;
			const snapshot = assertScope(auth, exec, expectedEpoch);
			let aliases = args.aliases;
			if (auth !== void 0) {
				const allowed = new Set(snapshot?.aliases ?? []);
				const requested = Array.isArray(args.aliases) ? args.aliases.filter((alias) => typeof alias === "string" && alias.trim() !== "") : void 0;
				if (requested !== void 0) assertClusterAliases(auth, exec, requested, expectedEpoch);
				aliases = (requested ?? [...allowed]).filter((alias) => allowed.has(alias));
				assertScope(auth, exec, expectedEpoch);
				if (aliases.length === 0) return { results: [] };
			}
			return { results: await engine.cluster({
				...args,
				aliases,
				signal: exec.signal
			}) };
		}
	});
}
//#endregion
//#region src/mount-once.ts
/**
* Host single-instance guard shared by the plugin family. The family bundle
* (dsh-web-all / dsh-skins) namespaces every child row id (web-ui-*), so
* the loader accepts a standalone install of the same package side by side;
* without this guard the second instance would still re-register the same
* webserver routes, tools, settings namespaces, and system-prompt sections
* and fail the boot. mountOnce makes a mount of an already-mounted package a
* no-op for as long as the first instance lives (the browser half is already
* deduped by package name in the client module host).
*
* A no-op is only safe while the holder is ALIVE. The holder can be disposed
* long after the refused mount ran its course: the Host reloads a profile by
* creating the new loader entries before the old ones are torn down (a
* plugin-manager enable/disable/install write, a settings-driven row reload,
* HMR), so the new aggregate shell entry mounts its family plugin while the
* previous entry still owns the name. Dropping that refused mount lost the
* plugin for good - the previous entry then disposed its own mount, releasing
* the name with nobody left to take it, and the family row stayed listed as
* active while its host routes 404ed (the task-board panel showed
* "board.hostError.notMounted", no degraded record appeared, and only a Host
* restart recovered it).
*
* The refused mount is therefore QUEUED, not dropped, and replayed the moment
* the holder releases the name - if the waiting fiber is still alive then. The
* single-instance guarantee is unchanged: exactly one mount is live per
* package name, and the replay re-enters the guard so a later mount still
* dedupes against it.
*
* The registry rides a global symbol so two module instances of the same
* package (npm copy vs repository link) still share one verdict. That symbol
* is a CROSS-REPOSITORY contract, not this file's private state: the four
* satellite packages (dsh-skins / dsh-pet / dsh-presets /
* dsh-community-plugins) are separate repositories carrying their own copy of
* this guard, rebuilt on their own schedule, so the value under `MOUNTED`
* must keep the shape every published copy reads (a `Set` of package names
* with `has`/`add`/`delete`). The wait queues this guard added therefore live
* under their own additive key, and the registry reads back a `Set` even when
* some other build left a different value there. Changing `MOUNTED`'s shape
* in place broke that contract once: a satellite's legacy copy created a
* `Set`, the family's new copy read it as a `Map`, and every family row
* mounted after it failed with "claims.get is not a function".
*
* cordis `ctx.effect` runs its callback immediately and treats the callback's
* return value as the fiber disposer, so the unmarker is returned, not run.
*/
/** Published cross-repository contract: package names currently mounted. */
const MOUNTED = Symbol.for("dsh-web.mounted-plugins");
/** Additive key this guard owns: refused mounts waiting for the name. */
const WAITERS = Symbol.for("dsh-web.mounted-plugins.waiters");
/**
* The shared name registry, always a `Set` whatever another build stored here:
* a foreign value (an interim shape, a hand-written global) must not take every
* family plugin down with it.
* @returns the process-wide set of mounted package names.
*/
function mountedSet() {
	const registry = globalThis;
	const existing = registry[MOUNTED];
	if (existing instanceof Set) return existing;
	const created = /* @__PURE__ */ new Set();
	registry[MOUNTED] = created;
	return created;
}
/** Queue per package name for mounts refused while a holder was alive. */
function mountWaiters() {
	const registry = globalThis;
	return registry[WAITERS] ??= /* @__PURE__ */ new Map();
}
/**
* Wrap a cordis plugin apply so the package runs at most once per process.
* The first mount registers normally and releases the name when its fiber
* disposes; a mount refused while that name is held waits for the release and
* then runs, unless its own fiber disposes first.
* @param packageName - npm package identity shared by every install source.
* @param fn - the original plugin apply.
* @returns an apply of the same shape.
*/
function mountOnce(packageName, fn) {
	const mount = (...args) => {
		const mounted = mountedSet();
		const ctx = args[0];
		if (mounted.has(packageName)) {
			const waiters = mountWaiters();
			const queue = waiters.get(packageName) ?? [];
			let alive = true;
			const pending = { run: () => {
				if (alive) mount(...args);
			} };
			ctx?.effect?.(() => () => {
				alive = false;
				const index = queue.indexOf(pending);
				if (index >= 0) queue.splice(index, 1);
			});
			queue.push(pending);
			waiters.set(packageName, queue);
			return;
		}
		mounted.add(packageName);
		ctx?.effect?.(() => () => {
			mounted.delete(packageName);
			const waiters = mountWaiters();
			const queue = waiters.get(packageName);
			if (queue === void 0) return;
			waiters.delete(packageName);
			for (const waiter of queue.splice(0)) queueMicrotask(() => {
				waiter.run();
			});
		});
		return fn(...args);
	};
	return mount;
}
//#endregion
//#region src/index.ts
/**
* dsh-ssh — host half. Mounts the SSH engine (persistent ssh2 connection
* pool, exec / PTY shell / SFTP / tunnels / cluster), the /api/dsh-ssh route
* family plus the terminal WebSocket upgrade, the agent tools (ssh_list,
* ssh_exec, ssh_upload, ssh_download, ssh_tunnel, ssh_cluster), and a
* system-prompt announcement. The browser half (./client) renders the host
* manager and web terminal. Everything rides official NPM SDK packages —
* no dsh source changes.
*/
/** Stable cordis plugin name. */
const name = "dsh-session-ssh";
/**
* Services required before the SSH surfaces can mount. `typert` is deliberately
* absent: constructing the binding service needs only the Cordis service
* registry, so a host without the Typert Gateway still gets host management,
* the panel and the routes — the selector simply stays fail-closed.
*/
const inject = [
	"webServer",
	"tools",
	"systemPrompt",
	"agents"
];
/**
* Plugin config schema. Under the 0.1.7 settings model this schema IS the
* entry's settings page: the Host derives one form per profile entry from it
* and serves it through the shared configuration forms. Every field is
* `volatile()`, which is what puts it on that page and what lets an edit reach
* a running instance without a remount: the loader commits the new value into
* the field's reference and announces `loader/volatile-update` on this fiber.
*/
const Config = z.object({
	announceToAgent: z.boolean().default(false).volatile(),
	enabled: z.boolean().default(true).volatile(),
	terminalFontFamily: z.string().default("").volatile()
});
/** Schema defaults, re-read for hand-built test contexts (the loader applies them normally). */
const DEFAULT_ANNOUNCE = false;
const DEFAULT_ENABLED = true;
/** Read one resolved config field, following the live reference the schema produces. */
function readConfigField(field, fallback) {
	if (field === void 0) return fallback;
	if (typeof field === "object" && field !== null && typeof field.get === "function") {
		const value = field.get();
		return value === void 0 ? fallback : value;
	}
	return field;
}
/** Raw config the profile declares for this entry, when the loader exposes it. */
function profileConfig(ctx) {
	const config = ctx.fiber.entry?.options?.config;
	if (typeof config !== "object" || config === null || Array.isArray(config)) return void 0;
	return config;
}
/** Model-facing announcement: plugin presence, capabilities, and limits. */
const SSH_GUIDANCE = "dsh-session-ssh：侧边栏「SSH」入口；Host 设置与当前会话授权分离。用户必须在当前会话的 SSH 输入栏选择器或 SSH 面板中明确授权一个或多个 Host，SSH 工具只在该 live Agent scope 动态可见；没有可信绑定时授权 fail-closed。能力：主机配置存 $DSH_HOME/dsh-ssh.json（默认 ~/.dsh）（可从 ~/.ssh/config 导入）；持久连接池复用长连接（空闲 30 分钟自动断开）；ssh_list 列出已授权主机、ssh_exec 执行远程命令、ssh_upload/ssh_download 传输文件、ssh_tunnel 本地端口转发、ssh_cluster 按 aliases/environment/tags 至少一种非空 selector 筛选后集群并发执行；支持密钥/密码/ssh-agent 认证、passphrase 密钥、ProxyJump 与 ProxyCommand。限制：密码以明文存在用户主目录私有文件（权限 0600）；命令输出原样返回、可能含敏感信息；断线重连可能重放非幂等命令；传输/执行消耗真实远程资源，先确认再操作。路径区分：本机（dsh host）上的文件与命令一律用本地工具（read / write / edit / bash），ssh_* 工具只针对远程主机上的路径；本插件不绕过 DSH Approval/Auto Review。";
/**
* Mount the SSH engine, routes, tools, and announcement.
* @param ctx - host plugin context carrying webServer/tools/systemPrompt.
* @param config - resolved plugin config (schema defaults applied by the loader).
*/
const apply = mountOnce("dsh-session-ssh", applyImpl);
function applyImpl(ctx, config) {
	const store = new HostStore();
	const engine = new SshEngine(store);
	ctx.effect(() => () => {
		engine.dispose();
	}, "dsh-session-ssh: engine");
	const resolve = () => {
		let enabled = readConfigField(config?.enabled, DEFAULT_ENABLED);
		if (enabled === false && profileConfig(ctx)?.enabled === void 0 && store.list().length > 0) enabled = true;
		return {
			announceToAgent: readConfigField(config?.announceToAgent, DEFAULT_ANNOUNCE),
			enabled
		};
	};
	const agents = ctx.agents;
	const liveAgent = (id) => agents?.get(id);
	const bindingIds = /* @__PURE__ */ new WeakMap();
	let bindingSequence = 0;
	const bindingIdFor = (agent) => {
		const key = agent;
		const existing = bindingIds.get(key);
		if (existing !== void 0) return existing;
		const bindingId = `agent-binding-${++bindingSequence}`;
		bindingIds.set(key, bindingId);
		return bindingId;
	};
	const registry = new HostAuthorizationRegistry({
		resolveLiveAgent: agents === void 0 ? void 0 : liveAgent,
		register: (context) => {
			if (context.kind === "revoke" && context.aliases.length === 0) return void 0;
			if (!resolve().enabled || agents === void 0) return void 0;
			const agent = context.agent;
			const bindingId = context.bindingId;
			const auth = {
				agent,
				bindingId,
				epoch: context.epoch,
				authorizedAliases: [...context.aliases],
				snapshot: () => {
					const current = registry.snapshot(agent, bindingId);
					if (current === void 0) throw new Error("SSH authorization is not active");
					return current;
				},
				assertAgent: (exec, expectedEpoch) => {
					if (exec.agent !== agent) throw new Error("SSH authorization Agent mismatch");
					if (!registry.isLive(agent, bindingId)) throw new Error("SSH authorization is not active");
					if (expectedEpoch !== void 0) {
						const current = registry.snapshot(agent, bindingId);
						if (current === void 0 || current.epoch !== expectedEpoch) throw new Error("SSH authorization generation is stale");
					}
				},
				assertAlias: (exec, alias) => {
					if (exec.agent !== agent) throw new Error("SSH authorization Agent mismatch");
					registry.assertAuthorized(agent, bindingId, alias, context.epoch);
				},
				isAliasAuthorized: (alias) => {
					return registry.snapshot(agent, bindingId)?.aliases.includes(alias) === true;
				},
				ownsTunnel: (tunnelId) => registry.ownedTunnels(agent, bindingId).some((tunnel) => tunnel.id === tunnelId),
				registerTunnel: (tunnel, dispose) => {
					registry.registerTunnel(agent, bindingId, {
						id: tunnel.id,
						alias: tunnel.alias,
						owner: agent,
						dispose
					});
				},
				unregisterTunnel: (tunnelId) => registry.unregisterTunnel(agent, bindingId, tunnelId).then(() => void 0)
			};
			const disposers = scopedSshTools(engine, auth).map((tool) => agent.ctx.tools.register(tool));
			return () => {
				for (const dispose of disposers) dispose();
			};
		},
		notify: () => {
			ctx.emit("tools/change");
		}
	});
	const pluginGeneration = randomUUID();
	const authorization = new HostBindingAdapter({
		registry,
		currentGeneration: () => `ssh-binding-${pluginGeneration}`,
		createCapability: () => `ssh-capability-${randomUUID()}`,
		createBindingId: () => `ssh-binding-${randomUUID()}`,
		resolveLiveAgent: liveAgent
	});
	if (typeof ctx.reflect?.provide === "function") new SshBindingRemoteService(ctx, authorization);
	ctx.effect(() => async () => {
		await authorization.dispose();
		await registry.dispose();
	}, "dsh-session-ssh: authorization");
	ctx.on("agent/created", ({ agent }) => {
		try {
			registry.bind(agent, bindingIdFor(agent));
		} catch {}
	});
	ctx.on("agent/disposed", ({ agent }) => {
		registry.disposeAgent(agent, bindingIds.get(agent));
	});
	for (const agent of agents?.list?.() ?? []) try {
		registry.bind(agent, bindingIdFor(agent));
	} catch {}
	const { routes, upgrade, terminalSessions } = makeRoutes({
		store,
		engine,
		authorization
	});
	let disposeRoutes;
	const sync = () => {
		const value = resolve();
		if (disposeRoutes !== void 0) {
			disposeRoutes();
			disposeRoutes = void 0;
		}
		if (!value.enabled) return;
		disposeRoutes = ctx.effect(() => {
			const disposers = routes.map((route) => ctx.webServer.register(route));
			const upgradeDisposer = ctx.webServer.registerUpgrade(upgrade);
			return () => {
				for (const dispose of disposers) dispose();
				upgradeDisposer();
				terminalSessions.dispose();
			};
		}, "dsh-session-ssh: routes");
	};
	ctx.on("loader/volatile-update", () => {
		sync();
	});
	sync();
}
//#endregion
export { Config, SSH_GUIDANCE, apply, inject, name };

//# sourceMappingURL=index.js.map