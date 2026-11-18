/**
 * dsh-ssh — host half. Mounts the SSH engine (persistent ssh2 connection
 * pool, exec / PTY shell / SFTP / tunnels / cluster), the /api/dsh-ssh route
 * family plus the terminal WebSocket upgrade, the agent tools (ssh_list,
 * ssh_exec, ssh_upload, ssh_download, ssh_tunnel, ssh_cluster), and a
 * system-prompt announcement. The browser half (./client) renders the host
 * manager and web terminal. Everything rides official NPM SDK packages —
 * no dsh source changes.
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
/** Stable cordis plugin name. */
export declare const name = "dsh-session-ssh";
/**
 * Services required before the SSH surfaces can mount. `typert` is deliberately
 * absent: constructing the binding service needs only the Cordis service
 * registry, so a host without the Typert Gateway still gets host management,
 * the panel and the routes — the selector simply stays fail-closed.
 */
export declare const inject: string[];
declare module '@deepseek-ai/cordis' {
    interface Events {
        /**
         * Volatile config values were committed into the running instance without a
         * remount (cordis-plugin-loader); dispatched to the owning fiber only.
         * @param paths - the changed config paths, as key arrays.
         * @mode emit
         */
        'loader/volatile-update'(paths: readonly (readonly string[])[]): void;
    }
}
/** Plugin config as a profile patch declares it, before schema resolution. */
export interface Config {
    /**
     * When true, a system-prompt section announces the SSH plugin to every agent
     * (tools + host store). Off by default to keep prompts clean.
     */
    announceToAgent?: boolean;
    /** Master switch for the plugin (routes, tools, prompt section). */
    enabled?: boolean;
    /**
     * xterm `fontFamily` for the web terminal (issue #577). Empty (default)
     * defers to the CSS chain: `--dsh-ssh-terminal-font`, then the official
     * `--ds-font-family-code` token, then the built-in monospace stack. Set a
     * Nerd Font stack here to render powerline/Nerd glyphs.
     */
    terminalFontFamily?: string;
}
/** The stable reference a `volatile()` config field resolves to; its owner updates it in place. */
interface ConfigRef<T> {
    /** @returns the field's current value. */
    get(): T;
}
/** One resolved config field: a live reference, or a plain value from a hand-built context. */
type ConfigField<T> = ConfigRef<T> | T;
/** The config the Host hands to {@link apply} — the runtime face of {@link Config}. */
export interface ResolvedConfig {
    announceToAgent?: ConfigField<boolean>;
    enabled?: ConfigField<boolean>;
    terminalFontFamily?: ConfigField<string>;
}
/**
 * Plugin config schema. Under the 0.1.7 settings model this schema IS the
 * entry's settings page: the Host derives one form per profile entry from it
 * and serves it through the shared configuration forms. Every field is
 * `volatile()`, which is what puts it on that page and what lets an edit reach
 * a running instance without a remount: the loader commits the new value into
 * the field's reference and announces `loader/volatile-update` on this fiber.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    announceToAgent: z<boolean, boolean, "volatile-defined">;
    enabled: z<boolean, boolean, "volatile-defined">;
    terminalFontFamily: z<string, string, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    announceToAgent: z<boolean, boolean, "volatile-defined">;
    enabled: z<boolean, boolean, "volatile-defined">;
    terminalFontFamily: z<string, string, "volatile-defined">;
}>>, "plain">;
/** Model-facing announcement: plugin presence, capabilities, and limits. */
export declare const SSH_GUIDANCE = "dsh-session-ssh\uFF1A\u4FA7\u8FB9\u680F\u300CSSH\u300D\u5165\u53E3\uFF1BHost \u8BBE\u7F6E\u4E0E\u5F53\u524D\u4F1A\u8BDD\u6388\u6743\u5206\u79BB\u3002\u7528\u6237\u5FC5\u987B\u5728\u5F53\u524D\u4F1A\u8BDD\u7684 SSH \u8F93\u5165\u680F\u9009\u62E9\u5668\u6216 SSH \u9762\u677F\u4E2D\u660E\u786E\u6388\u6743\u4E00\u4E2A\u6216\u591A\u4E2A Host\uFF0CSSH \u5DE5\u5177\u53EA\u5728\u8BE5 live Agent scope \u52A8\u6001\u53EF\u89C1\uFF1B\u6CA1\u6709\u53EF\u4FE1\u7ED1\u5B9A\u65F6\u6388\u6743 fail-closed\u3002\u80FD\u529B\uFF1A\u4E3B\u673A\u914D\u7F6E\u5B58 $DSH_HOME/dsh-ssh.json\uFF08\u9ED8\u8BA4 ~/.dsh\uFF09\uFF08\u53EF\u4ECE ~/.ssh/config \u5BFC\u5165\uFF09\uFF1B\u6301\u4E45\u8FDE\u63A5\u6C60\u590D\u7528\u957F\u8FDE\u63A5\uFF08\u7A7A\u95F2 30 \u5206\u949F\u81EA\u52A8\u65AD\u5F00\uFF09\uFF1Bssh_list \u5217\u51FA\u5DF2\u6388\u6743\u4E3B\u673A\u3001ssh_exec \u6267\u884C\u8FDC\u7A0B\u547D\u4EE4\u3001ssh_upload/ssh_download \u4F20\u8F93\u6587\u4EF6\u3001ssh_tunnel \u672C\u5730\u7AEF\u53E3\u8F6C\u53D1\u3001ssh_cluster \u6309 aliases/environment/tags \u81F3\u5C11\u4E00\u79CD\u975E\u7A7A selector \u7B5B\u9009\u540E\u96C6\u7FA4\u5E76\u53D1\u6267\u884C\uFF1B\u652F\u6301\u5BC6\u94A5/\u5BC6\u7801/ssh-agent \u8BA4\u8BC1\u3001passphrase \u5BC6\u94A5\u3001ProxyJump \u4E0E ProxyCommand\u3002\u9650\u5236\uFF1A\u5BC6\u7801\u4EE5\u660E\u6587\u5B58\u5728\u7528\u6237\u4E3B\u76EE\u5F55\u79C1\u6709\u6587\u4EF6\uFF08\u6743\u9650 0600\uFF09\uFF1B\u547D\u4EE4\u8F93\u51FA\u539F\u6837\u8FD4\u56DE\u3001\u53EF\u80FD\u542B\u654F\u611F\u4FE1\u606F\uFF1B\u65AD\u7EBF\u91CD\u8FDE\u53EF\u80FD\u91CD\u653E\u975E\u5E42\u7B49\u547D\u4EE4\uFF1B\u4F20\u8F93/\u6267\u884C\u6D88\u8017\u771F\u5B9E\u8FDC\u7A0B\u8D44\u6E90\uFF0C\u5148\u786E\u8BA4\u518D\u64CD\u4F5C\u3002\u8DEF\u5F84\u533A\u5206\uFF1A\u672C\u673A\uFF08dsh host\uFF09\u4E0A\u7684\u6587\u4EF6\u4E0E\u547D\u4EE4\u4E00\u5F8B\u7528\u672C\u5730\u5DE5\u5177\uFF08read / write / edit / bash\uFF09\uFF0Cssh_* \u5DE5\u5177\u53EA\u9488\u5BF9\u8FDC\u7A0B\u4E3B\u673A\u4E0A\u7684\u8DEF\u5F84\uFF1B\u672C\u63D2\u4EF6\u4E0D\u7ED5\u8FC7 DSH Approval/Auto Review\u3002";
/**
 * Mount the SSH engine, routes, tools, and announcement.
 * @param ctx - host plugin context carrying webServer/tools/systemPrompt.
 * @param config - resolved plugin config (schema defaults applied by the loader).
 */
export declare const apply: typeof applyImpl;
declare function applyImpl(ctx: Context, config?: ResolvedConfig): void;
export {};
