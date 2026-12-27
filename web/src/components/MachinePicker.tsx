import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Machine } from '../types';
import { machineLabel } from '../machineLabel';
import { Modal } from './Modal';

interface Props {
  ansible?: boolean;
  selected: string[];
  creating: boolean;
  requireSelection: boolean;
  onSave: (ids: string[], machines: Machine[]) => Promise<void>;
  onClose: () => void;
  onManage: () => void;
}

export function MachinePicker({ ansible, selected, creating, requireSelection, onSave, onClose, onManage }: Props) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [ids, setIds] = useState<string[]>(selected);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadFailed(false);
    setError('');
    api<Machine[]>('/api/machines', { signal: controller.signal })
      .then((list) => {
        if (controller.signal.aborted) return;
        setMachines(list);
        setIds((current) => current.filter((id) => list.some((m) => m.id === id)));
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoadFailed(true);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [retry]);

  const blocked = saving || loading || loadFailed;
  const visible = machines.filter((m) =>
    [m.name, m.host, ...(m.tags ?? [])].some((v) => v.toLowerCase().includes(query.trim().toLowerCase())),
  );

  function unavailable(m: Machine) {
    return ansible && /^(?:localhost(?:\.|$)|127\.|0\.|::|0:0:0:0:0:0:0:)/i.test(m.host);
  }

  async function save() {
    if (blocked || (requireSelection && !ids.length)) return;
    setSaving(true);
    setError('');
    try {
      await onSave(ids, machines);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <Modal title={ansible ? '新建任务 · 选择机器' : creating ? "新对话 · 选择机器" : "增减本对话的机器"} onClose={() => !saving && onClose()}
      footer={<>
        <span className="muted">已选 {ids.length} 台</span>
        <div className="spacer" />
        <button className="btn ghost" disabled={saving} onClick={onClose}>取消</button>
        <button className="btn primary" disabled={blocked || (requireSelection && !ids.length)} onClick={save}>
          {ansible ? '下一步' : creating ? '开始对话' : '确定'}
        </button>
      </>}>
      {error && <div className="banner error">{error}</div>}
      <div className="row">
        <input type="search" placeholder="搜索名称、地址或标签" value={query}
          aria-label="搜索机器" disabled={blocked} onChange={(e) => setQuery(e.target.value)} />
        <button className="btn small ghost" disabled={blocked}
          onClick={() => setIds([...new Set([...ids, ...visible.filter(m => !unavailable(m)).map((m) => m.id)])])}>全选当前列表</button>
        <button className="btn small ghost" disabled={blocked} onClick={() => setIds([])}>清空选择</button>
      </div>
      <div className="machine-options">
        {loading ? <p className="muted">正在加载机器…</p> : loadFailed ? (
          <button className="btn ghost" onClick={() => setRetry((n) => n + 1)}>重新加载</button>
        ) : machines.length === 0 ? (
          <div className="row">
            <span className="muted">还没有机器。</span>
            <button className="btn primary small" onClick={onManage}>添加机器</button>
          </div>
        ) : !visible.length ? <p className="muted">没有匹配的机器</p> : null}
        {visible.map((m) => (
          <label className="check" key={m.id}>
            <input type="checkbox" checked={ids.includes(m.id)} disabled={blocked || unavailable(m)}
              onChange={(e) => setIds(e.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id))} />
            <span>
              <strong>{machineLabel(m.name, m.host)}</strong>
              {ansible ? <small>{unavailable(m) ? '回环地址，请改用管理节点可访问的地址' : '端口 ' + m.port}</small> :
                <small>端口 {m.port}　只读 {m.roAccount || '未配置'}　读写 {m.rwAccount || '未配置'}</small>}
              {m.tags?.length ? <small>{m.tags.join(' · ')}</small> : null}
            </span>
          </label>
        ))}
      </div>
      <p className="muted small-text">
        {ansible ? '本次任务将使用所选机器生成临时 Inventory。' : creating ? '至少选择一台机器才能开始对话。' : '只影响当前对话。更换机器后回到只读模式，历史消息保留。'}
      </p>
    </Modal>
  );
}
