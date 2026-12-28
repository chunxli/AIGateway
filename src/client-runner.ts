import { spawn } from 'node:child_process';

const excluded = ['powershell', 'read_powershell', 'stop_powershell', 'list_powershell', 'create', 'fetch_copilot_cli_documentation', 'skill', 'run_dynamic_workflow', 'dynamic_workflows_manage', 'sql', 'session_store_sql', 'read_agent', 'list_agents', 'write_agent', 'grep', 'glob', 'task'];
export async function runCopilot(model: string, project: string, env: NodeJS.ProcessEnv, tools: boolean, prompt: string, effort?: 'none' | 'low'): Promise<{ code: number | null; output: string }> {
  const child = spawn('copilot.exe', [
    '--model', model, '--no-custom-instructions', '--disable-builtin-mcps', '--no-ask-user',
    '--no-auto-update', '--log-level', 'none', '--disable-client-telemetry', '--sync-session=off',
    '--stream', 'on', '--no-color', '--max-autopilot-continues', '0',
    '--excluded-tools', ...excluded,
    ...(tools ? ['--allow-tool', 'read', '--allow-tool', 'write'] : []),
    ...(effort ? ['--reasoning-effort', effort] : []), '-p', prompt,
  ], { cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => { output += s; });
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 90000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    return { code, output };
  } finally { clearTimeout(timer); }
}
