import { describe, expect, it } from 'vitest';
import { eraseStrokePartially } from './eraser';
import type { BoardObject } from '../protocol/types';

describe('Partial vector stroke eraser', () => {
  const horizontalStroke: BoardObject = {
    id: 's1',
    type: 'stroke',
    version: 1,
    deleted: false,
    zIndex: 1,
    x: 0,
    y: 100,
    width: 200,
    height: 1,
    strokeColor: '#000000',
    fillColor: 'transparent',
    strokeWidth: 4,
    opacity: 1,
    brush: { preset: 'pen', seed: 100 },
    points: [
      [0, 0, 128, 0, 0],
      [50, 0, 140, 0, 0],
      [100, 0, 150, 0, 0],
      [150, 0, 140, 0, 0],
      [200, 0, 128, 0, 0],
    ],
  };

  it('splits a stroke cleanly into two fragments when erasing across its center', () => {
    const res = eraseStrokePartially(horizontalStroke, 100, 90, 100, 110, 12);
    expect(res.hit).toBe(true);
    expect(res.fragments).toHaveLength(2);
    // Left fragment ends around x=86, right fragment starts around x=114
    const left = res.fragments[0];
    const right = res.fragments[1];
    expect(left.x).toBeCloseTo(0, 0);
    expect(left.x + left.width).toBeLessThan(90);
    expect(right.x).toBeGreaterThan(110);
    expect(right.x + right.width).toBeCloseTo(200, 0);
  });

  it('trims only one end when erasing the right tail', () => {
    const res = eraseStrokePartially(horizontalStroke, 195, 100, 205, 100, 15);
    expect(res.hit).toBe(true);
    expect(res.fragments).toHaveLength(1);
    expect(res.fragments[0].width).toBeLessThan(190);
  });

  it('returns hit=false when eraser misses the stroke', () => {
    const res = eraseStrokePartially(horizontalStroke, 100, 10, 100, 20, 10);
    expect(res.hit).toBe(false);
    expect(res.fragments).toHaveLength(0);
  });
});
