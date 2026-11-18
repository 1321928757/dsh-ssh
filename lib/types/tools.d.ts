/**
 * Agent tools: the DSH-native counterpart of ssh-skill's CLI. Every tool
 * talks to the same engine the web UI uses, so a host configured in the GUI
 * is immediately operable by any agent, and vice versa.
 */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { SshEngine } from './engine.ts';
import type { AgentLike, AuthorizationSnapshot } from './authorization.ts';
import type { SshAuthKind, SshHostSummary, TunnelInfo } from './protocol.ts';
/**
 * Authorization hooks captured by one Agent-scoped registration.  The exact
 * Agent and binding are revalidated at execution time; these hooks are never a
 * substitute for the DSH tool registry scope.
 */
export interface ScopedSshToolAuthorization {
    /** Exact Agent object captured when this scope was registered. */
    readonly agent: AgentLike;
    /** One-time binding generation for this Agent. */
    readonly bindingId: string;
    /** Epoch at which the scoped definitions were created. */
    readonly epoch: number;
    /** Aliases captured in the proposed scoped registration for schema projection. */
    readonly authorizedAliases?: readonly string[];
    /** Read the current state; implementations MUST return live state. */
    snapshot(): AuthorizationSnapshot;
    /** Revalidate exact execution Agent, binding generation and epoch. */
    assertAgent?(exec: Pick<ToolRunContext, 'agent'>, expectedEpoch?: number): void;
    /** Revalidate exact execution Agent, binding generation, epoch and alias. */
    assertAlias(exec: Pick<ToolRunContext, 'agent'>, alias: string): void;
    /** Convenience only; never the security boundary by itself. */
    isAliasAuthorized(alias: string): boolean;
    /** True only for a tunnel created by this exact binding. */
    ownsTunnel(tunnelId: string): boolean;
    /** Register a successfully-created tunnel as binding-owned. */
    registerTunnel(tunnel: TunnelInfo, dispose?: () => void | Promise<void>): void | Promise<void>;
    /** Roll back a registration if a later step fails. */
    unregisterTunnel?(tunnelId: string): void | Promise<void>;
}
/** Build the six definitions for an exact live Agent authorization scope. */
export declare function scopedSshTools(engine: SshEngine, auth: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition[];
/**
 * One host row for the agent surface. The ProxyCommand STRING is deliberately
 * projected to a boolean: the command may embed credentials for a bastion
 * client, and the model only needs to know that the host goes through one.
 */
export interface AgentHostRow {
    alias: string;
    host: string;
    port: number;
    user: string;
    auth: SshAuthKind;
    keyReady: boolean;
    proxyJump: string[];
    proxyCommandConfigured: boolean;
    description?: string;
    environment?: string;
    tags: string[];
    location?: string;
    createdAt: number;
    updatedAt: number;
}
/** Project one summary onto the agent-facing row shape. */
export declare function toAgentHostRow(host: SshHostSummary): AgentHostRow;
/** The host-list tool. */
export declare function sshListTool(engine: SshEngine, auth?: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition;
/** The command-execution tool. */
export declare function sshExecTool(engine: SshEngine, auth?: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition;
/** The upload tool. */
export declare function sshUploadTool(engine: SshEngine, auth?: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition;
/** The download tool. */
export declare function sshDownloadTool(engine: SshEngine, auth?: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition;
/** The tunnel tool. */
export declare function sshTunnelTool(engine: SshEngine, auth?: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition;
/** The cluster tool. */
export declare function sshClusterTool(engine: SshEngine, auth?: ScopedSshToolAuthorization): import("@deepseek-ai/dsh-tools").ToolDefinition;
