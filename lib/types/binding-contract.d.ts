/**
 * Browser-safe half of the Agent-scoped Remote binding contract.
 *
 * This module carries only data and types: it is imported by the client bundle
 * (which mounts `TYPERT_REMOTE`) and by the Host service module, and it must not
 * pull the Host service base or any other runtime dependency into the browser.
 *
 * The wire identity of the subject is never sent by the caller: DSH's official
 * `agent` Context adapter substitutes it, so a browser cannot name another
 * live Session.
 */
import type { TypertContext, TypertRemoteContribution, RemoteResult } from '@deepseek-ai/dsh-typert-protocol';
import type { SshBindingGrant, SshAuthorizationStatus } from './protocol.ts';
/** npm package that owns these Remote methods. */
export declare const REMOTE_PACKAGE = "@dsh-session-ssh/ssh";
/** Wire namespace and Cordis service key of the binding bridge. */
export declare const REMOTE_NAMESPACE = "sshBinding";
export declare const REMOTE_SERVICE = "sshBindingRemote";
/** Methods this package exports; the client namespace mirrors them one-to-one. */
export declare const REMOTE_METHODS: readonly ["issue", "status", "authorize", "revoke"];
/** The Client namespace the mounted contribution installs on an Agent scope. */
export interface SshBindingRemote {
    issue(): Promise<RemoteResult<SshBindingGrant>>;
    status(): Promise<RemoteResult<SshAuthorizationStatus>>;
    authorize(aliases: readonly string[], revision: number): Promise<RemoteResult<SshAuthorizationStatus>>;
    revoke(aliases: readonly string[] | undefined, revision: number): Promise<RemoteResult<SshAuthorizationStatus>>;
}
/**
 * Hand-written equivalent of the artifact the official Typert generator emits
 * for this package (the standalone repository has no generator step).
 */
export declare const TYPERT_REMOTE: TypertRemoteContribution;
export default TYPERT_REMOTE;
declare module '@deepseek-ai/dsh-typert-protocol' {
    interface TypertContextMap {
        agent: TypertContext<import('@deepseek-ai/dsh-session/types').SessionId>;
    }
    interface TypertRemoteScopeMap {
        'agent:sshBinding/issue': () => Promise<RemoteResult<SshBindingGrant>>;
        'agent:sshBinding/status': () => Promise<RemoteResult<SshAuthorizationStatus>>;
        'agent:sshBinding/authorize': (aliases: readonly string[], revision: number) => Promise<RemoteResult<SshAuthorizationStatus>>;
        'agent:sshBinding/revoke': (aliases: readonly string[] | undefined, revision: number) => Promise<RemoteResult<SshAuthorizationStatus>>;
    }
    interface TypertRemoteNamespace$73736842696e64696e67 extends SshBindingRemote {
    }
    interface TypertRemoteNamespaceMap {
        sshBinding: TypertRemoteNamespace$73736842696e64696e67;
    }
}
