import { describe, expect, it } from 'vitest';
import { eraseStrokeByLassoPolygon, eraseStrokePartially, previewErasePath, previewLassoErase } from './eraser';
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

  it('slices a stroke cleanly using the willow lasso eraser polygon', () => {
    const lasso = [
      [80, 60],
      [120, 60],
      [120, 140],
      [80, 140],
    ];
    const res = eraseStrokeByLassoPolygon(horizontalStroke, lasso);
    expect(res.hit).toBe(true);
    expect(res.fragments).toHaveLength(2);
    expect(res.fragments[0].x + res.fragments[0].width).toBeLessThan(83);
    expect(res.fragments[1].x).toBeGreaterThan(117);
  });

  it('carves willow strokes via cutouts instead of deleting the whole shape, and erases rect/text objects', () => {
    const willow: BoardObject = {
      id: 'w1',
      type: 'stroke',
      version: 1,
      deleted: false,
      zIndex: 1,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      strokeColor: '#111',
      fillColor: 'transparent',
      strokeWidth: 4,
      opacity: 1,
      brush: { preset: 'willow', seed: 1, variant: 'solid' },
      points: [
        [0, 0, 128, 0, 0],
        [100, 0, 128, 0, 0],
        [100, 100, 128, 0, 0],
        [0, 100, 128, 0, 0],
      ],
    };
    const rectObj: BoardObject = {
      id: 'r1',
      type: 'rect',
      version: 1,
      deleted: false,
      zIndex: 2,
      x: 200,
      y: 200,
      width: 80,
      height: 60,
      strokeColor: '#000',
      fillColor: '#fff',
      strokeWidth: 2,
      opacity: 1,
    };

    const pathPreview = previewErasePath([willow, rectObj], [[40, 40], [60, 60]], 10);
    expect(pathPreview.hiddenIds.has('w1')).toBe(true);
    expect(pathPreview.hiddenIds.has('r1')).toBe(false);
    const carved = pathPreview.byOriginalId.get('w1')!;
    expect(carved).toHaveLength(1);
    expect(carved[0].cutouts).toHaveLength(1);
    expect(carved[0].cutouts![0].mode).toBe('path');

    const rectPreview = previewErasePath([willow, rectObj], [[220, 220]], 10);
    expect(rectPreview.hiddenIds.has('r1')).toBe(true);
    expect(rectPreview.byOriginalId.get('r1')).toHaveLength(0);

    const lassoPreview = previewLassoErase(
      [willow, rectObj],
      [
        [20, 20],
        [80, 20],
        [80, 80],
        [20, 80],
      ]
    );
    expect(lassoPreview.hiddenIds.has('w1')).toBe(true);
    expect(lassoPreview.byOriginalId.get('w1')![0].cutouts![0].mode).toBe('lasso');
  });
});
