// Both scripts run with the controller's Python and Ansible installation.
export const callback = String.raw`
import json
import os
from ansible.plugins.callback import CallbackBase

class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = 'aggregate'
    CALLBACK_NAME = 'platform_status'
    CALLBACK_NEEDS_ENABLED = True

    def __init__(self):
        super().__init__()
        self.state = {}
        self.output = os.environ['SSH_AI_JOB'] + '/progress.json'

    def save(self):
        with open(self.output + '.tmp', 'w') as stream:
            json.dump(self.state, stream, default=str)
        os.replace(self.output + '.tmp', self.output)

    def update(self, host, task, status, result=None):
        item = self.state.setdefault(host.get_name(), {})
        item.update(status=status, task=task.get_name(), location=task.get_path())
        if result is not None:
            hidden = result.get('_ansible_no_log') or task.no_log
            if status in ('failed', 'unreachable'):
                item['failure'] = dict(task=item['task'], location=item['location'])
                if hidden:
                    item['failure']['msg'] = 'no_log'
                else:
                    for key in ('msg', 'stdout', 'stderr', 'rc'):
                        if key in result:
                            item['failure'][key] = str(result[key])[:2048]
            if not hidden and task.action.split('.')[-1] == 'fetch' and result.get('dest'):
                with open(os.environ['SSH_AI_JOB'] + '/fetched', 'a') as dest:
                    dest.write(json.dumps(result['dest']) + '\n')
        self.save()

    def v2_runner_on_start(self, host, task):
        self.update(host, task, 'running')

    def v2_runner_on_ok(self, result):
        self.update(result._host, result._task, 'ok', result._result)

    def v2_runner_on_skipped(self, result):
        self.update(result._host, result._task, 'skipped')

    def v2_runner_on_failed(self, result, ignore_errors=False):
        self.update(result._host, result._task, 'ignored' if ignore_errors else 'failed', result._result)

    def v2_runner_on_unreachable(self, result):
        self.update(result._host, result._task, 'unreachable', result._result)

    def v2_playbook_on_stats(self, stats):
        for host in stats.processed:
            summary = stats.summarize(host)
            item = self.state.setdefault(host, {})
            item['summary'] = summary
            if summary['unreachable']:
                item['status'] = 'unreachable'
            elif summary['failures']:
                item['status'] = 'failed'
            elif summary['ok']:
                item['status'] = 'ok'
            else:
                item['status'] = 'skipped'
        self.save()
`;

export const worker = String.raw`
import base64
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import traceback

root = Path.cwd()
work = root / 'work'
artifacts = root / 'artifacts'
os.umask(0o077)

def finish(code):
    for name in ['request.json', 'inventory.yml']:
        (root / name).unlink(missing_ok=True)
    shutil.rmtree(work, ignore_errors=True)
    (root / 'done.tmp').write_text(json.dumps(dict(code=code, ended=int(time.time()*1000))))
    os.replace(root / 'done.tmp', root / 'done.json')

def collect():
    # A playbook can write directly to ssh_ai_artifacts or fetch into its project.
    if (root / 'fetched').exists():
        for line in (root / 'fetched').read_text().splitlines():
            source = Path(json.loads(line))
            if not source.is_absolute():
                source = work / source
            source = source.resolve()
            if work in source.parents and source.is_file():
                target = artifacts / 'fetch' / source.relative_to(work)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
    files = []
    for file in artifacts.rglob('*'):
        if file.is_file() and artifacts in file.resolve().parents and not file.is_symlink():
            files.append(dict(name=str(file.relative_to(artifacts)), size=file.stat().st_size))
    (root / 'artifacts.json').write_text(json.dumps(files))

def run():
    request = json.loads((root / 'request.json').read_text())
    work.mkdir()
    artifacts.mkdir()
    for name, content in request['files'].items():
        file = work / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(base64.b64decode(content))
    inventory = root / 'inventory.yml'
    inventory.write_text(json.dumps(request['inventory']))
    (root / 'request.json').unlink()
    env = dict(os.environ, SSH_AI_JOB=str(root), ANSIBLE_NOCOLOR='1',
               ANSIBLE_CALLBACK_PLUGINS=str(root / 'callbacks'),
               ANSIBLE_CALLBACKS_ENABLED='platform_status', ANSIBLE_STDOUT_CALLBACK='default',
               ANSIBLE_CONFIG='/etc/ansible/ansible.cfg', PYTHONUNBUFFERED='1')
    command = ['ansible-playbook', '-i', str(inventory), '--limit', 'targets',
               '-e', json.dumps(dict(ssh_ai_artifacts=str(artifacts))),
               str(work / request['entry'])]
    if request['mode'] == 'check':
        command.append('--check')
    if request['mode'] == 'syntax':
        command.append('--syntax-check')
    code = subprocess.call(command, cwd=work, env=env)
    collect()
    return code

if sys.argv[1] == 'launch':
    # Keep the lock across the SSH disconnect. A duplicate launch cannot rerun the job.
    lock = open('../active.lock', 'a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    with open('started', 'x') as marker, open('output.log', 'ab') as log:
        process = subprocess.Popen([sys.executable, '-I', __file__, 'run'], stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=log, pass_fds=(lock.fileno(),), start_new_session=True)
        marker.write(str(process.pid))
else:
    code = 1
    try:
        code = run()
    except Exception:
        traceback.print_exc()
    finally:
        finish(code)
`;
