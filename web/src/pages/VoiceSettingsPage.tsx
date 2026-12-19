import { useEffect, useState } from 'react';
import { api } from '../api';
import { VoiceButton, VoiceFeedback } from '../voice/VoiceControl';
import { useVoiceInput, type VoiceEngine } from '../voice/useVoiceInput';

interface VoiceSettings {
  engine: VoiceEngine;
  modelDir: string;
  baseUrl: string;
  model: string;
  resolvedModelDir: string;
  defaultModelDir: string;
  localReady: boolean;
  defaultReady: boolean;
  apiKeySet: boolean;
}

export default function VoiceSettingsPage() {
  const [saved, setSaved] = useState<VoiceSettings | null>(null);
  const [form, setForm] = useState<VoiceSettings | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [working, setWorking] = useState<'save' | 'download' | 'delete' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [test, setTest] = useState('');
  const voice = useVoiceInput();

  function apply(value: VoiceSettings) { setSaved(value); setForm(value); }

  useEffect(() => {
    void api<VoiceSettings>('/api/voice/settings').then(apply).catch((reason) => setError(String(reason.message || reason)));
  }, []);

  const changed = !!(form && saved && (
    form.engine !== saved.engine || form.modelDir !== saved.modelDir || form.baseUrl !== saved.baseUrl ||
    form.model !== saved.model || apiKey || clearApiKey
  ));

  async function save() {
    if (!form) return;
    setWorking('save');
    setError('');
    setNotice('');
    try {
      const value = await api<VoiceSettings>('/api/voice/settings', {
        method: 'PUT',
        body: JSON.stringify({
          engine: form.engine, modelDir: form.modelDir, baseUrl: form.baseUrl, model: form.model,
          apiKey: apiKey.trim() || undefined, clearApiKey,
        }),
      });
      apply(value);
      setApiKey('');
      setClearApiKey(false);
      setNotice('语音设置已保存');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setWorking(null); }
  }

  async function manageModel(action: 'download' | 'delete') {
    if (action === 'delete' && !window.confirm('删除默认本地语音模型？之后仍可重新下载。')) return;
    setWorking(action);
    setError('');
    setNotice('');
    try {
      const value = await api<VoiceSettings>('/api/voice/models/default' + (action === 'download' ? '/download' : ''), {
        method: action === 'download' ? 'POST' : 'DELETE',
      });
      setSaved(value);
      setForm((current) => current && { ...current, localReady: value.localReady, defaultReady: value.defaultReady });
      setNotice(action === 'download' ? '默认模型已下载并校验完成' : '默认模型已删除');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setWorking(null); }
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>语音设置</h1>
          <p className="muted">配置语音输入的识别引擎与模型。</p>
        </div>
        <button className="btn primary" onClick={() => void save()} disabled={!changed || !!working || voice.active}>
          {working === 'save' ? '保存中…' : '保存设置'}
        </button>
      </header>
      {error && <div className="banner error" role="alert">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}
      {form && (
        <>
          <section className="provider-card voice-settings-card">
            <h3>识别引擎</h3>
            <fieldset disabled={!!working || voice.active} className="voice-settings-fields">
              <label className="field">
                <span>语音引擎</span>
                <select value={form.engine} onChange={(event) => setForm({ ...form, engine: event.target.value as VoiceEngine })}>
                  <option value="sherpa-onnx">Sherpa-ONNX · 本地实时识别</option>
                  <option value="openai-compatible">OpenAI 兼容 · 云端音频转写</option>
                </select>
              </label>
              {form.engine === 'sherpa-onnx' ? (
                <>
                  <label className="field">
                    <span>本地模型目录</span>
                    <input value={form.modelDir} placeholder={form.defaultModelDir} onChange={(event) => setForm({ ...form, modelDir: event.target.value })} />
                  </label>
                  <p className="muted small-text">留空使用自带的 X-ASR 中英双语 INT8 模型，支持实时识别和标点。可填写其他兼容流式 Transducer 模型目录。</p>
                  {saved?.engine === 'sherpa-onnx' && !changed && <div className="small-text">{saved.localReady ? '● 本地模型就绪' : '○ 当前模型不可用'} · {saved.resolvedModelDir}</div>}
                </>
              ) : (
                <>
                  <label className="field"><span>API Base URL</span><input value={form.baseUrl} onChange={(event) => setForm({ ...form, baseUrl: event.target.value })} /></label>
                  <label className="field"><span>语音模型</span><input value={form.model} onChange={(event) => setForm({ ...form, model: event.target.value })} /></label>
                  <label className="field"><span>API Key</span><input type="password" autoComplete="off" value={apiKey} placeholder={form.apiKeySet && !clearApiKey ? '已保存，留空继续使用' : '输入 API Key'} onChange={(event) => { setApiKey(event.target.value); setClearApiKey(false); }} /></label>
                  {form.apiKeySet && <button type="button" className="btn ghost small" onClick={() => { setApiKey(''); setClearApiKey(true); }}> {clearApiKey ? '保存后清除密钥' : '清除已保存密钥'} </button>}
                  <p className="muted small-text">录音结束后将音频发送到配置的服务器，使用 /audio/transcriptions 接口。云端服务可能产生识别费用。</p>
                </>
              )}
            </fieldset>
          </section>
          <section className="provider-card voice-settings-card">
            <div className="provider-head">
              <div>
                <h3>默认本地模型</h3>
                <p className="muted small-text">X-ASR 480ms · 中英双语 · INT8 · 下载约 128 MB</p>
              </div>
              <span className={'badge ' + (form.defaultReady ? 'ok-soft' : 'warn-soft')}>{form.defaultReady ? '已安装' : '未安装'}</span>
            </div>
            <div className="row">
              <button className="btn ghost small" disabled={!!working || voice.active || form.defaultReady} onClick={() => void manageModel('download')}>
                {working === 'download' ? '正在下载并校验…' : '下载默认模型'}
              </button>
              <button className="btn danger small" disabled={!!working || voice.active || !form.defaultReady} onClick={() => void manageModel('delete')}>删除默认模型</button>
            </div>
          </section>
          <section className="provider-card voice-settings-card">
            <div className="provider-head">
              <div><h3>测试语音识别</h3><p className="muted small-text">点击麦克风说一段话，再点击结束录音。测试文字不会发送给运维模型。</p></div>
              <VoiceButton voice={voice} disabled={!!working || changed} onComplete={setTest} />
            </div>
            <textarea rows={3} readOnly value={voice.active ? voice.partial : test} placeholder={changed ? '请先保存设置' : '识别结果将在这里显示'} />
            <VoiceFeedback voice={voice} />
          </section>
        </>
      )}
    </div>
  );
}
