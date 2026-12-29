import { createEndpointRuntime, readConfig } from './agent/Runtime.js';
export { readConfig, mentionPattern, parseTrigger, repliesToAgent, controlVerb, validateArgs, splitText, scriptAdapter } from './agent/Runtime.js';

export default {
    id: 'agent',
    ancp: '1.0',
    version: '0.1.0',
    description: '第一方插件:以端點參與話題的助手(被點名才回;預設停用)',
    capabilities: ['endpoints', 'gates', 'reply', 'topics'],
    async setup(ctx) {
        let cfg;
        try { cfg = readConfig(ctx.config); } catch (error) { ctx.log(error.message, 'error'); return; }
        if (cfg.enabled) await createEndpointRuntime(ctx, cfg).start();
    }
};
