package store

import (
	"errors"
	"testing"

	"codex-remote/backend/internal/model"
)

func TestStorePersistenceApprovalIdempotencyAndEvents(t *testing.T) {
	dir := t.TempDir()

	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	sess, ev1, err := st.UpsertSession(model.Session{
		ID: "s1", HostID: "mac-mini", Agent: "codex", Project: "chirin", Title: "Fix login",
	})
	if err != nil || ev1.Seq != 1 || sess.ID != "s1" {
		t.Fatalf("UpsertSession failed: sess=%+v ev=%+v err=%v", sess, ev1, err)
	}

	if _, err := st.SaveDraft("s1", "unsent draft text"); err != nil {
		t.Fatalf("SaveDraft: %v", err)
	}

	ap1, _, created, err := st.CreateApproval(model.Approval{
		ID: "apr_1", SessionID: "s1", Kind: "command", Command: "git push --force",
		Reason: "force push", Risk: "high", RequestID: "req-create-1",
	})
	if err != nil || !created {
		t.Fatalf("CreateApproval first: created=%v err=%v", created, err)
	}

	// Decide approval once with separate decisionRequestID.
	decided, _, err := st.DecideApproval("apr_1", "approved", "iphone", "req-decide-1")
	if err != nil || decided.State != "approved" || decided.RequestID != "req-create-1" || decided.DecisionRequestID != "req-decide-1" {
		t.Fatalf("DecideApproval: %+v err=%v", decided, err)
	}

	// Same decision requestId is idempotent.
	decidedAgain, _, err := st.DecideApproval("apr_1", "approved", "iphone", "req-decide-1")
	if err != nil || decidedAgain.State != "approved" {
		t.Fatalf("idempotent DecideApproval failed: %+v err=%v", decidedAgain, err)
	}

	// Different requestId on already-decided approval must fail with ErrAlreadyDecided.
	if _, _, err := st.DecideApproval("apr_1", "rejected", "mac", "req-decide-2"); !errors.Is(err, ErrAlreadyDecided) {
		t.Fatalf("expected ErrAlreadyDecided, got %v", err)
	}

	// Re-open from disk and verify cross-restart idempotency for BOTH create and decision keys.
	reopened, err := Open(dir)
	if err != nil {
		t.Fatalf("re-Open: %v", err)
	}
	apDupAfterRestart, _, createdAfterRestart, err := reopened.CreateApproval(model.Approval{
		ID: "apr_new_should_not_create", SessionID: "s1", Kind: "command", Command: "git push --force",
		Reason: "retry after restart", Risk: "high", RequestID: "req-create-1",
	})
	if err != nil || createdAfterRestart || apDupAfterRestart.ID != ap1.ID || apDupAfterRestart.State != "approved" {
		t.Fatalf("cross-restart create idempotency failed: ap=%+v created=%v err=%v", apDupAfterRestart, createdAfterRestart, err)
	}

	// Reusing decisionRequestID on a different approval must return ErrDuplicateRequest.
	_, _, _, err = reopened.CreateApproval(model.Approval{
		ID: "apr_2", SessionID: "s1", Kind: "command", Command: "rm -rf dist",
		Reason: "clean", Risk: "high", RequestID: "req-create-2",
	})
	if err != nil {
		t.Fatalf("CreateApproval apr_2: %v", err)
	}
	if _, _, err := reopened.DecideApproval("apr_2", "approved", "iphone", "req-decide-1"); !errors.Is(err, ErrDuplicateRequest) {
		t.Fatalf("expected ErrDuplicateRequest on colliding decisionRequestID, got %v", err)
	}

	draft, ok := reopened.GetDraft("s1")
	if !ok || draft.Text != "unsent draft text" {
		t.Fatalf("draft not recovered: ok=%v draft=%+v", ok, draft)
	}
	audits := reopened.ListAudit(10)
	if len(audits) != 1 || audits[0].Action != "approval.approved" {
		t.Fatalf("audit log not persisted: %+v", audits)
	}
	missed, latest, truncated := reopened.EventsSince(1)
	if len(missed) != 3 || latest != 4 || truncated {
		t.Fatalf("expected 3 missed events since seq 1 (latest 4, truncated=false), got len=%d latest=%d truncated=%v", len(missed), latest, truncated)
	}
}
