import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ClientSyncEngine, RoomEngine, canonicalHash } from './engine';
import type { Operation } from './types';

interface VectorFile {
  version: string;
  cases: Array<{
    name: string;
    operations: Operation[];
    expected: {
      latestSeq: number;
      results: Array<{
        status: string;
        serverSeq?: number;
        version?: number;
        conflictResolved?: boolean;
        reason?: string;
      }>;
      objectCount?: number;
      finalObject?: {
        id: string;
        x?: number;
        y?: number;
        text?: string;
        version: number;
        deleted: boolean;
      };
    };
  }>;
}

describe('Shared conformance vectors (Go <-> TS equivalence)', () => {
  const vecPath = path.resolve(__dirname, '../../../spec/conformance-vectors.json');
  const vf: VectorFile = JSON.parse(fs.readFileSync(vecPath, 'utf-8'));

  for (const tc of vf.cases) {
    it(tc.name, () => {
      const engine = new RoomEngine();
      tc.operations.forEach((op, idx) => {
        const res = engine.processOperation(op);
        const exp = tc.expected.results[idx];
        expect(res.status).toBe(exp.status);
        if (exp.status === 'REJECTED') {
          expect(res.rejectReason).toBe(exp.reason);
        } else {
          expect(res.committedOp?.serverSeq).toBe(exp.serverSeq);
          expect(res.appliedVersion).toBe(exp.version);
          expect(res.conflictResolved).toBe(exp.conflictResolved);
        }
      });

      expect(engine.latestSeq).toBe(tc.expected.latestSeq);
      if (tc.expected.objectCount) {
        expect(Object.keys(engine.state.objects)).toHaveLength(tc.expected.objectCount);
      }
      if (tc.expected.finalObject) {
        const obj = engine.state.objects[tc.expected.finalObject.id];
        expect(obj).toBeDefined();
        expect(obj.version).toBe(tc.expected.finalObject.version);
        expect(obj.deleted).toBe(tc.expected.finalObject.deleted);
        if (tc.expected.finalObject.x !== undefined) expect(obj.x).toBe(tc.expected.finalObject.x);
        if (tc.expected.finalObject.y !== undefined) expect(obj.y).toBe(tc.expected.finalObject.y);
        if (tc.expected.finalObject.text !== undefined) expect(obj.text).toBe(tc.expected.finalObject.text);
      }
    });
  }
});

describe('ClientSyncEngine optimistic replay, out-of-order buffer, and delete rollback', () => {
  it('handles out-of-order commits and prunes pending update when object is deleted remotely', async () => {
    const server = new RoomEngine();
    const client = new ClientSyncEngine();

    const createOp: Operation = {
      opId: 'op-1',
      clientId: 'c1',
      clientSeq: 1,
      serverSeq: 0,
      opType: 'CREATE',
      objectId: 'r-1',
      object: {
        id: 'r-1',
        type: 'rect',
        version: 1,
        deleted: false,
        zIndex: 1,
        x: 10,
        y: 10,
        width: 80,
        height: 50,
        strokeColor: '#000',
        fillColor: '#fff',
        strokeWidth: 2,
        opacity: 1,
      },
      timestamp: 1,
    };

    // Optimistic local create
    expect(client.enqueueLocal(createOp).ok).toBe(true);
    expect(client.renderState.objects['r-1'].x).toBe(10);

    // Server commits op-1 (seq 1)
    const c1 = server.processOperation(createOp).committedOp!;
    // Remote client deletes r-1 (seq 2)
    const c2 = server.processOperation({
      opId: 'op-2',
      clientId: 'c2',
      clientSeq: 1,
      serverSeq: 0,
      opType: 'DELETE',
      objectId: 'r-1',
      baseVersion: 1,
      timestamp: 2,
    }).committedOp!;

    // Local client optimistically moves r-1 before hearing about delete
    expect(
      client.enqueueLocal({
        opId: 'op-3-local-move',
        clientId: 'c1',
        clientSeq: 2,
        serverSeq: 0,
        opType: 'UPDATE',
        objectId: 'r-1',
        baseVersion: 1,
        patch: { x: 250 },
        timestamp: 3,
      }).ok
    ).toBe(true);
    expect(client.renderState.objects['r-1'].x).toBe(250);

    // Out-of-order arrival: seq 2 arrives before seq 1
    const r2 = client.receiveCommit(c2);
    expect(r2.buffered).toBe(true);
    expect(r2.needsSync).toBe(true);

    // Now seq 1 arrives -> drains seq 2 -> prunes invalid local move op-3
    const r1 = client.receiveCommit(c1);
    expect(r1.applied).toBe(true);
    expect(r1.needsSync).toBe(false);
    expect(r1.droppedPending).toHaveLength(1);
    expect(r1.droppedPending[0].op.opId).toBe('op-3-local-move');
    expect(client.lastServerSeq).toBe(2);
    expect(client.renderState.objects['r-1'].deleted).toBe(true);

    // Canonical hash must match server exactly
    expect(await canonicalHash(client.confirmedState)).toBe(await canonicalHash(server.state));
  });
});
