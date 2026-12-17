package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func TestParseCookieInput(t *testing.T) {
	cases := []struct {
		name  string
		input string
	}{
		{"json", `{"SID": "aaa", "HSID": "bbb"}`},
		{"curl", `curl 'https://messages.google.com/web/config' -H 'accept: text/html' -H 'cookie: SID=aaa; HSID=bbb' -H 'user-agent: x'`},
		{"curl-uppercase-double-quoted", `curl "https://messages.google.com" -H "Cookie: SID=aaa; HSID=bbb"`},
		{"raw-header", `Cookie: SID=aaa; HSID=bbb`},
		{"bare-pairs", `SID=aaa; HSID=bbb`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cookies, err := parseCookieInput(tc.input)
			if err != nil {
				t.Fatal(err)
			}
			if cookies["SID"] != "aaa" || cookies["HSID"] != "bbb" {
				t.Fatalf("unexpected cookies: %#v", cookies)
			}
		})
	}
}

func TestParseCookieInputRejectsGarbage(t *testing.T) {
	if _, err := parseCookieInput("not cookies at all"); err == nil {
		t.Fatal("expected error")
	}
}

type fakePairing struct {
	pairing             libgm.PairingSession
	sess                *libgm.AuthData
	startErr, finishErr error
}

func (f *fakePairing) StartGaiaPairing(context.Context, context.Context, *libgm.BotGuardToken) (string, *libgm.PairingSession, error) {
	return "🍎", &f.pairing, f.startErr
}

func (f *fakePairing) FinishGaiaPairing(_ context.Context, pairing *libgm.PairingSession) (string, error) {
	if pairing != &f.pairing {
		return "", errors.New("wrong pairing session")
	}
	if f.finishErr != nil {
		return "", f.finishErr
	}
	f.sess.DestPhoneID = 42
	f.sess.DestPairedAt = time.Unix(1700000000, 0)
	return "phone", nil
}

func TestPairWritesSessionOnlyAfterConfirmation(t *testing.T) {
	t.Chdir(t.TempDir())
	cli := &fakePairing{sess: libgm.NewAuthData(), startErr: libgm.ErrNoDevicesFound}
	if err := pair(t.Context(), zerolog.Nop(), cli, cli.sess); !errors.Is(err, libgm.ErrNoDevicesFound) {
		t.Fatalf("expected missing device, got %v", err)
	}
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected no session after failed start, got %v", err)
	}
	cli.startErr = nil
	cli.finishErr = libgm.ErrIncorrectEmoji
	if err := pair(t.Context(), zerolog.Nop(), cli, cli.sess); !errors.Is(err, libgm.ErrIncorrectEmoji) {
		t.Fatalf("expected incorrect emoji, got %v", err)
	}
	if _, err := os.Stat(sessionFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected no session after failed pairing, got %v", err)
	}

	cli.finishErr = nil
	if err := pair(t.Context(), zerolog.Nop(), cli, cli.sess); err != nil {
		t.Fatal(err)
	}
	sess, err := readSession(sessionFile)
	if err != nil {
		t.Fatal(err)
	}
	if sess.DestPhoneID != 42 {
		t.Fatalf("saved phone ID = %d, want 42", sess.DestPhoneID)
	}
	if !sess.DestPairedAt.Equal(cli.sess.DestPairedAt) {
		t.Fatal("missing pairing timestamp")
	}
}

func dated(timestampsMs ...int64) []*gmproto.Conversation {
	conversations := make([]*gmproto.Conversation, 0, len(timestampsMs))
	for _, ms := range timestampsMs {
		// The phone reports microseconds; toMillis converts them.
		conversations = append(conversations, &gmproto.Conversation{LastMessageTimestamp: ms * 1000})
	}
	return conversations
}

func TestPageOlderThan(t *testing.T) {
	cases := []struct {
		name   string
		page   []*gmproto.Conversation
		cutoff int64
		want   bool
	}{
		{"no cutoff", dated(1, 2), 0, false},
		{"all older", dated(3, 2), 5, true},
		{"one at the cutoff", dated(5, 2), 5, false},
		{"undated conversations are ignored", dated(0, 3), 5, true},
		{"a page of only undated conversations", dated(0, 0), 5, false},
		{"empty page", nil, 5, false},
	}
	for _, c := range cases {
		if got := pageOlderThan(c.page, c.cutoff); got != c.want {
			t.Errorf("%s: pageOlderThan = %v, want %v", c.name, got, c.want)
		}
	}
}

// fakeConversationList serves pages in order, failing the first failures calls.
func fakeConversationList(pages [][]*gmproto.Conversation, failures int) (func(context.Context, *gmproto.ListConversationsRequest) (*gmproto.ListConversationsResponse, error), *int) {
	calls := 0
	served := 0
	return func(_ context.Context, req *gmproto.ListConversationsRequest) (*gmproto.ListConversationsResponse, error) {
		calls++
		if failures > 0 {
			failures--
			return nil, errors.New("phone did not respond")
		}
		if req.GetCount() != conversationPageSize {
			return nil, fmt.Errorf("unexpected page size %d", req.GetCount())
		}
		resp := &gmproto.ListConversationsResponse{Conversations: pages[served]}
		served++
		if served < len(pages) {
			resp.Cursor = &gmproto.Cursor{LastItemID: strconv.Itoa(served)}
		}
		return resp, nil
	}, &calls
}

