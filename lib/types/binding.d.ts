/**
 * Host-side binding adapter for session-scoped SSH authorization.
 *
 * This module is intentionally independent from the browser and from ambient
 * DSH client state.  A caller must first obtain an opaque capability from a
 * trusted Host-side integration that already has the exact live Agent object.
 * HTTP callers can then present only that capability plus its connection
 * generation; a raw session id is never a binding proof.
 */
import { HostAuthorizationRegistry, type AgentLike, type AuthorizationOwner, type AuthorizationSnapshot } from './authorization.ts';
/** Request fields accepted by authorization/status routes. */
export interface BindingCapabilityRequest {
    readonly capability: string;
    readonly generation: string;
}
/** A server-issued opaque capability and its current authorization generation. */
export interface BindingGrant {
    readonly capability: string;
    readonly generation: string;
    readonly revision: number;
    readonly epoch: number;
}
/** Safe state returned to a UI; it contains no Agent object or session id. */
export interface BindingStatus {
    readonly generation: string;
    readonly revision: number;
    readonly epoch: number;
    readonly authorizedAliases: readonly string[];
}
/** Result returned by a trusted Host-side capability resolver. */
export interface ResolvedBinding {
    readonly agent: AgentLike;
    readonly bindingId: string;
    readonly capability: string;
    readonly generation: string;
    readonly snapshot: AuthorizationSnapshot;
}
export type BindingErrorCode = 'INVALID_REQUEST' | 'CAPABILITY_NOT_FOUND' | 'STALE_CAPABILITY' | 'STALE_GENERATION' | 'AGENT_NOT_LIVE' | 'STALE_REVISION' | 'ADAPTER_DISPOSED';
/** Non-sensitive fail-closed error used by routes and client adapters. */
export declare class BindingError extends Error {
    readonly code: BindingErrorCode;
    constructor(code: BindingErrorCode, message: string, options?: {
        cause?: unknown;
    });
}
/** Minimal resolver supplied by the official Host/Agent integration. */
export interface LiveAgentResolver {
    /** Must return the exact live Agent object, not a reconstructed `{ id }`. */
    resolveLiveAgent(agentId: string): AgentLike | undefined;
    /** Returns the current Host/client connection generation. */
    currentGeneration(): string;
}
export interface HostBindingAdapterOptions extends LiveAgentResolver {
    registry: HostAuthorizationRegistry;
    /** Server-side capability source. It must not use request/session input. */
    createCapability: () => string;
    /** Server-side registry binding id source. It must not use request/session input. */
    createBindingId: () => string;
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
export declare class HostBindingAdapter {
    private readonly options;
    private readonly records;
    private readonly recordsByAgent;
    private readonly usedCapabilities;
    private readonly usedBindingIds;
    private readonly queues;
    private disposed;
    /** The registry is exposed for trusted Host integrations and scoped-tool adapters. */
    readonly registry: HostAuthorizationRegistry;
    constructor(options: HostBindingAdapterOptions);
    /** Issue a generation-bound capability for an already trusted exact Agent. */
    issue(agent: AgentLike, owner?: AuthorizationOwner): BindingGrant;
    /**
     * Issue a capability only for the exact Agent that the trusted Remote Context
     * resolver selected for this invocation. The caller must already be inside a
     * Host Remote method whose `agent` parameter was resolved by the official
     * Typert lookup/context adapter; no wire identity is accepted here.
     */
    issueForResolvedAgent(agent: AgentLike, owner?: AuthorizationOwner): BindingGrant;
    /** Explicitly invalidate one capability and its exact Agent binding. */
    revokeCapability(request: BindingCapabilityRequest): Promise<void>;
    /** Resolve a capability, never a raw session id, to an exact live Agent. */
    resolve(request: BindingCapabilityRequest): ResolvedBinding;
    /** Return current state for a capability. */
    status(request: BindingCapabilityRequest): BindingStatus;
    /** Add aliases only if the caller presents the current revision. */
    authorize(request: BindingCapabilityRequest, aliases: readonly string[], expectedRevision: number): Promise<BindingStatus>;
    /** Remove aliases only if the caller presents the current revision. */
    revoke(request: BindingCapabilityRequest, aliases: readonly string[] | undefined, expectedRevision: number): Promise<BindingStatus>;
    /** Invalidate every capability and prevent future issuance. */
    dispose(): Promise<void>;
    private enqueue;
    private ensureAvailable;
    private requireCapability;
    private readGeneration;
    private assertExactLive;
    private createUnique;
}
export default HostBindingAdapter;
