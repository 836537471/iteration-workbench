import { CodexReader } from '../lib/codex.mjs';

const reader = new CodexReader();
const threadId = process.argv[2] || '01a162bf-ed89-7981-a776-b883e2721b85';
try {
  await reader.connect();
  const loaded = await reader.request('thread/loaded/list');
  const { thread } = await reader.request('thread/read', { threadId, includeTurns: false });
  console.log(JSON.stringify({
    connected: true,
    thread: { id: thread.id, name: thread.name, cwd: thread.cwd, status: thread.status },
    loadedOnThisServer: loaded.data.includes(threadId),
    liveInterventionVerified: false,
  }, null, 2));
} catch (error) {
  console.log(JSON.stringify({ connected: false, error: error.message }, null, 2));
  process.exitCode = 1;
} finally {
  reader.close();
}