func TestListConversations(t *testing.T) {
	retryBaseDelay = 0
	pages := [][]*gmproto.Conversation{dated(9, 8), dated(7, 6), dated(5, 4)}

	t.Run("follows the cursor to the end without a cutoff", func(t *testing.T) {
		list, _ := fakeConversationList(pages, 0)
		got, err := listConversations(context.Background(), zerolog.Nop(), list, gmproto.ListConversationsRequest_INBOX, 0)
		if err != nil || len(got) != 6 {
			t.Fatalf("got %d conversations, err %v", len(got), err)
		}
	})

	t.Run("keeps the page that crossed the cutoff and stops", func(t *testing.T) {
		list, calls := fakeConversationList(pages, 0)
		got, err := listConversations(context.Background(), zerolog.Nop(), list, gmproto.ListConversationsRequest_INBOX, 8)
		if err != nil || len(got) != 4 || *calls != 2 {
			t.Fatalf("got %d conversations in %d calls, err %v", len(got), *calls, err)
		}
	})

	t.Run("retries a page the phone did not answer", func(t *testing.T) {
		list, calls := fakeConversationList(pages, 2)
		got, err := listConversations(context.Background(), zerolog.Nop(), list, gmproto.ListConversationsRequest_INBOX, 0)
		if err != nil || len(got) != 6 || *calls != 5 {
			t.Fatalf("got %d conversations in %d calls, err %v", len(got), *calls, err)
		}
	})

	t.Run("gives up after three attempts", func(t *testing.T) {
		list, calls := fakeConversationList(pages, 3)
		if _, err := listConversations(context.Background(), zerolog.Nop(), list, gmproto.ListConversationsRequest_INBOX, 0); err == nil || *calls != 3 {
			t.Fatalf("calls %d, err %v", *calls, err)
		}
	})
}

func TestMessageRecordReactions(t *testing.T) {
	const customID = "5f0c9a52-7d3e-4b18-9c46-2e8a1b7d6f30"
	record := messageRecord(&gmproto.Message{
		MessageID: "100",
		Reactions: []*gmproto.ReactionEntry{
			{Data: &gmproto.ReactionData{Unicode: "❤️", Type: gmproto.EmojiType_RED_HEART}, ParticipantIDs: []string{"2", "1"}},
			{Data: &gmproto.ReactionData{Type: gmproto.EmojiType_LIKE}, ParticipantIDs: []string{"3"}},
			{Data: &gmproto.ReactionData{Unicode: customID, Type: gmproto.EmojiType_EMOTIFY}},
		},
	})
	encoded, err := json.Marshal(record.Reactions)
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"emoji":"❤️","type":"RED_HEART","participant_ids":["2","1"]},` +
		`{"emoji":"👍","type":"LIKE","participant_ids":["3"]},` +
		`{"emoji":"` + customID + `","type":"EMOTIFY","participant_ids":[]}]`
	if string(encoded) != want {
		t.Fatalf("reactions:\n got %s\nwant %s", encoded, want)
	}

	line, err := json.Marshal(messageRecord(&gmproto.Message{MessageID: "101"}))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(line), "reactions") {
		t.Fatalf("a message with no reactions should omit the field: %s", line)
	}
}

func TestTargetArchivedConversation(t *testing.T) {
	record, err := targetConversationRecord(&gmproto.Conversation{ConversationID: "123", Status: gmproto.ConversationStatus_KEEP_ARCHIVED, IsGroupChat: true})
	if err != nil || record.ID != "123" || record.Folder != "ARCHIVE" || !record.IsGroup {
		t.Fatalf("unexpected metadata: %+v, %v", record, err)
	}
}

func TestWriteJSONFileReplacesAtomically(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "session.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o640); err != nil { // not subject to the umask
		t.Fatal(err)
	}
	if err := writeJSONFile(path, map[string]bool{"new": true}); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(got)) != `{"new":true}` {
		t.Fatalf("content = %q", got)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o640 {
		t.Fatalf("mode = %v, want 0640", info.Mode().Perm())
	}
	assertOnlyFile(t, dir, "session.json")
}

func TestWriteJSONFileCreatesPrivateFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.json")
	if err := writeJSONFile(path, map[string]bool{"new": true}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v, want 0600", info.Mode().Perm())
	}
}

func TestWriteJSONFileFailureKeepsOriginal(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "session.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// A channel cannot be encoded, so the write fails after the temp file exists.
	if err := writeJSONFile(path, map[string]any{"bad": make(chan int)}); err == nil {
		t.Fatal("expected an encoding error")
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"old":true}` {
		t.Fatalf("original changed: %q", got)
	}
	assertOnlyFile(t, dir, "session.json")
}

func assertOnlyFile(t *testing.T, dir, name string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != name {
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("directory holds %v, want only %s", names, name)
	}
}

