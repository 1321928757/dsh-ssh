/**
 * Trusted rc.2 Typert Remote bridge for the SSH session binding (Host half).
 *
 * The browser calls these methods only through an Agent-scoped Remote Context.
 * The `agent` argument is resolved by DSH's official `agent` lookup/context
 * adapter before the Host method runs, so the bridge never accepts a browser
 * supplied session id and never constructs an Agent from a string.
 *
 * The wire contract lives in ./binding-contract.ts so the client bundle can
 * mount `TYPERT_REMOTE` without pulling this Host service into the browser.
 */
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { HostBindingAdapter } from './binding.ts';
import type { SshBindingGrant, SshAuthorizationStatus } from './protocol.ts';
import { type SshBindingRemote } from './binding-contract.ts';
export { TYPERT_REMOTE, REMOTE_METHODS, REMOTE_NAMESPACE, REMOTE_PACKAGE, REMOTE_SERVICE } from './binding-contract.ts';
export type { SshBindingRemote } from './binding-contract.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        sshBindingRemote?: SshBindingRemote;
    }
}
/** Host-side Remote service. The bridge is only installed when HostBindingAdapter exists. */
export declare class SshBindingRemoteService extends TypertRemoteService {
    private readonly authorization;
    static inject: string[];
    constructor(ctx: Context, authorization: HostBindingAdapter);
    /**
     * Mint (or recover) the opaque capability for the Agent this invocation was
     * resolved to. Issuing is idempotent per exact Agent object, so opening the
     * selector repeatedly never accumulates bindings.
     */
    issue(agent: Agent): SshBindingGrant;
    status(agent: Agent): SshAuthorizationStatus;
    authorize(agent: Agent, aliases: readonly string[], revision: number): Promise<SshAuthorizationStatus>;
    revoke(agent: Agent, aliases: readonly string[] | undefined, revision: number): Promise<SshAuthorizationStatus>;
}
export declare function createSshBindingRemoteService(ctx: Context, authorization: HostBindingAdapter): SshBindingRemoteService;
