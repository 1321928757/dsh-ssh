import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type { AgentContext } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SshHostSummary } from '../protocol.ts';
import type { SshBindingRemote } from '../binding-contract.ts';
/** Non-sensitive Host projection intended for the human selector only. */
export interface SshSelectorHost {
    readonly alias: string;
    readonly host: string;
    readonly port: number;
    readonly user: string;
    readonly environment?: string;
    readonly tags: readonly string[];
}
/** The adapter's binding state. `ready` is the only state that permits writes. */
export type SshSelectorBindingState = 'ready' | 'unbound' | 'unknown';
/** Read-only, session-bound selector snapshot. */
export interface SshSelectorSnapshot {
    readonly status: 'loading' | 'ready' | 'error';
    readonly binding: SshSelectorBindingState;
    /** Opaque adapter generation; used only to discard stale UI responses. */
    readonly bindingKey?: string;
    readonly hosts: readonly SshSelectorHost[];
    readonly authorizedAliases: readonly string[];
    readonly revision: number;
    readonly error?: string;
}
/**
 * Safe adapter contract injected by the Host/client integration.
 *
 * Implementations must bind these operations to the exact current live Agent
 * before constructing the adapter. No method accepts a caller-supplied
 * sessionId. `authorize` and `revoke` are expected to enforce binding and
 * revision checks again on the Host side.
 */
export interface SafeSshAuthorizationAdapter {
    getSnapshot(): SshSelectorSnapshot;
    subscribe(listener: () => void): () => void;
    refresh(): Promise<void>;
    authorize(aliases: readonly string[], expectedRevision: number): Promise<void>;
    revoke(aliases: readonly string[], expectedRevision: number): Promise<void>;
    openHostSettings?: () => void;
}
/** Provider used by the slot registration to resolve the current Session adapter. */
export interface SafeSshAuthorizationAdapterProvider {
    current(sessionId?: string): SafeSshAuthorizationAdapter;
}
/**
 * Build a safe adapter from the official Agent-scoped Client Context Remote.
 * @param agentCtx - Agent-scoped Context of the current Session generation.
 * @param remote - already-resolved namespace (tests and embedding integrations).
 * @returns an adapter that stays fail-closed until the binding is resolvable.
 */
export declare function createSshAuthorizationAdapter(agentCtx: AgentContext, remote?: SshBindingRemote): SafeSshAuthorizationAdapter;
/** Read-only inventory loader used when the Host binding adapter is unavailable. */
export type SshSelectorInventoryLoader = () => Promise<readonly SshSelectorHost[]>;
/** Props supplied by the official session-scoped input slot. */
export interface SshSessionSelectorProps {
    /** Safe adapter injected by the Host/client integration. */
    adapter: SafeSshAuthorizationAdapter;
    /** Composer lock state; does not affect authorization state. */
    locked?: boolean;
    /** Optional callback for the settings/manage entry. */
    onManageHosts?: () => void;
    /** Optional inventory fallback; authorization remains unavailable without a binding. */
    loadInventory?: SshSelectorInventoryLoader;
}
/** A fail-closed adapter used until the verified Host binding service is injected. */
export declare function createUnavailableSshAuthorizationAdapter(): SafeSshAuthorizationAdapter;
/** Provider that always returns the fail-closed adapter. */
export declare function createUnavailableSshAuthorizationAdapterProvider(): SafeSshAuthorizationAdapterProvider;
/**
 * Register this component through the official session-scoped input-left slot.
 * @param ctx - client root context (slots).
 * @param loadInventory - non-sensitive Host inventory loader; never authorization.
 * @param provider - verified adapter provider; defaults to the optional
 *   `sshAuthorization` service and stays fail-closed without one.
 * @param onManageHosts - opens the plugin's own host management surface (the
 *   panel's Hosts tab). Optional: without it the entry falls back to the
 *   adapter's settings hook, and a shell that exposes neither leaves the
 *   control inert.
 * @returns disposer releasing the slot registration.
 */
export declare function registerSshSessionSelector(ctx: ClientContext, loadInventory?: SshSelectorInventoryLoader, provider?: SafeSshAuthorizationAdapterProvider, onManageHosts?: () => void): () => void;
/** Visual state of one host row: confirmed set plus the two pending drafts. */
export type SshSelectorRowState = 'idle' | 'pending-grant' | 'granted' | 'pending-revoke';
/**
 * Derive the row state.
 *
 * Drafts never outrank the Host-confirmed set: a confirmed alias marked for
 * removal is still authorized until the Host confirms the revocation, so it
 * renders as `pending-revoke` rather than disappearing.
 */
export declare function rowStateOf(confirmed: boolean, draftAdd: boolean, draftRemoval: boolean): SshSelectorRowState;
/**
 * Conversation input-bar SSH selector.
 *
 * Draft additions are local to the open dialog. Confirmed removals are sent to
 * the safe adapter immediately, while new additions require the explicit
 * authorization button. Closing the dialog drops only unsubmitted additions.
 */
export declare function SshSessionSelector({ adapter, locked, onManageHosts, loadInventory }: SshSessionSelectorProps): import("react/jsx-runtime").JSX.Element;
/**
 * Test/helper projection for adapters that already expose the protocol's
 * public Host summary. It intentionally drops proxyCommand and all auth data.
 */
export declare function toSshSelectorHost(host: Pick<SshHostSummary, 'alias' | 'host' | 'port' | 'user' | 'environment' | 'tags'>): SshSelectorHost;