func TestSessionEventsReadyOnBrowserActive(t *testing.T) {
	evts := newSessionEvents(zerolog.Nop(), nil)
	evts.handle(&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_BROWSER_INACTIVE})
	evts.handle(&libgm.WrappedMessage{Message: &gmproto.Message{}})
	select {
	case <-evts.ready:
		t.Fatal("ready before BROWSER_ACTIVE")
	default:
	}
	evts.handle(&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_BROWSER_ACTIVE})
	evts.handle(&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_BROWSER_ACTIVE})
	select {
	case <-evts.ready:
	default:
		t.Fatal("not ready after BROWSER_ACTIVE")
	}
	select {
	case <-evts.loggedOut:
		t.Fatal("logged out without GaiaLoggedOut")
	default:
	}
}

func TestSessionEventsLoggedOut(t *testing.T) {
	evts := newSessionEvents(zerolog.Nop(), nil)
	evts.handle(&events.GaiaLoggedOut{})
	evts.handle(&events.GaiaLoggedOut{})
	select {
	case <-evts.loggedOut:
	default:
		t.Fatal("not logged out after GaiaLoggedOut")
	}
}

// logRecords feeds events to a sessionEvents logging at level and returns
// each JSON log record.
func logRecords(t *testing.T, level zerolog.Level, evts ...any) []map[string]any {
	t.Helper()
	// The sidecar logs message ids under "message", zerolog's default key for
	// the log text; the console writer shows both, JSON would collide.
	defer func(name string) { zerolog.MessageFieldName = name }(zerolog.MessageFieldName)
	zerolog.MessageFieldName = "msg"
	var buf strings.Builder
	s := newSessionEvents(zerolog.New(&buf).Level(level), nil)
	for _, evt := range evts {
		s.handle(evt)
	}
	var records []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if line == "" {
			continue
		}
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		records = append(records, rec)
	}
	return records
}

func pushedMessage(participantID string, status gmproto.MessageStatusType) *libgm.WrappedMessage {
	return &libgm.WrappedMessage{Message: &gmproto.Message{
		ConversationID: "c1",
		MessageID:      "m1",
		ParticipantID:  participantID,
		MessageStatus:  &gmproto.MessageStatus{Status: status},
		MessageInfo:    []*gmproto.MessageInfo{{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: "secret text"}}}},
	}}
}

func TestSessionEventsInfoLogging(t *testing.T) {
	got := logRecords(t, zerolog.InfoLevel,
		&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_MOBILE_BATTERY_RESTORED},
		&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_BROWSER_ACTIVE},
		pushedMessage("7", gmproto.MessageStatusType_INCOMING_COMPLETE),
	)
	want := []map[string]any{
		{"level": "info", "msg": "Browser active — session is live"},
		{"level": "info", "msg": "Incoming message event", "conversation": "c1", "message": "m1"},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("records = %v, want %v", got, want)
	}
}

func TestSessionEventsDebugLogsEnumsOnly(t *testing.T) {
	got := logRecords(t, zerolog.DebugLevel,
		&gmproto.UserAlertEvent{AlertType: gmproto.AlertType_MOBILE_BATTERY_RESTORED},
		pushedMessage("1", gmproto.MessageStatusType_INCOMING_COMPLETE),
		pushedMessage("1", gmproto.MessageStatusType_OUTGOING_COMPLETE),
	)
	msg := func(status, direction string) []map[string]any {
		return []map[string]any{
			{"level": "info", "msg": "Incoming message event", "conversation": "c1", "message": "m1"},
			{"level": "debug", "msg": "Message event", "conversation": "c1", "message": "m1", "status": status, "direction": direction},
		}
	}
	want := append([]map[string]any{{"level": "debug", "msg": "User alert", "alert": "MOBILE_BATTERY_RESTORED"}},
		append(msg("INCOMING_COMPLETE", "incoming"), msg("OUTGOING_COMPLETE", "outgoing")...)...)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("records = %v, want %v", got, want)
	}
}

func TestLockSessionExcludesASecondHolder(t *testing.T) {
	path := filepath.Join(t.TempDir(), sessionLockFile)
	first, err := lockSession(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockSession(path); !errors.Is(err, errSessionBusy) {
		t.Fatalf("second lock: got %v, want errSessionBusy", err)
	}
	first.Close()
	again, err := lockSession(path)
	if err != nil {
		t.Fatalf("lock after release: %v", err)
	}
	again.Close()
}

// TestCommandRefusesLockedSession runs the binary's main in a child process
// while this process holds the lock: dump must exit before it reads
// session.json (there is none here) or connects.
func TestCommandRefusesLockedSession(t *testing.T) {
	if os.Getenv("TIMELINE_GMESSAGES_MAIN") == "1" {
		os.Args = []string{"timeline-gmessages", "dump"}
		main()
		return
	}
	dir := t.TempDir()
	held, err := lockSession(filepath.Join(dir, sessionLockFile))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCommandRefusesLockedSession$")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "TIMELINE_GMESSAGES_MAIN=1")
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 {
		t.Fatalf("got %v, want exit status 1; output:\n%s", err, out)
	}
	if !strings.Contains(string(out), "is using this session") || strings.Contains(string(out), sessionFile+" not found") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}
