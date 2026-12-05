import React from 'react';
import {
  Activity,
  Camera,
  Copy,
  RefreshCw,
  ShieldCheck,
  Wifi,
  WifiOff,
  X,
  PenTool,
} from 'lucide-react';
import type { FaultConfig, SyncClientSnapshot } from '../network/wsClient';
import type { StylusTelemetry } from './WhiteboardCanvas';

interface DebugDrawerProps {
  open: boolean;
  onClose: () => void;
  snapshot: SyncClientSnapshot;
  fault: FaultConfig;
  telemetry: StylusTelemetry;
  onUpdateFault: (patch: Partial<FaultConfig>) => void;
  onForceSnapshot: () => void;
  onManualSync: () => void;
  onCopyHash: () => void;
}

export const DebugDrawer: React.FC<DebugDrawerProps> = ({
  open,
  onClose,
  snapshot,
  fault,
  telemetry,
  onUpdateFault,
  onForceSnapshot,
  onManualSync,
  onCopyHash,
}) => {
  if (!open) return null;

  const shortHash = snapshot.stateHash ? snapshot.stateHash.slice(0, 12) : '--------';
  const activeCount = Object.values(snapshot.renderState.objects).filter((o) => !o.deleted).length;
  const tombstoneCount = Object.values(snapshot.renderState.objects).filter((o) => o.deleted).length;
  const compressPct =
    telemetry.lastRawPoints > 2
      ? Math.max(0, Math.round((1 - telemetry.lastCompressedPoints / telemetry.lastRawPoints) * 100))
      : 0;

  return (
    <aside className="glass-panel fixed right-4 top-[72px] bottom-4 z-30 flex w-[336px] flex-col overflow-hidden rounded-2xl">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-slate-200/70 px-4 py-3">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-blue-600" />
          <span className="text-sm font-semibold text-slate-800">协议观测与故障模拟</span>
        </div>
        <button
          onClick={onClose}
          className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          title="关闭面板"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="subtle-scroll flex-1 space-y-4 overflow-y-auto p-4 text-xs">
        {/* Sync State Metrics */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-500">同步状态机指标</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
              <ShieldCheck className="h-3 w-3 text-emerald-600" />
              全序定序
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-slate-50/90 p-2.5 ring-1 ring-slate-200/60">
              <div className="text-[11px] text-slate-400">已确认序号 (serverSeq)</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-slate-800">
                #{snapshot.lastServerSeq}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50/90 p-2.5 ring-1 ring-slate-200/60">
              <div className="text-[11px] text-slate-400">待确认队列 / 乱序缓冲</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-slate-800">
                <span className={snapshot.pendingCount > 0 ? 'text-amber-600' : 'text-slate-800'}>
                  {snapshot.pendingCount}
                </span>
                <span className="mx-1 text-slate-300">/</span>
                <span>{snapshot.reorderBufferCount}</span>
              </div>
            </div>
            <div className="rounded-xl bg-slate-50/90 p-2.5 ring-1 ring-slate-200/60">
              <div className="text-[11px] text-slate-400">往返延迟 (RTT)</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-slate-800">
                {snapshot.status === 'connected' ? `${snapshot.rttMs} ms` : '—'}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50/90 p-2.5 ring-1 ring-slate-200/60">
              <div className="text-[11px] text-slate-400">对象 / 墓碑数</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-slate-800">
                {activeCount} <span className="text-slate-400">/ {tombstoneCount}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between rounded-xl bg-slate-900 px-3 py-2 text-slate-100">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">Canonical SHA-256</div>
              <div className="font-mono text-xs text-emerald-400">{shortHash}…</div>
            </div>
            <button
              onClick={onCopyHash}
              className="rounded-lg bg-slate-800 p-1.5 text-slate-300 transition hover:bg-slate-700 hover:text-white"
              title="复制完整状态哈希，与多窗口比对一致性"
            >
              <Copy className="h-3.5 w-3.5" />
            </button>
          </div>
        </section>

        {/* Fault Injection / Demo Controls */}
        <section className="space-y-2.5 border-t border-slate-200/70 pt-3">
          <div className="font-medium text-slate-500">弱网与断线恢复演示</div>

          <button
            onClick={() => onUpdateFault({ offline: !fault.offline })}
            className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-xs font-medium transition ${
              fault.offline
                ? 'bg-rose-50 text-rose-700 ring-1 ring-rose-200 hover:bg-rose-100'
                : 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-100'
            }`}
          >
            <span className="flex items-center gap-2">
              {fault.offline ? <WifiOff className="h-4 w-4" /> : <Wifi className="h-4 w-4" />}
              {fault.offline ? '模拟断网中（点击恢复重连）' : '网络正常（点击模拟断网）'}
            </span>
            <span className="rounded-md bg-white/80 px-1.5 py-0.5 text-[10px]">
              {fault.offline ? 'OFFLINE' : 'ONLINE'}
            </span>
          </button>

          <div className="space-y-1.5 rounded-xl bg-slate-50/90 p-2.5 ring-1 ring-slate-200/60">
            <div className="flex items-center justify-between">
              <span className="text-slate-600">注入发送延迟</span>
              <span className="font-mono text-slate-800">{fault.delayMs} ms</span>
            </div>
            <input
              type="range"
              min={0}
              max={1500}
              step={50}
              value={fault.delayMs}
              onChange={(e) => onUpdateFault({ delayMs: Number(e.target.value), jitterMs: Number(e.target.value) > 0 ? 80 : 0 })}
              className="w-full accent-blue-600"
            />
          </div>

          <label className="flex cursor-pointer items-center justify-between rounded-xl bg-slate-50/90 px-3 py-2 ring-1 ring-slate-200/60">
            <span className="text-slate-600">注入重复投递（验证 opId 幂等）</span>
            <input
              type="checkbox"
              checked={fault.duplicateSend}
              onChange={(e) => onUpdateFault({ duplicateSend: e.target.checked })}
              className="h-4 w-4 rounded accent-blue-600"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={onForceSnapshot}
              className="flex items-center justify-center gap-1.5 rounded-xl bg-white px-2.5 py-2 font-medium text-slate-700 ring-1 ring-slate-200 transition hover:bg-slate-50"
            >
              <Camera className="h-3.5 w-3.5 text-slate-500" />
              立即快照落盘
            </button>
            <button
              onClick={onManualSync}
              className="flex items-center justify-center gap-1.5 rounded-xl bg-white px-2.5 py-2 font-medium text-slate-700 ring-1 ring-slate-200 transition hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5 text-slate-500" />
              主动拉取同步
            </button>
          </div>
        </section>

        {/* Stylus & Stroke Compression Telemetry */}
        <section className="space-y-2 border-t border-slate-200/70 pt-3">
          <div className="flex items-center gap-1.5 font-medium text-slate-500">
            <PenTool className="h-3.5 w-3.5" />
            输入设备与笔画抽稀观测
          </div>
          <div className="rounded-xl bg-slate-50/90 p-2.5 ring-1 ring-slate-200/60">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-500">指针类型</span>
              <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono font-medium text-blue-700">
                {telemetry.pointerType}
              </span>
            </div>
            <div className="mt-2">
              <div className="flex justify-between text-[11px] text-slate-500">
                <span>压感 (Pressure)</span>
                <span className="font-mono text-slate-700">{Math.round(telemetry.pressure * 100)}%</span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full rounded-full bg-blue-500 transition-all duration-75"
                  style={{ width: `${Math.min(100, Math.round(telemetry.pressure * 100))}%` }}
                />
              </div>
            </div>
            <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
              <span>倾角 (Tilt X/Y)</span>
              <span className="font-mono text-slate-700">
                {telemetry.tiltX}° / {telemetry.tiltY}°
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
              <span>笔身按键掩码 (buttons)</span>
              <span className="font-mono text-slate-700">
                {telemetry.buttons}{' '}
                {telemetry.buttons & 32
                  ? '(笔尾橡皮)'
                  : telemetry.buttons & 2
                  ? '(侧键擦除)'
                  : telemetry.buttons & 4
                  ? '(中键平移)'
                  : ''}
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
              <span>上笔抽稀压缩</span>
              <span className="font-mono text-slate-700">
                {telemetry.lastRawPoints} → {telemetry.lastCompressedPoints} 点 (-{compressPct}%)
              </span>
            </div>
          </div>
        </section>

        {/* Live Sync Log */}
        <section className="space-y-2 border-t border-slate-200/70 pt-3">
          <div className="font-medium text-slate-500">协议事件日志</div>
          <div className="max-h-44 space-y-1.5 overflow-y-auto subtle-scroll pr-1">
            {snapshot.logs.length === 0 ? (
              <div className="py-3 text-center text-slate-400">暂无事件</div>
            ) : (
              snapshot.logs.map((item) => (
                <div
                  key={item.id}
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed ${
                    item.level === 'error'
                      ? 'bg-rose-50 text-rose-700'
                      : item.level === 'warn'
                      ? 'bg-amber-50 text-amber-800'
                      : 'bg-slate-50 text-slate-600'
                  }`}
                >
                  <span className="mr-1.5 font-mono text-[10px] opacity-60">
                    {new Date(item.ts).toLocaleTimeString('zh-CN', { hour12: false })}
                  </span>
                  {item.text}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </aside>
  );
};
