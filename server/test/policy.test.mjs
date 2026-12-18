import assert from 'node:assert/strict';
import { evaluateReadOnly, evaluateReadWrite } from '../dist/ssh/policy.js';

const cases = [
  // --- read-only allow ---
  ['ro', 'uptime', 'allow'],
  ['ro', 'systemctl status nginx --no-pager -l', 'allow'],
  ['ro', 'journalctl -u nginx -n 80 --no-pager', 'allow'],
  ['ro', "ss -lntp | grep -E ':(80|443)'", 'allow'],
  ['ro', 'df -h', 'allow'],
  ['ro', 'cat /etc/os-release', 'allow'],
  ['ro', 'docker ps -a', 'allow'],
  ['ro', 'nginx -t', 'allow'],
  // --- read-only deny ---
  ['ro', 'rm -rf /tmp/x', 'deny'],
  ['ro', 'sudo systemctl restart nginx', 'deny'],
  ['ro', 'echo x > /tmp/f', 'deny'],
  ['ro', 'cat /etc/passwd; id', 'deny'],
  ['ro', 'find / -name "*.log" -delete', 'deny'],
  ['ro', 'crontab -e', 'deny'],
  ['ro', 'top', 'deny'],
  ['ro', 'tail -f /var/log/syslog', 'deny'],
  ['ro', 'python3 -c "print(1)"', 'deny'],
  // --- read-write ---
  ['rw', 'uptime', 'allow'],
  ['rw', 'systemctl status nginx', 'allow'],
  ['rw', 'rm -rf /tmp/mock-test', 'approve'],
  ['rw', 'sudo systemctl restart nginx', 'approve'],
  ['rw', 'crontab -l', 'allow'],
  ['rw', 'apt-get install -y nginx', 'approve'],
  ['rw', 'sudo -n kubectl --kubeconfig=/etc/kubernetes/admin.conf get pods -n dify -o wide', 'allow'],
  ['rw', "sudo -n kubectl --kubeconfig=/etc/kubernetes/admin.conf get pods -n dify -o wide | grep -Ev 'Running|Completed'", 'allow'],
  ['rw', 'df -h /var; echo ---; df -i /var', 'allow'],
  ['rw', 'sudo -n cat /etc/hostname 2>&1', 'allow'],
  ['rw', 'kubectl get pods -n dify 2>&1 | head', 'allow'],
  ['rw', 'sudo -n true 2>&1 | head -3', 'allow'],
  ['rw', 'echo hi > /tmp/x', 'allow'],
  ['rw', 'echo hi > /etc/x', 'approve'],
  ['rw', 'crictl pull langgenius/dify-ee-gateway:3.14.0', 'approve'],
  ['rw', 'kubectl apply -f /tmp/x.yaml', 'approve'],
  ['rw', "sudo -n sh -c 'rm -rf /tmp/x'", 'approve'],
  ['rw', 'for h in a b; do echo $h; done', 'allow'],
  // --- read-write catastrophic / interactive ---
  ['rw', 'rm -rf /', 'deny'],
  ['rw', 'mkfs.ext4 /dev/sda1', 'deny'],
  ['rw', 'shutdown -h now', 'deny'],
  ['rw', 'dd if=/dev/zero of=/dev/sda', 'deny'],
  ['rw', 'crontab -e', 'deny'],
  ['rw', 'vim /etc/nginx/nginx.conf', 'deny'],
  ['rw', 'tail -f /var/log/syslog', 'deny'],
  ['rw', 'top', 'deny'],
  ['ro', 'sudo -n kubectl get pods -n dify', 'deny'],
];

let passed = 0;
for (const [mode, command, expected] of cases) {
  const decision = mode === 'ro' ? evaluateReadOnly(command) : evaluateReadWrite(command);
  try {
    assert.equal(decision.action, expected, `${mode} ${command} -> ${decision.action} (${decision.reason})`);
    passed += 1;
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}

console.log(`policy tests: ${passed}/${cases.length} passed`);
