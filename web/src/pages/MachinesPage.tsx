import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Modal } from '../components/Modal';
import { MachineTagEditor, MachineTagList, MachineTagPreview } from '../components/MachineTags';
import type { Credential, Machine } from '../types';

interface FormState {
  id?: string;
  name: string;
  host: string;
  port: string;
  notes: string;
  tags: string[];
  credentialRoId: string;
  credentialRwId: string;
  credentialSshId: string;
}

const EMPTY: FormState = {
  name: '',
  host: '',
  port: '22',
  notes: '',
  tags: [],
  credentialRoId: '',
  credentialRwId: '',
  credentialSshId: '',
};

const MIN_TEST_INDICATOR_MS = 500;
const TEST_RESULT_DISPLAY_MS = 5_000;

type TestResult =
  | { status: 'testing' }
  | { status: 'success'; latencyMs: number; osPretty: string }
  | { status: 'failed'; elapsedMs: number; message: string };

interface ConnectionTest {
  scope: string;
  attempt: number;
  result: TestResult;
}

function connectionScope(machine: Machine, credentials: Credential[], mode: 'ro' | 'rw') {
  const credentialId = mode === 'ro' ? machine.credentialRoId : machine.credentialRwId;
  const credential = credentials.find((item) => item.id === credentialId);
  return JSON.stringify([machine.host, machine.port, credentialId, credential?.username, credential?.updatedAt]);
}

interface AccountCellProps {
  account?: string | null;
  mode: 'ro' | 'rw';
  result?: TestResult;
  onTest: () => void;
}

function AccountCell({ account, mode, result, onTest }: AccountCellProps) {
  if (!account) return <span className="muted">未配置</span>;
  const label = mode === 'ro' ? '只读' : '读写';
  const status = result?.status ?? 'idle';
  const description = result?.status === 'success'
    ? `连接成功（${result.latencyMs} ms）\n${result.osPretty || ''}\n点击重新测试`
    : result?.status === 'failed'
      ? `连接失败（${result.elapsedMs} ms）\n${result.message}\n点击重新测试`
      : result?.status === 'testing' ? '正在测试连接…' : '点击测试连接';
  const hint = `${label}账号 ${account}\n${description}`;
  return (
    <div className="machine-account">
      <span className={`badge ${mode === 'ro' ? 'ok-soft' : 'warn-soft'} machine-account-name`}
        title={account}>{account}</span>
      <span className="machine-test-target" title={hint}>
        <button type="button" className={`machine-account-test ${status}`} onClick={onTest}
          disabled={status === 'testing'} aria-busy={status === 'testing'} data-status={status}
          aria-label={hint} title={hint}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {status === 'success' ? (
              <path d="m5 12 4.5 4.5L19 7" />
            ) : status === 'failed' ? (
              <path d="m6 6 12 12M18 6 6 18" />
            ) : (
              <g className={status === 'testing' ? 'machine-test-spinner' : undefined}>
                <path d="M20 11a8 8 0 1 0-3 6.2" />
                <path d="M20 5v6h-6" />
              </g>
            )}
          </svg>
        </button>
      </span>
    </div>
  );
}

function MachineIdentity({ name, host }: { name: string; host: string }) {
  return (
    <dl className="machine-identity">
      <div><dt>机器名</dt><dd>{name}</dd></div>
      <div><dt>IP 地址</dt><dd className="mono">{host}</dd></div>
    </dl>
  );
}

