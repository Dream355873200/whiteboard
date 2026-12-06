import React, { useEffect, useRef, useState } from 'react';
import { Lock, X } from 'lucide-react';

interface LockedRoomPromptProps {
  roomId: string;
  roomName?: string;
  onSubmit: (password: string) => Promise<boolean>;
  onDismiss: () => void;
}

/**
 * Full-screen password dialog shown when a JOIN_ROOM is rejected with WRONG_PASSWORD
 * (e.g. opening a shared link to a locked room without having entered it before).
 */
export const LockedRoomPrompt: React.FC<LockedRoomPromptProps> = ({ roomId, roomName, onSubmit, onDismiss }) => {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = async () => {
    const pwd = password.trim();
    if (!pwd) {
      setError('请输入房间密码');
      return;
    }
    setBusy(true);
    setError('');
    const ok = await onSubmit(pwd);
    setBusy(false);
    if (!ok) setError('房间密码错误，请重试');
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[2px]">
      <div className="glass-panel w-full max-w-sm rounded-2xl bg-white/95 p-5 shadow-xl">
        <div className="flex items-start justify-between">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 ring-1 ring-amber-200/70">
            <Lock className="h-4 w-4 text-amber-500" />
          </div>
          <button
            onClick={onDismiss}
            className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
            title="暂不进入"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <h3 className="mt-3 text-sm font-semibold text-slate-900">「{roomName || roomId}」已上锁</h3>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          该房间需要房间密码才能进入。密码同时是删除与修改房间的授权凭证，请向房主获取。
        </p>

        <input
          ref={inputRef}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
            if (e.key === 'Escape') onDismiss();
          }}
          type="password"
          maxLength={64}
          placeholder="输入房间密码"
          className="mt-4 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
        />

        {error && <div className="mt-2 text-[11px] text-rose-600">{error}</div>}

        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onDismiss}
            className="rounded-xl bg-white px-3.5 py-2 text-xs font-medium text-slate-600 ring-1 ring-slate-200 transition hover:bg-slate-100"
          >
            取消
          </button>
          <button
            onClick={() => void submit()}
            disabled={busy}
            className="rounded-xl bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-blue-700 disabled:opacity-60"
          >
            {busy ? '校验中...' : '进入房间'}
          </button>
        </div>
      </div>
    </div>
  );
};
