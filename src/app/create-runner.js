import { TASK } from './task.js';
import { WorkflowEngine } from '../workflow/engine.js';
import { createGeminiProviders } from '../adapters/models/gemini/providers.js';
import { createRoutingPolicy } from '../policy/routing.js';
import { createZhixueAdapter } from '../adapters/sites/zhixue/adapter.js';
import { createJournal } from '../persistence/journal.js';

// Production assembly. Alternate implementations use the same contracts as the engine.
export function createGradingRunner({
  task = TASK,
  connection,
  storage,
  loadCredential,
  resolveBackend,
  resolveTask,
  onLockChange,
  emit,
  providers = createGeminiProviders({ task }),
  site = createZhixueAdapter({ connection }),
  journal = createJournal(storage),
  policy = createRoutingPolicy(task),
}) {
  return new WorkflowEngine({
    task,
    providers,
    site,
    journal,
    policy,
    loadCredential,
    resolveBackend,
    resolveTask,
    onLockChange,
    emit,
    providerId: 'ai_studio',
  });
}
