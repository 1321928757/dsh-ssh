/**
 * In-memory, Host-side authorization state for session-scoped SSH tools.
 *
 * This module deliberately knows nothing about DSH runtime classes.  The
 * object passed as an Agent is an identity token: its `id` is useful for
 * diagnostics, but it is never used as the authorization key by itself.
 */
/** The smallest Agent shape needed by the registry. */
export interface AgentLike {
    readonly id: string;
}
/** A callback used to release a scoped registration or an owned resource. */
export type Disposer = () => void | Promise<void>;
/** The event kind supplied to tools-change callbacks. */
export type AuthorizationChangeKind = 'authorize' | 'revoke' | 'dispose';
/** A resource owner is intentionally opaque to this module. */
export type AuthorizationOwner = unknown;
/** A serializable view of a tunnel's ownership metadata. */
export interface TunnelOwnership {
    readonly id: string;
    readonly alias: string;
    readonly bindingId: string;
    readonly epoch: number;
    readonly owner?: AuthorizationOwner;
}
/** Tunnel metadata accepted when a tunnel is created. */
export interface TunnelRegistration {
    readonly id: string;
    readonly alias: string;
    readonly owner?: AuthorizationOwner;
    readonly dispose?: Disposer;
    readonly disposer?: Disposer;
}
/** A state view passed to registration and notification callbacks. */
export interface AuthorizationSnapshot {
    readonly agent: AgentLike;
    readonly agentId: string;
    readonly bindingId: string;
    readonly aliases: readonly string[];
    readonly epoch: number;
    readonly owner?: AuthorizationOwner;
    readonly disposed: boolean;
    readonly activeOperations: number;
    readonly tunnels: readonly TunnelOwnership[];
}
/** Context passed to a scoped tool registration callback. */
export interface AuthorizationRegistrationContext extends AuthorizationSnapshot {
    readonly previous: AuthorizationSnapshot;
    readonly kind: 'authorize' | 'revoke';
}
/**
 * A callback may return the disposer for the scoped registrations it creates.
 * Registration happens before the registry commit, so throwing is transactional
 * and leaves the previous authorization record untouched.
 */
export type ToolRegistrationCallback = (context: AuthorizationRegistrationContext) => void | Disposer | Promise<void | Disposer>;
/** Notification is called with the proposed state and previous state. */
export type ToolsChangeCallback = (snapshot: AuthorizationSnapshot, previous: AuthorizationSnapshot, kind: AuthorizationChangeKind) => void | Promise<void>;
/** Callbacks can be supplied at construction or per transaction. */
export interface AuthorizationCallbacks {
    /** Preferred name for scoped tool registration. */
    register?: ToolRegistrationCallback;
    /** Alias useful to integration adapters. */
    registerTools?: ToolRegistrationCallback;
    /** Alias useful to integration adapters. */
    registerScopedTools?: ToolRegistrationCallback;
    /** Preferred name for tools/change propagation. */
    notify?: ToolsChangeCallback;
    /** Alias useful to integration adapters. */
    notifyChange?: ToolsChangeCallback;
    /** Alias useful to integration adapters. */
    onToolsChange?: ToolsChangeCallback;
}
/** Registry construction hooks. */
export interface HostAuthorizationRegistryOptions extends AuthorizationCallbacks {
    /** Resolve the currently live Agent for an Agent id, when available. */
    resolveLiveAgent?: (id: string) => AgentLike | undefined;
    /** Alias for resolveLiveAgent. */
    liveAgent?: (id: string) => AgentLike | undefined;
    /** A synchronous official-lifecycle identity check. */
    isLiveAgent?: (agent: AgentLike) => boolean;
    /** Optional callback object, in addition to direct callback fields. */
    callbacks?: AuthorizationCallbacks;
}
/** Registration options for a cooperative operation. */
export interface OperationRegistrationOptions {
    readonly id?: string;
    readonly controller?: AbortController;
    readonly signal?: AbortSignal;
}
/** A cooperative operation lease. */
export interface OperationLease {
    readonly id: string;
    readonly alias: string;
    readonly epoch: number;
    readonly controller: AbortController;
    readonly signal: AbortSignal;
    /** True only while this operation remains authorized and unrevoked. */
    readonly active: boolean;
    /** Release the lease without changing authorization. */
    release(): void;
    /** Throws when revoke/dispose made the lease unusable. */
    assertActive(): void;
}
/**
 * Errors are deliberately non-sensitive.  In particular, they do not mention
 * aliases that the caller was not already authorized to use.
 */