export default function MachinesPage() {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [descriptionOnly, setDescriptionOnly] = useState(false);
  const [details, setDetails] = useState<Machine | null>(null);
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLowerCase();
  const visible = machines.filter((m) =>
    [m.name, m.host, ...(m.tags ?? [])].some((value) => value.toLowerCase().includes(query)),
  );
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [connectionTests, setConnectionTests] = useState<Record<string, ConnectionTest>>({});
  const testSequence = useRef(0);
  const resultTimers = useRef(new Map<string, number>());
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const timer of resultTimers.current.values()) window.clearTimeout(timer);
      resultTimers.current.clear();
    };
  }, []);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      const [machineList, credentialList] = await Promise.all([
        api<Machine[]>('/api/machines'),
        api<Credential[]>('/api/credentials'),
      ]);
      setMachines(machineList);
      setCredentials(credentialList);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  const openAdd = () => {
    setError('');
    setDescriptionOnly(false);
    setForm({ ...EMPTY });
  };
  const openEdit = (machine: Machine, description = false) => {
    setError('');
    setDescriptionOnly(description);
    setForm({
      id: machine.id,
      name: machine.name,
      host: machine.host,
      port: String(machine.port),
      notes: machine.notes || '',
      tags: machine.tags ?? [],
      credentialRoId: machine.credentialRoId || '',
      credentialRwId: machine.credentialRwId || '',
      credentialSshId: machine.credentialSshId || '',
    });
  };

  const save = async () => {
    if (!form) return;
    setSaving(true);
    setError('');
    try {
      const description = { tags: form.tags };
      const payload = descriptionOnly ? description : {
        ...description,
        notes: form.notes,
        name: form.name,
        host: form.host,
        port: Number(form.port),
        credentialRoId: form.credentialRoId || null,
        credentialRwId: form.credentialRwId || null,
        credentialSshId: form.credentialSshId || null,
      };
      if (form.id) {
        await api(`/api/machines/${form.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      } else {
        await api('/api/machines', { method: 'POST', body: JSON.stringify(payload) });
      }
      setForm(null);
      setNotice('已保存');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (machine: Machine) => {
    if (!window.confirm(`删除机器「${machine.name}」？历史对话将保留，仅可查看。`)) return;
    try {
      await api(`/api/machines/${machine.id}`, { method: 'DELETE' });
      setNotice('已删除');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const testResult = (machine: Machine, mode: 'ro' | 'rw') => {
    const test = connectionTests[`${machine.id}:${mode}`];
    return test?.scope === connectionScope(machine, credentials, mode) ? test.result : undefined;
  };

  const test = async (machine: Machine, mode: 'ro' | 'rw') => {
    const key = `${machine.id}:${mode}`;
    const scope = connectionScope(machine, credentials, mode);
    if (testResult(machine, mode)?.status === 'testing') return;
    const previousTimer = resultTimers.current.get(key);
    if (previousTimer !== undefined) window.clearTimeout(previousTimer);
    resultTimers.current.delete(key);
    const attempt = ++testSequence.current;
    const started = performance.now();
    setConnectionTests((current) => ({ ...current, [key]: { scope, attempt, result: { status: 'testing' } } }));

    // Measure the minimum feedback interval from the next render frame.
    // A timer fallback also completes tests while the window is in the background.
    const indicatorStarted = new Promise<number>((resolve) => {
      const fallback = window.setTimeout(() => {
        window.cancelAnimationFrame(frame);
        resolve(performance.now());
      }, 100);
      const frame = window.requestAnimationFrame(() => {
        window.clearTimeout(fallback);
        resolve(performance.now());
      });
    });

    const finish = async (result: TestResult) => {
      const since = await indicatorStarted;
      const remaining = MIN_TEST_INDICATOR_MS - (performance.now() - since);
      if (remaining > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, Math.ceil(remaining)));
      if (!mounted.current) return;

      setConnectionTests((current) => {
        if (current[key]?.attempt !== attempt) return current;
        return { ...current, [key]: { scope, attempt, result } };
      });
      const timer = window.setTimeout(() => {
        resultTimers.current.delete(key);
        setConnectionTests((current) => {
          if (current[key]?.attempt !== attempt || current[key]?.scope !== scope) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }, TEST_RESULT_DISPLAY_MS);
      resultTimers.current.set(key, timer);
    };

    try {
      const result = await api<{ osPretty: string; osFamily: string; latencyMs: number }>(`/api/machines/${machine.id}/test`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      await finish({ status: 'success', latencyMs: result.latencyMs, osPretty: result.osPretty });
      // The connection test also detects the OS. Refresh that cell without showing a page banner.
      if (!mounted.current) return;
      setMachines((current) => current.map((item) =>
        item.id === machine.id && connectionScope(item, credentials, mode) === scope
          ? { ...item, osPretty: result.osPretty, osFamily: result.osFamily }
          : item,
      ));
    } catch (err) {
      await finish({ status: 'failed', elapsedMs: Math.round(performance.now() - started),
        message: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>机器</h1>
          <p className="muted">每台机器可以绑定两个账号：只读账号和读写账号。</p>
        </div>
        <div className="row">
          <input type="search" aria-label="筛选机器" placeholder="搜索名称、地址或标签"
            value={filter} onChange={(event) => setFilter(event.target.value)} />
          <button className="btn primary" onClick={openAdd}>+ 添加机器</button>
        </div>
      </header>

      {error && !form ? (
        <div className="banner error">
          <span>{error}</span>
          <button className="icon-btn" onClick={() => setError('')}>
            ×
          </button>
        </div>
      ) : null}
      {notice ? <div className="banner ok">{notice}</div> : null}

      {machines.length === 0 ? (
        <div className="empty-state">
          <div className="empty-mark">▤</div>
          <h2>还没有机器</h2>
          <p className="muted">先添加一台服务器，再到「凭据」里创建登录账号。</p>
          <button className="btn primary" onClick={openAdd}>
            添加第一台机器
          </button>
        </div>
      ) : (
        <div className="table-card machine-table">
          <table>
            <colgroup>
              <col className="machine-col-name" />
              <col className="machine-col-ip" />
              <col className="machine-col-system" />
              <col className="machine-col-description" />
              <col className="machine-col-account" />
              <col className="machine-col-account" />
              <col className="machine-col-actions" />
            </colgroup>
            <thead>
              <tr>
                <th>主机名</th>
                <th>IP 地址</th>
                <th>系统</th>
                <th>机器描述</th>
                <th>只读账号</th>
                <th>读写账号</th>
                <th className="right">操作</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 && <tr><td colSpan={7} className="muted">没有匹配的机器</td></tr>}
              {visible.map((machine) => (
                <tr key={machine.id}>
                  <td>
                    <span className="strong machine-cell-text" title={machine.name}>{machine.name}</span>
                  </td>
                  <td>
                    <span className="mono machine-cell-text" title={machine.host}>{machine.host}</span>
                  </td>
                  <td>
                    <span className="badge neutral machine-cell-text" title={machine.osPretty || machine.osFamily || '未探测'}>
                      {machine.osPretty || machine.osFamily || '未探测'}
                    </span>
                  </td>
                  <td className="machine-description-cell">
                    <MachineTagPreview tags={machine.tags ?? []} onMore={() => setDetails(machine)}
                      onAdd={() => openEdit(machine, true)} />
                  </td>
                  <td>
                    <AccountCell account={machine.roAccount} mode="ro" result={testResult(machine, 'ro')}
                      onTest={() => void test(machine, 'ro')} />
                  </td>
                  <td>
                    <AccountCell account={machine.rwAccount} mode="rw" result={testResult(machine, 'rw')}
                      onTest={() => void test(machine, 'rw')} />
                  </td>
                  <td>
                    <div className="row actions">
                      <button className="btn ghost small" onClick={() => openEdit(machine)}>
                        编辑
                      </button>
                      <button className="btn danger small" onClick={() => remove(machine)}>
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {details && (
        <Modal title="机器描述" compact onClose={() => setDetails(null)}
          footer={<button className="btn primary" onClick={() => setDetails(null)}>关闭</button>}>
          <MachineIdentity name={details.name} host={details.host} />
          <MachineTagList tags={details.tags ?? []} />
        </Modal>
      )}

      {form ? (
        <Modal
          title={descriptionOnly ? '机器描述' : form.id ? '编辑机器' : '添加机器'}
          compact={descriptionOnly}
          onClose={() => setForm(null)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setForm(null)}>
                取消
              </button>
              <button className="btn primary" onClick={save} disabled={saving}>
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          }
        >
          {error && <div className="banner error">{error}</div>}
          {descriptionOnly && <MachineIdentity name={form.name} host={form.host} />}
          {!descriptionOnly && <div className="form-grid">
            <label className="field">
              <span>名称</span>
              <input
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="web-01"
              />
            </label>
            <label className="field">
              <span>主机地址</span>
              <input
                value={form.host}
                onChange={(event) => setForm({ ...form, host: event.target.value })}
                placeholder="192.168.1.10 或 example.com"
              />
            </label>
            <label className="field">
              <span>端口</span>
              <input
                value={form.port}
                onChange={(event) => setForm({ ...form, port: event.target.value })}
                placeholder="22"
              />
            </label>
            <label className="field">
              <span>只读账号</span>
              <select
                value={form.credentialRoId}
                onChange={(event) => setForm({ ...form, credentialRoId: event.target.value })}
              >
                <option value="">不配置（只读模式将不可用）</option>
                {credentials.map((credential) => (
                  <option key={credential.id} value={credential.id}>
                    {credential.username}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>读写账号</span>
              <select
                value={form.credentialRwId}
                onChange={(event) => setForm({ ...form, credentialRwId: event.target.value })}
              >
                <option value="">不配置（读写模式将不可用）</option>
                {credentials.map((credential) => (
                  <option key={credential.id} value={credential.id}>
                    {credential.username}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>SSH 连接账号</span>
              <select value={form.credentialSshId}
                onChange={(event) => setForm({ ...form, credentialSshId: event.target.value })}>
                <option value="">暂不配置</option>
                {credentials.map((credential) => (
                  <option key={credential.id} value={credential.id}>
                    {credential.username} · {credential.name}
                  </option>
                ))}
              </select>
            </label>
          </div>}
          <MachineTagEditor tags={form.tags} disabled={saving}
            onChange={(tags) => setForm({ ...form, tags })} />
          {!descriptionOnly && <div className="tag-editor">
            <p className="muted small-text">标签会随对话发送给模型，请勿填写密码或密钥。</p>
            <label className="field">
              <span>备注（仅本地保存）</span>
              <input
                value={form.notes}
                onChange={(event) => setForm({ ...form, notes: event.target.value })}
                placeholder="可选，例如：生产环境 / 测试机"
              />
            </label>
          </div>}
          {!descriptionOnly && <p className="hint-box">
            建议在被管机器上单独创建一个无 sudo 的 <code>ai_ro</code> 账号作为只读账号，读写账号使用你自己的运维账号。
          </p>}
        </Modal>
      ) : null}
    </div>
  );
}
