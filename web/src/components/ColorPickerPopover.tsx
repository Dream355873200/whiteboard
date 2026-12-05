import React, { useEffect, useRef, useState } from 'react';
import { Pipette } from 'lucide-react';

interface HSV {
  h: number; // 0..360
  s: number; // 0..1
  v: number; // 0..1
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean) && !/^[0-9a-fA-F]{3}$/.test(clean)) return null;
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  const num = parseInt(full, 16);
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToHsv(r: number, g: number, b: number): HSV {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

function hsvToHex({ h, s, v }: HSV): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return rgbToHex((r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255);
}

const RECENT_KEY = 'wb_recent_colors';

function loadRecentColors(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
}

function saveRecentColor(hex: string): string[] {
  const lower = hex.toLowerCase();
  const next = [lower, ...loadRecentColors().filter((c) => c !== lower)].slice(0, 8);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

const EXTENDED_SWATCHES = [
  '#0f172a', '#475569', '#94a3b8', '#ffffff',
  '#ef4444', '#f97316', '#f59e0b', '#eab308',
  '#84cc16', '#10b981', '#06b6d4', '#3b82f6',
  '#6366f1', '#8b5cf6', '#d946ef', '#ec4899',
];

interface ColorPickerPopoverProps {
  value: string;
  allowTransparent?: boolean;
  label?: string;
  shape?: 'circle' | 'square';
  onChange: (hex: string) => void;
}

declare global {
  interface Window {
    EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> };
  }
}

export const ColorPickerPopover: React.FC<ColorPickerPopoverProps> = ({
  value,
  allowTransparent = false,
  label = '自定义颜色',
  shape = 'circle',
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const [hsv, setHsv] = useState<HSV>(() => {
    const rgb = hexToRgb(value);
    return rgb ? rgbToHsv(rgb.r, rgb.g, rgb.b) : { h: 220, s: 0.85, v: 0.9 };
  });
  const [hexInput, setHexInput] = useState(value === 'transparent' ? '#ffffff' : value);
  const [recentColors, setRecentColors] = useState<string[]>(() => loadRecentColors());

  const containerRef = useRef<HTMLDivElement>(null);
  const svBoxRef = useRef<HTMLDivElement>(null);
  const hueBarRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<'none' | 'sv' | 'hue'>('none');

  // Sync external color updates when not actively dragging
  useEffect(() => {
    if (draggingRef.current !== 'none') return;
    if (value && value !== 'transparent') {
      const rgb = hexToRgb(value);
      if (rgb) {
        setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b));
        setHexInput(value.toLowerCase());
      }
    }
  }, [value]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const applyHsv = (next: HSV, recordRecent = false) => {
    setHsv(next);
    const hex = hsvToHex(next);
    setHexInput(hex);
    onChange(hex);
    if (recordRecent) {
      setRecentColors(saveRecentColor(hex));
    }
  };

  const updateSvFromClient = (clientX: number, clientY: number, commit = false) => {
    const rect = svBoxRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const s = clamp((clientX - rect.left) / rect.width, 0, 1);
    const v = clamp(1 - (clientY - rect.top) / rect.height, 0, 1);
    applyHsv({ ...hsv, s, v }, commit);
  };

  const updateHueFromClient = (clientX: number, commit = false) => {
    const rect = hueBarRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const h = clamp((clientX - rect.left) / rect.width, 0, 1) * 360;
    applyHsv({ ...hsv, h: h >= 360 ? 359.9 : h }, commit);
  };

  const handleSvPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = 'sv';
    updateSvFromClient(e.clientX, e.clientY, false);
  };

  const handleSvPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== 'sv') return;
    updateSvFromClient(e.clientX, e.clientY, false);
  };

  const handleSvPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== 'sv') return;
    draggingRef.current = 'none';
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    updateSvFromClient(e.clientX, e.clientY, true);
  };

  const handleHuePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = 'hue';
    updateHueFromClient(e.clientX, false);
  };

  const handleHuePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== 'hue') return;
    updateHueFromClient(e.clientX, false);
  };

  const handleHuePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== 'hue') return;
    draggingRef.current = 'none';
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    updateHueFromClient(e.clientX, true);
  };

  const handleHexChange = (raw: string) => {
    setHexInput(raw);
    const rgb = hexToRgb(raw);
    if (rgb) {
      const normalized = rgbToHex(rgb.r, rgb.g, rgb.b);
      setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b));
      onChange(normalized);
      setRecentColors(saveRecentColor(normalized));
    }
  };

  const handleEyeDropper = async () => {
    if (!window.EyeDropper) return;
    try {
      const eyeDropper = new window.EyeDropper();
      const res = await eyeDropper.open();
      if (res?.sRGBHex) {
        const rgb = hexToRgb(res.sRGBHex);
        if (rgb) {
          const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
          setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b));
          setHexInput(hex);
          onChange(hex);
          setRecentColors(saveRecentColor(hex));
        }
      }
    } catch {
      // user cancelled eyedropper
    }
  };

  const pureHueHex = hsvToHex({ h: hsv.h, s: 1, v: 1 });
  const currentHex = value === 'transparent' ? 'transparent' : hsvToHex(hsv);

  return (
    <div ref={containerRef} className="relative flex items-center">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={label}
        style={{
          background:
            'conic-gradient(from 0deg, #ef4444, #f59e0b, #22c55e, #06b6d4, #3b82f6, #a855f7, #ec4899, #ef4444)',
        }}
        className={`relative flex h-5 w-5 items-center justify-center p-[2px] transition hover:scale-110 ${
          shape === 'circle' ? 'rounded-full' : 'rounded-md'
        } ${open ? 'ring-2 ring-blue-500 ring-offset-1' : 'ring-1 ring-black/10'}`}
      >
        <span
          style={{ backgroundColor: currentHex === 'transparent' ? '#ffffff' : currentHex }}
          className={`h-full w-full ${shape === 'circle' ? 'rounded-full' : 'rounded-[3px]'} border border-white/90`}
        />
      </button>

      {open && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="glass-panel absolute left-1/2 top-8 z-50 w-[236px] -translate-x-1/2 space-y-3 rounded-2xl bg-white/95 p-3 shadow-xl"
        >
          {/* 2D Saturation / Value Canvas */}
          <div
            ref={svBoxRef}
            onPointerDown={handleSvPointerDown}
            onPointerMove={handleSvPointerMove}
            onPointerUp={handleSvPointerUp}
            style={{
              backgroundColor: pureHueHex,
              backgroundImage:
                'linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)',
              touchAction: 'none',
            }}
            className="relative h-32 w-full cursor-crosshair overflow-hidden rounded-xl ring-1 ring-black/10"
          >
            <div
              style={{
                left: `${hsv.s * 100}%`,
                top: `${(1 - hsv.v) * 100}%`,
                backgroundColor: hsvToHex(hsv),
              }}
              className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-md ring-1 ring-black/25"
            />
          </div>

          {/* Hue Rainbow Slider */}
          <div
            ref={hueBarRef}
            onPointerDown={handleHuePointerDown}
            onPointerMove={handleHuePointerMove}
            onPointerUp={handleHuePointerUp}
            style={{
              background:
                'linear-gradient(to right, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%)',
              touchAction: 'none',
            }}
            className="relative h-3.5 w-full cursor-pointer rounded-full ring-1 ring-black/10"
          >
            <div
              style={{
                left: `${(hsv.h / 360) * 100}%`,
                backgroundColor: pureHueHex,
              }}
              className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow ring-1 ring-black/20"
            />
          </div>

          {/* HEX Input + Current Preview + Optional EyeDropper / Transparent */}
          <div className="flex items-center gap-1.5">
            <span
              style={{ backgroundColor: currentHex === 'transparent' ? '#ffffff' : currentHex }}
              className="h-7 w-7 shrink-0 rounded-lg border border-slate-200 shadow-inner"
            />
            <input
              type="text"
              value={hexInput}
              onChange={(e) => handleHexChange(e.target.value)}
              maxLength={7}
              spellCheck={false}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-xs text-slate-800 outline-none focus:border-blue-500 focus:bg-white"
              placeholder="#0f172a"
            />
            {typeof window !== 'undefined' && typeof window.EyeDropper === 'function' && (
              <button
                type="button"
                onClick={handleEyeDropper}
                title="屏幕吸管取色"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
              >
                <Pipette className="h-3.5 w-3.5" />
              </button>
            )}
            {allowTransparent && (
              <button
                type="button"
                onClick={() => onChange('transparent')}
                title="无填充"
                className={`shrink-0 rounded-lg border px-1.5 py-1 text-[11px] font-medium transition ${
                  value === 'transparent'
                    ? 'border-blue-500 bg-blue-50 text-blue-700'
                    : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                }`}
              >
                无
              </button>
            )}
          </div>

          {/* Extended Palette Grid */}
          <div className="grid grid-cols-8 gap-1.5 pt-0.5">
            {EXTENDED_SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => {
                  const rgb = hexToRgb(c);
                  if (rgb) setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b));
                  setHexInput(c);
                  onChange(c);
                  setRecentColors(saveRecentColor(c));
                }}
                style={{ backgroundColor: c }}
                className={`h-5 w-5 rounded-md transition hover:scale-110 ${
                  currentHex.toLowerCase() === c ? 'ring-2 ring-blue-500 ring-offset-1' : 'ring-1 ring-black/15'
                }`}
                title={c}
              />
            ))}
          </div>

          {/* Recently Used Custom Colors */}
          {recentColors.length > 0 && (
            <div className="space-y-1 border-t border-slate-200/70 pt-2">
              <div className="text-[10px] font-medium text-slate-400">最近使用</div>
              <div className="flex flex-wrap gap-1.5">
                {recentColors.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => {
                      const rgb = hexToRgb(c);
                      if (rgb) setHsv(rgbToHsv(rgb.r, rgb.g, rgb.b));
                      setHexInput(c);
                      onChange(c);
                    }}
                    style={{ backgroundColor: c }}
                    className={`h-4 w-4 rounded-full transition hover:scale-110 ${
                      currentHex.toLowerCase() === c ? 'ring-2 ring-blue-500 ring-offset-1' : 'ring-1 ring-black/15'
                    }`}
                    title={c}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
