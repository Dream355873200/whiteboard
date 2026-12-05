package protocol

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type vectorFile struct {
	Version string       `json:"version"`
	Cases   []vectorCase `json:"cases"`
}

type vectorCase struct {
	Name       string      `json:"name"`
	Operations []Operation `json:"operations"`
	Expected   struct {
		LatestSeq int64 `json:"latestSeq"`
		Results   []struct {
			Status           ApplyStatus  `json:"status"`
			ServerSeq        int64        `json:"serverSeq"`
			Version          int64        `json:"version"`
			ConflictResolved bool         `json:"conflictResolved"`
			Reason           RejectReason `json:"reason"`
		} `json:"results"`
		ObjectCount int `json:"objectCount"`
		FinalObject *struct {
			ID      string   `json:"id"`
			X       *float64 `json:"x"`
			Y       *float64 `json:"y"`
			Text    *string  `json:"text"`
			Version int64    `json:"version"`
			Deleted bool     `json:"deleted"`
		} `json:"finalObject"`
	} `json:"expected"`
}

func TestConformanceVectors(t *testing.T) {
	vecPath := filepath.Join("..", "..", "..", "spec", "conformance-vectors.json")
	raw, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("read conformance vectors: %v", err)
	}

	var vf vectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("unmarshal conformance vectors: %v", err)
	}

	for _, tc := range vf.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			engine := NewRoomEngine()
			if len(tc.Operations) != len(tc.Expected.Results) {
				t.Fatalf("mismatched operations/results count")
			}

			for i, op := range tc.Operations {
				res := engine.ProcessOperation(op)
				exp := tc.Expected.Results[i]
				if res.Status != exp.Status {
					t.Fatalf("step %d status=%s want=%s (msg=%s)", i, res.Status, exp.Status, res.Message)
				}
				if exp.Status == StatusRejected {
					if res.RejectReason != exp.Reason {
						t.Fatalf("step %d reason=%s want=%s", i, res.RejectReason, exp.Reason)
					}
				} else {
					if res.CommittedOp == nil || res.CommittedOp.ServerSeq != exp.ServerSeq {
						t.Fatalf("step %d serverSeq=%v want=%d", i, res.CommittedOp, exp.ServerSeq)
					}
					if res.AppliedVersion != exp.Version {
						t.Fatalf("step %d version=%d want=%d", i, res.AppliedVersion, exp.Version)
					}
					if res.ConflictResolved != exp.ConflictResolved {
						t.Fatalf("step %d conflictResolved=%v want=%v", i, res.ConflictResolved, exp.ConflictResolved)
					}
				}
			}

			if engine.LatestSeq != tc.Expected.LatestSeq {
				t.Fatalf("latestSeq=%d want=%d", engine.LatestSeq, tc.Expected.LatestSeq)
			}
			if tc.Expected.ObjectCount > 0 && len(engine.State.Objects) != tc.Expected.ObjectCount {
				t.Fatalf("objectCount=%d want=%d", len(engine.State.Objects), tc.Expected.ObjectCount)
			}
			if tc.Expected.FinalObject != nil {
				fo := tc.Expected.FinalObject
				obj, ok := engine.State.Objects[fo.ID]
				if !ok {
					t.Fatalf("final object %s missing", fo.ID)
				}
				if obj.Version != fo.Version || obj.Deleted != fo.Deleted {
					t.Fatalf("final object ver/del=(%d,%v) want=(%d,%v)", obj.Version, obj.Deleted, fo.Version, fo.Deleted)
				}
				if fo.X != nil && obj.X != *fo.X {
					t.Fatalf("final x=%v want=%v", obj.X, *fo.X)
				}
				if fo.Y != nil && obj.Y != *fo.Y {
					t.Fatalf("final y=%v want=%v", obj.Y, *fo.Y)
				}
				if fo.Text != nil && obj.Text != *fo.Text {
					t.Fatalf("final text=%q want=%q", obj.Text, *fo.Text)
				}
			}
		})
	}
}

func TestCanonicalHashDeterminismAndSnapshotReplay(t *testing.T) {
	e1 := NewRoomEngine()
	e2 := NewRoomEngine()

	ops := []Operation{
		{
			OpID: "op-a", ClientID: "c1", ClientSeq: 1, OpType: OpCreate, ObjectID: "b-obj",
			Object: &BoardObject{ID: "b-obj", Type: ObjectRect, X: 10.12344, Y: 20, Width: 80, Height: 40, StrokeColor: "#000", FillColor: "#fff", StrokeWidth: 2, Opacity: 1},
		},
		{
			OpID: "op-b", ClientID: "c2", ClientSeq: 1, OpType: OpCreate, ObjectID: "a-obj",
			Object: &BoardObject{ID: "a-obj", Type: ObjectStroke, X: 5, Y: 5, Width: 30, Height: 10, StrokeColor: "#f00", FillColor: "transparent", StrokeWidth: 3, Opacity: 0.8, Brush: &BrushConfig{Preset: BrushPencil, Seed: 7}, Points: [][]float64{{0, 0, 100, 0, 0}, {30, 10, 200, 5, -3}}},
		},
	}

	var committed []Operation
	for _, op := range ops {
		res := e1.ProcessOperation(op)
		if res.Status != StatusCommitted {
			t.Fatalf("expected commit, got %s", res.Status)
		}
		committed = append(committed, *res.CommittedOp)
	}

	// Snapshot at seq 1, then replay seq 2
	snapEngine := NewRoomEngine()
	snapEngine.ProcessOperation(ops[0])
	e2.RestoreFromSnapshot(snapEngine.State.Clone(), 1)
	if err := e2.ReplayCommitted(committed[1]); err != nil {
		t.Fatalf("replay committed: %v", err)
	}

	h1 := CanonicalHash(e1.State)
	h2 := CanonicalHash(e2.State)
	if h1 != h2 {
		t.Fatalf("canonical hash mismatch: %s vs %s", h1, h2)
	}
}
