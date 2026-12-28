// 唯一被 PluginLoader 掃描的檔。用既有 API，不向核心加設定，也不讀取環境或檔案。
export default {
    id: 'composition', ancp: '1.0', version: '0.1.0',
    description: '選配的協作收件端點', capabilities: ['endpoints', 'status', 'services'],
    async setup(ctx) {
        if (ctx.config.UP70_DRY_RUN === '1') return;
        const inboxes = ctx.services.get('agentInboxes');
        if (!Array.isArray(inboxes) || !inboxes.length) throw new Error('缺少宿主提供的協作收件服務');
        const ports = [];
        // 先讓所有收件匣停止接件與派發，再一起等寫入完成，不能讓慢的端口卡住其他端口的中止。
        const stop = () => Promise.all(ports.map(port => port.close()));
        ctx.onTeardown(stop);
        ctx.onStopping(stop);
        for (const inbox of inboxes) {
            ports.push(await inbox.connect({ deferStart: true }));
        }
        ctx.registerEndpoint({
            id: 'inbox',
            async deliver(channelId, topicId, entries) {
                for (const entry of entries) {
                    await Promise.all(ports.map(port => port.receive(channelId, topicId, entry)));
                }
            }
        });
        ctx.provideStatus(() => ({ agents: ports.map(port => port.status()) }));
        // 任一收件匣或端點安裝失敗時，回滾前不能讓先接好的個體執行外部動作。
        for (const port of ports) port.start();
    }
};
