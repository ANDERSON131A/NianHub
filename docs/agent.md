# Agent API：1.3.0

`plugins.d/agent.mjs` 保留原先由 `AGENT_OWNER_IDS` 授權的話題端點及停機流程。嵌入式宿主可從公開入口建立自己的任務執行器：

```js
import { createAgentRuntime, scriptAdapter } from 'up70';
const runtime = createAgentRuntime({}, {
    adapter: scriptAdapter('bot'),
    authorize: trigger => trigger.authorId === '1',
    limits: { maxSteps: 3, maxCallsPerHour: 20, deadlineMs: 5000 }
});
const result = await runtime.run({ id: 'task-1', scope: { channelId: '10' },
    trigger: { authorId: '1' }, prompt: '#echo hello' });
runtime.stop();
```

每個授權及額度範圍共用一個實例。工具以 `name`、`risk`、`schema`、`run` 宣告；寫入必須通過 `canWrite`，工具需尊重 `task.signal`。`status()` 只輸出計數。`onOutcome(task, summary)` 的 summary 不含文字內容；宿主決定持久化方式與回覆目的地。`memory` 可選，提供 `recall` 和 `record`。停止後拒絕新任務。
