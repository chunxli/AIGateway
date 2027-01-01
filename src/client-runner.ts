import { spawn } from 'node:child_process';

const excluded = ['powershell', 'read_powershell', 'stop_powershell', 'list_powershell', 'create', 'fetch_copilot_cli_documentation', 'skill', 'run_dynamic_workflow', 'dynamic_workflows_manage', 'sql', 'session_store_sql', 'read_agent', 'list_agents', 'write_agent', 'grep', 'glob', 'task'];
/** Arguments for one non-interactive Copilot CLI run: no custom instructions, MCPs, telemetry or extra tools. */
export function copilotArgs(model: string, tools: boolean, prompt: string, effort?: 'none' | 'low'): string[] {
  return [
    '--model', model, '--no-custom-instructions', '--disable-builtin-mcps', '--no-ask-user',
    '--no-auto-update', '--log-level', 'none', '--disable-client-telemetry', '--sync-session=off',
    '--stream', 'on', '--no-color', '--max-autopilot-continues', '0',
    '--excluded-tools', ...excluded,
    ...(tools ? ['--allow-tool', 'read', '--allow-tool', 'write'] : []),
    ...(effort ? ['--reasoning-effort', effort] : []), '-p', prompt,
  ];
}
/** `command`, `prefixArgs` and `timeoutMs` exist for tests; real runs use copilot.exe with a 90 s limit. */
export async function runCopilot(model: string, project: string, env: NodeJS.ProcessEnv, tools: boolean, prompt: string, effort?: 'none' | 'low',
  options: { command?: string; prefixArgs?: string[]; timeoutMs?: number } = {}): Promise<{ code: number | null; output: string }> {
  const child = spawn(options.command ?? 'copilot.exe', [...(options.prefixArgs ?? []), ...copilotArgs(model, tools, prompt, effort)],
    { cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => { output += s; });
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 90000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    return { code, output };
  } finally { clearTimeout(timer); }
}