export type AuthorizationErrorCode = 'DISPOSED' | 'NOT_BOUND' | 'NOT_LIVE' | 'BINDING_MISMATCH' | 'BINDING_CONFLICT' | 'INVALID_AGENT' | 'INVALID_BINDING' | 'INVALID_ALIAS' | 'UNAUTHORIZED' | 'STALE_EPOCH' | 'STALE_REVISION' | 'REGISTRATION_FAILED' | 'NOTIFICATION_FAILED' | 'REGISTRY_DISPOSED' | 'TUNNEL_CONFLICT' | 'INVALID_TUNNEL' | 'INVALID_OPERATION';
export declare class AuthorizationError extends Error {
    readonly code: AuthorizationErrorCode;
    constructor(code: AuthorizationErrorCode, message: string, options?: {
        cause?: unknown;
    });
}
type MaybeCallback = AuthorizationCallbacks | ToolRegistrationCallback | undefined;
/**
 * Host-side authorization registry.  All authorization changes for one
 * binding are serialized; different bindings do not block one another.
 */
export declare class HostAuthorizationRegistry {
    private readonly recordsByAgent;
    private readonly recordsByBinding;
    private readonly retired;
    private readonly usedBindings;
    private readonly defaultCallbacks;
    private readonly resolveLiveAgent?;
    private readonly isLiveHook?;
    private operationSequence;
    private registryDisposePromise?;
    private disposed;
    constructor(options?: HostAuthorizationRegistryOptions);
    /**
     * Create the empty authorization state for one exact live Agent object.
     * Binding ids are one-time opaque generations; an id cannot be reused for a
     * different object (or resurrected after disposal).
     */
    bind(agentInput: AgentLike, bindingIdInput: string, owner?: AuthorizationOwner): AuthorizationSnapshot;
    /**
     * Add aliases.  Concurrent calls on one binding are merged in invocation
     * order, so independent additions are never lost and duplicate additions are
     * no-ops.
     */
    authorize(agentInput: AgentLike, bindingIdInput: string, aliasesInput: Iterable<string> | string, callbacks?: MaybeCallback): Promise<AuthorizationSnapshot>;
    /**
     * Remove aliases.  Omitting aliases revokes the complete allowlist.  An
     * explicit empty collection is a deterministic idempotent no-op.
     */
    revoke(agentInput: AgentLike, bindingIdInput: string, aliasesOrCallbacks?: Iterable<string> | string | MaybeCallback, callbacks?: MaybeCallback): Promise<AuthorizationSnapshot>;
    /** Read one exact binding, or all current bindings when called without args. */
    snapshot(): readonly AuthorizationSnapshot[];
    snapshot(agent: AgentLike, bindingId?: string): AuthorizationSnapshot | undefined;
    /**
     * Assert the exact Agent object, binding generation, current liveness, alias,
     * and (when supplied) closure epoch.  This is the execution-time guard used
     * by old tool closures.
     */
    assertAuthorized(agentInput: AgentLike, bindingIdInput: string, aliasInput: string, expectedEpoch?: number): AuthorizationSnapshot;
    /** Return whether an exact object/binding is still present and live. */
    isLive(agentInput: AgentLike, bindingIdInput?: string): boolean;
    /**
     * Register a cooperative operation.  Revoking its alias aborts the
     * controller and makes both `active` and `assertActive()` fail closed.
     */
    registerOperation(agentInput: AgentLike, bindingIdInput: string, aliasInput: string, options?: string | AbortController | OperationRegistrationOptions): OperationLease;
    /** Register ownership metadata for a tunnel created by this binding. */
    registerTunnel(agentInput: AgentLike, bindingIdInput: string, registration: TunnelRegistration): TunnelOwnership;
    registerTunnel(agentInput: AgentLike, bindingIdInput: string, tunnelId: string, alias: string, owner?: AuthorizationOwner, disposer?: Disposer): TunnelOwnership;
    /** Return only tunnels owned by the exact Agent/binding pair. */
    ownedTunnels(agentInput: AgentLike, bindingIdInput: string): readonly TunnelOwnership[];
    /** Explicitly release one owned tunnel. */
    unregisterTunnel(agentInput: AgentLike, bindingIdInput: string, tunnelId: string): Promise<boolean>;
    /**
     * Dispose one Agent binding.  State is made fail-closed synchronously, while
     * scoped disposers, tunnel owners, and lifecycle notifications are awaited.
     * Repeating the call returns the same cleanup promise.
     */
    disposeAgent(agentInput: AgentLike, bindingIdInput?: string): Promise<void>;
    /** Dispose every current binding and the registry itself, idempotently. */
    dispose(): Promise<void>;
    private requireLiveForBind;
    private isCurrentLive;
    private requireRecord;
    private ensureCurrent;
    private enqueue;
    private makeSnapshot;
    private tunnelSnapshot;
    private commitAuthorization;
    private snapshotForValues;
    private abortOperations;
    private retireTunnels;
    private ownerDisposer;
    private callDisposer;
    private invalidateForReplacement;
    private startDisposal;
}
export default HostAuthorizationRegistry;
