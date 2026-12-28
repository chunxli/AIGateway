import { loadConfig } from './config.ts';
import { createGateway, devAuthenticator } from './gateway.ts';
import { migrate, openDatabase, SqlLedger } from './db/ledger.ts';
import { RealGuard } from './real-guard.ts';

const config = await loadConfig();
if (config.mode !== 'azure') throw new Error('Select an Azure local configuration explicitly');
const guard = await RealGuard.acquire();
const db = await openDatabase();
const app = createGateway({ config, guard, ledger: new SqlLedger(db), authenticator: devAuthenticator('acceptance-only-process-secret') });
try {
  await migrate(db);
  for (const model of config.models) {
    const response = await app.inject({ method: 'POST', url: `/v1/${model.protocol}`, headers: { authorization: 'Bearer acceptance-only-process-secret' }, payload: model.protocol === 'messages'
      ? { model: model.id, max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'Reply with the word ready.' }] }
      : { model: model.id, max_output_tokens: 64, stream: true, store: false, input: 'Reply with the word ready.' } });
    console.log(JSON.stringify({ model: model.id, status: response.statusCode, streamed: response.headers['content-type']?.includes('text/event-stream'), terminalObserved: /message_stop|response.completed/.test(response.body), requestId: response.headers['x-gateway-request-id'] }));
    if (response.statusCode === 401 || response.statusCode === 403) {
      const parsed: unknown = JSON.parse(response.body);
      const code = parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error && typeof parsed.error === 'object' && 'type' in parsed.error ? parsed.error.type : 'authentication_failed';
      console.log(JSON.stringify({ stopped: true, reason: code, remainingModelsNotAttempted: true }));
      process.exitCode = 2;
      break;
    }
  }
} finally {
  await app.close(); await db.close(); await guard.close();
}
