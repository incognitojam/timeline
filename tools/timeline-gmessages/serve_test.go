package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// lockedBuffer is a bytes.Buffer safe to read while goroutines write to it.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

// lines decodes every line written so far.
func (b *lockedBuffer) lines(t *testing.T) []map[string]any {
	t.Helper()
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(b.buf.String()), "\n") {
		if line == "" {
			continue
		}
		var v map[string]any
		if err := json.Unmarshal([]byte(line), &v); err != nil {
			t.Fatalf("line is not JSON: %q", line)
		}
		out = append(out, v)
	}
	return out
}

func newTestOutput() (*serveOutput, *lockedBuffer) {
	buf := &lockedBuffer{}
	return &serveOutput{enc: json.NewEncoder(buf)}, buf
}

// fakePasses emits the records it is given, then returns err. With block
// set, it first waits for release or for its context to end.
type fakePasses struct {
	records []any
	err     error
	block   chan struct{}

	mu     sync.Mutex
	target string
	opts   passOptions
}

func (f *fakePasses) run(ctx context.Context, emit emitFunc, target string, o passOptions) error {
	f.mu.Lock()
	f.target, f.opts = target, o
	f.mu.Unlock()
	if f.block != nil {
		select {
		case <-f.block:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	for _, record := range f.records {
		if err := emit(record); err != nil {
			return err
		}
	}
	return f.err
}

func (f *fakePasses) folderPass(ctx context.Context, emit emitFunc, o passOptions) error {
	return f.run(ctx, emit, "", o)
}

func (f *fakePasses) conversationPass(ctx context.Context, emit emitFunc, target string, o passOptions) error {
	return f.run(ctx, emit, target, o)
}

func newTestLoop(runner passRunner) (*commandLoop, *lockedBuffer) {
	out, buf := newTestOutput()
	return &commandLoop{out: out, runner: runner, log: zerolog.Nop()}, buf
}

func TestServePassWrapsRecordsAndEnds(t *testing.T) {
	runner := &fakePasses{records: []any{conversationDoneT{Kind: "conversation_done", ID: "c1", Messages: 2}}}
	loop, buf := newTestLoop(runner)
	if err := loop.handle(context.Background(), []byte(`{"id":"7","op":"pass","cursors":{"c1":5},"list_until":9}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	got := buf.lines(t)
	if len(got) != 2 {
		t.Fatalf("got %d lines: %v", len(got), got)
	}
	record := got[0]["record"].(map[string]any)
	if got[0]["pass"] != "7" || record["kind"] != "conversation_done" || record["id"] != "c1" {
		t.Fatalf("unexpected record line: %v", got[0])
	}
	if got[1]["pass"] != "7" || got[1]["done"] != true || got[1]["error"] != nil {
		t.Fatalf("unexpected end line: %v", got[1])
	}
	if runner.opts.cursors["c1"] != 5 || runner.opts.listUntilMs != 9 || len(runner.opts.folders) != 3 || runner.target != "" {
		t.Fatalf("unexpected pass options: %+v target %q", runner.opts, runner.target)
	}
}

func TestServeRefreshReadsOneConversation(t *testing.T) {
	runner := &fakePasses{}
	loop, buf := newTestLoop(runner)
	if err := loop.handle(context.Background(), []byte(`{"id":"r1","op":"refresh","conversation":"c9","cursors":{"c9":3}}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	if runner.target != "c9" || runner.opts.cursors["c9"] != 3 {
		t.Fatalf("refresh ran with target %q options %+v", runner.target, runner.opts)
	}
	if got := buf.lines(t); len(got) != 1 || got[0]["done"] != true {
		t.Fatalf("unexpected output: %v", got)
	}
}

func TestServePassErrorEndsThePass(t *testing.T) {
	loop, buf := newTestLoop(&fakePasses{err: errors.New("list conversations (INBOX): phone did not respond")})
	if err := loop.handle(context.Background(), []byte(`{"id":"1","op":"pass"}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	got := buf.lines(t)
	if len(got) != 1 || got[0]["done"] != nil || got[0]["phone_unresponsive"] != nil || !strings.Contains(got[0]["error"].(string), "phone did not respond") {
		t.Fatalf("unexpected output: %v", got)
	}
}

func TestServeRefusesASecondPassAndCancels(t *testing.T) {
	runner := &fakePasses{block: make(chan struct{})}
	loop, buf := newTestLoop(runner)
	ctx := context.Background()
	if err := loop.handle(ctx, []byte(`{"id":"a","op":"pass"}`)); err != nil {
		t.Fatal(err)
	}
	if err := loop.handle(ctx, []byte(`{"id":"b","op":"pass"}`)); err != nil {
		t.Fatal(err)
	}
	// Cancelling an id that is not running is a no-op.
	if err := loop.handle(ctx, []byte(`{"id":"b","op":"cancel"}`)); err != nil {
		t.Fatal(err)
	}
	if err := loop.handle(ctx, []byte(`{"id":"a","op":"cancel"}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	got := buf.lines(t)
	if len(got) != 2 {
		t.Fatalf("got %v", got)
	}
	if got[0]["pass"] != "b" || got[0]["error"] != "another pass is running" {
		t.Fatalf("second pass not refused: %v", got[0])
	}
	if got[1]["pass"] != "a" || !strings.Contains(got[1]["error"].(string), "context canceled") {
		t.Fatalf("cancelled pass did not end with an error: %v", got[1])
	}
	// The next pass runs once the cancelled one has ended.
	runner.block = nil
	if err := loop.handle(ctx, []byte(`{"id":"c","op":"pass"}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	if got := buf.lines(t); got[len(got)-1]["pass"] != "c" || got[len(got)-1]["done"] != true {
		t.Fatalf("pass after cancel did not run: %v", got)
	}
}

func TestServeRefusesPassesWhileStopping(t *testing.T) {
	loop, buf := newTestLoop(&fakePasses{})
	loop.close()
	if err := loop.handle(context.Background(), []byte(`{"id":"1","op":"pass"}`)); err != nil {
		t.Fatal(err)
	}
	if got := buf.lines(t); len(got) != 1 || got[0]["error"] != "serve is stopping" {
		t.Fatalf("unexpected output: %v", got)
	}
}

func TestServeRejectsMalformedCommands(t *testing.T) {
	for _, line := range []string{
		`not json`,
		`{"op":"pass"}`,
		`{"id":"1","op":"send"}`,
		`{"id":"1","op":"refresh"}`,
	} {
		loop, buf := newTestLoop(&fakePasses{})
		if err := loop.handle(context.Background(), []byte(line)); err == nil {
			t.Errorf("%s: expected an error", line)
		}
		if got := buf.lines(t); len(got) != 0 {
			t.Errorf("%s: wrote %v", line, got)
		}
	}
}

func TestServePassReportsAnUnreadableManifest(t *testing.T) {
	loop, buf := newTestLoop(&fakePasses{})
	missing := filepath.Join(t.TempDir(), "missing.json")
	if err := loop.handle(context.Background(), []byte(`{"id":"1","op":"pass","existing_media":"`+missing+`"}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	if got := buf.lines(t); len(got) != 1 || !strings.Contains(got[0]["error"].(string), "read existing media") {
		t.Fatalf("unexpected output: %v", got)
	}
}

func TestReadCommandsStopsAtEndOfInputOrABadLine(t *testing.T) {
	loop, _ := newTestLoop(&fakePasses{})
	if err := readCommands(context.Background(), strings.NewReader("\n{\"id\":\"1\",\"op\":\"pass\"}\n"), loop); err != nil {
		t.Fatalf("end of input: %v", err)
	}
	loop.done.Wait()
	if err := readCommands(context.Background(), strings.NewReader("{\"id\":\"1\"}\n"), loop); err == nil {
		t.Fatal("expected an error for a command without an op")
	}
}

func statuses(t *testing.T, o *serveOutput, buf *lockedBuffer) []string {
	t.Helper()
	o.flushStatuses()
	var out []string
	for _, line := range buf.lines(t) {
		status := line["status"].(string)
		if reason, ok := line["reason"].(string); ok {
			status += ":" + reason
		}
		out = append(out, status)
	}
	return out
}

func TestServeLifecycleReportsConnectionChanges(t *testing.T) {
	out, buf := newTestOutput()
	life := newServeLifecycle(out)
	// Connecting: libgm reports its first long poll as recovered.
	life.handle(&events.ListenRecovered{})
	life.handle(&events.ListenTemporaryError{Error: errors.New("eof")})
	if got := statuses(t, out, buf); len(got) != 0 {
		t.Fatalf("reported before ready: %v", got)
	}
	life.markReady()
	life.handle(&events.ListenTemporaryError{Error: errors.New("eof")})
	life.handle(&events.ListenTemporaryError{Error: errors.New("eof")})
	life.handle(&events.ListenRecovered{})
	life.handle(&events.NoDataReceived{})
	life.handle(&events.PhoneNotResponding{})
	life.handle(&events.PhoneRespondingAgain{})
	want := []string{"connected", "reconnecting", "connected", "catch_up:reconnected", "catch_up:gap", "phone_not_responding", "phone_responding"}
	if got := statuses(t, out, buf); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v, want %v", got, want)
	}
	if isClosed(life.repair) {
		t.Fatal("repair needed before any fatal event")
	}
}

func TestServeLifecycleRepairAndTokenRefresh(t *testing.T) {
	for _, evt := range []any{&events.ListenFatalError{Error: errors.New("401")}, &events.GaiaLoggedOut{}} {
		out, buf := newTestOutput()
		life := newServeLifecycle(out)
		life.handle(evt) // also before ready: a rejected session fails the connect
		life.handle(evt)
		if !isClosed(life.repair) {
			t.Fatalf("%T did not signal repair", evt)
		}
		if got := buf.lines(t); len(got) != 0 {
			t.Fatalf("%T wrote %v; runServe reports repair once", evt, got)
		}
	}
	out, _ := newTestOutput()
	life := newServeLifecycle(out)
	life.handle(&events.AuthTokenRefreshed{})
	life.handle(&events.AuthTokenRefreshed{})
	if len(life.tokenRefreshed) != 1 {
		t.Fatalf("pending saves: %d, want 1", len(life.tokenRefreshed))
	}
}

type fakePushClient struct {
	conversations map[string]*gmproto.Conversation
	getErr        error
	gets          int
	downloads     int
	// The first this many downloads fail.
	failDownloads int
}

func (f *fakePushClient) GetConversation(_ context.Context, id string) (*gmproto.Conversation, error) {
	f.gets++
	if f.getErr != nil {
		return nil, f.getErr
	}
	return f.conversations[id], nil
}

func (f *fakePushClient) DownloadMedia(_ context.Context, _ string, _ []byte) (io.ReadCloser, error) {
	f.downloads++
	if f.downloads <= f.failDownloads {
		return nil, errors.New("download failed")
	}
	return io.NopCloser(strings.NewReader("jpeg bytes")), nil
}

func inboxConversation(id string) *gmproto.Conversation {
	return &gmproto.Conversation{
		ConversationID: id,
		Status:         gmproto.ConversationStatus_ACTIVE,
		Participants: []*gmproto.Participant{
			{ID: &gmproto.SmallInfo{ParticipantID: "2", Number: "+447700900002"}, FullName: "Bob", IsVisible: true},
		},
	}
}

func pushedText(id, conversationID string, timestamp time.Time) *libgm.WrappedMessage {
	return &libgm.WrappedMessage{Message: &gmproto.Message{
		MessageID:      id,
		ConversationID: conversationID,
		ParticipantID:  "2",
		Timestamp:      timestamp.UnixMicro(),
		Type:           1,
		MessageStatus:  &gmproto.MessageStatus{Status: gmproto.MessageStatusType_INCOMING_COMPLETE},
		MessageInfo: []*gmproto.MessageInfo{
			{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: "hello"}}},
		},
	}}
}

func pushedPhoto(id, conversationID string, timestamp time.Time, key []byte) *libgm.WrappedMessage {
	msg := pushedText(id, conversationID, timestamp)
	msg.MessageInfo = []*gmproto.MessageInfo{{Data: &gmproto.MessageInfo_MediaContent{MediaContent: &gmproto.MediaContent{
		MediaID:       "m1",
		MediaName:     "photo.jpg",
		MimeType:      "image/jpeg",
		DecryptionKey: key,
	}}}}
	return msg
}

func newTestPusher(t *testing.T, cli pushClient) (*pusher, *lockedBuffer, string) {
	out, buf := newTestOutput()
	media := t.TempDir()
	return newPusher(cli, out, zerolog.Nop(), media, time.Now().Add(-pushMediaWindow).UnixMilli()), buf, media
}

func TestPushEmitsConversationThenMessage(t *testing.T) {
	cli := &fakePushClient{conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("c1")}}
	p, buf, _ := newTestPusher(t, cli)
	ctx := context.Background()
	p.handle(ctx, pushedText("m100", "c1", time.Now()))
	p.handle(ctx, pushedText("m101", "c1", time.Now()))
	got := buf.lines(t)
	if len(got) != 4 {
		t.Fatalf("got %d lines: %v", len(got), got)
	}
	for i, kind := range []string{"conversation", "message", "conversation", "message"} {
		record := got[i]["push"].(map[string]any)
		if record["kind"] != kind {
			t.Fatalf("line %d: got %v, want %s", i, got[i], kind)
		}
	}
	conv := got[0]["push"].(map[string]any)
	msg := got[1]["push"].(map[string]any)
	if conv["id"] != "c1" || conv["folder"] != "INBOX" || msg["id"] != "m100" || msg["conversation_id"] != "c1" || msg["direction"] != "incoming" {
		t.Fatalf("unexpected records: %v %v", conv, msg)
	}
	if cli.gets != 1 {
		t.Fatalf("GetConversation called %d times, want once", cli.gets)
	}
}

func TestPushUsesAPushedConversation(t *testing.T) {
	cli := &fakePushClient{}
	p, buf, _ := newTestPusher(t, cli)
	ctx := context.Background()
	p.handle(ctx, inboxConversation("c2"))
	p.handle(ctx, pushedText("m1", "c2", time.Now()))
	if cli.gets != 0 || len(buf.lines(t)) != 2 {
		t.Fatalf("gets %d, lines %v", cli.gets, buf.lines(t))
	}
}

func TestPushWithoutItsConversationAsksForACatchUp(t *testing.T) {
	saved := retryBaseDelay
	retryBaseDelay = 0
	defer func() { retryBaseDelay = saved }()
	for name, cli := range map[string]*fakePushClient{
		"request fails":        {getErr: errors.New("phone did not respond")},
		"wrong conversation":   {conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("other")}},
		"no folder for status": {conversations: map[string]*gmproto.Conversation{"c1": {ConversationID: "c1", Status: gmproto.ConversationStatus_DELETED}}},
	} {
		t.Run(name, func(t *testing.T) {
			p, buf, _ := newTestPusher(t, cli)
			p.handle(context.Background(), pushedText("m1", "c1", time.Now()))
			if got := statuses(t, p.out, buf); strings.Join(got, ",") != "catch_up:push_failed" {
				t.Fatalf("got %v", got)
			}
		})
	}
}

func pushedRecord(t *testing.T, buf *lockedBuffer, index int) map[string]any {
	t.Helper()
	return buf.lines(t)[index]["push"].(map[string]any)
}

func TestPushDownloadsANewMessagesMediaOnce(t *testing.T) {
	cli := &fakePushClient{conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("c1")}}
	p, buf, dir := newTestPusher(t, cli)
	ctx := context.Background()
	photo := pushedPhoto("m1", "c1", time.Now(), []byte("key"))
	p.handle(ctx, photo)
	first := pushedRecord(t, buf, 1)
	media := first["media"].([]any)[0].(map[string]any)
	if first["update_only"] != nil || media["status"] != "stored" || cli.downloads != 1 {
		t.Fatalf("first push: %v after %d downloads", first, cli.downloads)
	}
	if content, err := os.ReadFile(filepath.Join(dir, media["path"].(string)[len(dir)+1:])); err != nil || string(content) != "jpeg bytes" {
		t.Fatalf("downloaded file: %q %v", content, err)
	}
	// The phone re-sends the message as it is delivered and read.
	p.handle(ctx, photo)
	if again := pushedRecord(t, buf, 3); again["update_only"] != true || again["media"] != nil || cli.downloads != 1 {
		t.Fatalf("re-sent push: %v after %d downloads", again, cli.downloads)
	}
}

func TestPushRetriesAFailedDownload(t *testing.T) {
	cli := &fakePushClient{conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("c1")}, failDownloads: 1}
	p, buf, _ := newTestPusher(t, cli)
	photo := pushedPhoto("m1", "c1", time.Now(), []byte("key"))
	p.handle(context.Background(), photo)
	p.handle(context.Background(), photo)
	failed := pushedRecord(t, buf, 1)["media"].([]any)[0].(map[string]any)
	stored := pushedRecord(t, buf, 3)["media"].([]any)[0].(map[string]any)
	if failed["status"] != "failed" || stored["status"] != "stored" || cli.downloads != 2 {
		t.Fatalf("got %v then %v after %d downloads", failed, stored, cli.downloads)
	}
}

func TestPushMarksCopiesItMustNotStoreAsUpdateOnly(t *testing.T) {
	thumbnailOnly := pushedPhoto("m3", "c1", time.Now(), nil)
	part := thumbnailOnly.MessageInfo[0].GetMediaContent()
	part.MediaID = ""
	part.ThumbnailMediaID, part.ThumbnailDecryptionKey = "t1", []byte("key")
	downloading := pushedText("m4", "c1", time.Now())
	downloading.MessageStatus.Status = gmproto.MessageStatusType_INCOMING_AUTO_DOWNLOADING
	downloading.MessageInfo = nil
	sending := pushedText("m5", "c1", time.Now())
	sending.MessageStatus.Status = gmproto.MessageStatusType_OUTGOING_SENDING
	undecrypted := pushedText("m6", "c1", time.Now())
	undecrypted.MessageStatus.Status = gmproto.MessageStatusType_INCOMING_FAILED_TO_DECRYPT
	cases := map[string]*libgm.WrappedMessage{
		"media not on the phone yet": pushedPhoto("m1", "c1", time.Now(), nil),
		"stored before serve":        pushedPhoto("m2", "c1", time.Now().Add(-2*pushMediaWindow), []byte("key")),
		"only a thumbnail":           thumbnailOnly,
		"MMS still downloading":      downloading,
		"still sending":              sending,
		"not decrypted yet":          undecrypted,
	}
	for name, msg := range cases {
		t.Run(name, func(t *testing.T) {
			cli := &fakePushClient{conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("c1")}}
			p, buf, _ := newTestPusher(t, cli)
			p.handle(context.Background(), msg)
			if record := pushedRecord(t, buf, 1); record["update_only"] != true || record["media"] != nil || cli.downloads != 0 {
				t.Fatalf("got %v after %d downloads", record, cli.downloads)
			}
		})
	}
}

func TestPushDropsReplaysAndDeletions(t *testing.T) {
	cli := &fakePushClient{conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("c1")}}
	p, buf, _ := newTestPusher(t, cli)
	replay := pushedText("m1", "c1", time.Now())
	replay.IsOld = true
	deleted := pushedText("m2", "c1", time.Now())
	deleted.MessageStatus.Status = gmproto.MessageStatusType_MESSAGE_DELETED
	p.handle(context.Background(), replay)
	p.handle(context.Background(), deleted)
	if got := buf.lines(t); len(got) != 0 || cli.gets != 0 {
		t.Fatalf("got %v", got)
	}
}

func TestPushIgnoresAConversationWithoutParticipants(t *testing.T) {
	cli := &fakePushClient{conversations: map[string]*gmproto.Conversation{"c1": inboxConversation("c1")}}
	p, buf, _ := newTestPusher(t, cli)
	p.handle(context.Background(), &gmproto.Conversation{ConversationID: "c1", Status: gmproto.ConversationStatus_ACTIVE})
	p.handle(context.Background(), pushedText("m1", "c1", time.Now()))
	conv := pushedRecord(t, buf, 0)
	if cli.gets != 1 || len(conv["participants"].([]any)) != 1 {
		t.Fatalf("got %v after %d gets", conv, cli.gets)
	}
}

func TestStatusesNeverBlockAndReportOverflow(t *testing.T) {
	blocked := &blockingWriter{release: make(chan struct{})}
	out := &serveOutput{enc: json.NewEncoder(blocked)}
	done := make(chan struct{})
	go func() {
		for range 200 {
			out.status("phone_responding", "")
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("status blocked while stdout was full")
	}
	close(blocked.release)
	out.flushStatuses()
	lines := strings.Split(strings.TrimSpace(blocked.buf.String()), "\n")
	if last := lines[len(lines)-1]; !strings.Contains(last, `"reason":"status_overflow"`) {
		t.Fatalf("last line %q, from %d lines", last, len(lines))
	}
}

// blockingWriter holds every write until release is closed, like a full pipe.
type blockingWriter struct {
	release chan struct{}
	mu      sync.Mutex
	buf     bytes.Buffer
}

func (w *blockingWriter) Write(p []byte) (int, error) {
	<-w.release
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}

// fakeMessages pages one conversation for dumpMessages; cancel runs during
// the first download, as a cancel command would arrive mid-page.
type fakeMessages struct {
	cancel func()
}

func (f *fakeMessages) FetchMessages(_ context.Context, convID string, _ int64, _ *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
	return &gmproto.ListMessagesResponse{Messages: []*gmproto.Message{
		pushedPhoto("m1", convID, time.Now(), []byte("key")).Message,
		pushedPhoto("m2", convID, time.Now(), []byte("key")).Message,
	}}, nil
}

func (f *fakeMessages) DownloadMedia(ctx context.Context, _ string, _ []byte) (io.ReadCloser, error) {
	f.cancel()
	return nil, ctx.Err()
}

func TestCancelledPassDoesNotCompleteAConversation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var emitted []any
	emit := func(record any) error { emitted = append(emitted, record); return nil }
	_, err := dumpMessages(ctx, zerolog.Nop(), &fakeMessages{cancel: cancel}, emit, "c1", 0, 0, t.TempDir(), nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context.Canceled", err)
	}
	// Its last page ended without a next cursor, which would otherwise be complete.
	if len(emitted) != 2 {
		t.Fatalf("emitted %d records", len(emitted))
	}
}

func TestPushQueueNeverBlocksLibgm(t *testing.T) {
	out, buf := newTestOutput()
	q := &pushQueue{events: make(chan any, 1), out: out}
	q.offer(&events.PhoneNotResponding{}) // not a push
	q.offer(pushedText("m1", "c1", time.Now()))
	q.offer(pushedText("m2", "c1", time.Now()))
	if len(q.events) != 1 {
		t.Fatalf("queued %d events, want 1", len(q.events))
	}
	if got := statuses(t, out, buf); strings.Join(got, ",") != "catch_up:push_overflow" {
		t.Fatalf("got %v", got)
	}
}

func TestServeSavesTheSessionOnTokenRefresh(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, sessionFile)
	life := newServeLifecycle(&serveOutput{enc: json.NewEncoder(io.Discard)})
	ctx, cancel := context.WithCancel(context.Background())
	saved := make(chan struct{}, 4)
	done := make(chan struct{})
	go func() {
		saveOnRefresh(ctx, life.tokenRefreshed, func() {
			if err := writeJSONFile(path, map[string]string{"token": "refreshed"}); err != nil {
				t.Error(err)
			}
			saved <- struct{}{}
		})
		close(done)
	}()
	life.handle(&events.AuthTokenRefreshed{})
	select {
	case <-saved:
	case <-time.After(5 * time.Second):
		t.Fatal("session not saved after a token refresh")
	}
	if content, err := os.ReadFile(path); err != nil || !strings.Contains(string(content), "refreshed") {
		t.Fatalf("session file: %q %v", content, err)
	}
	cancel()
	<-done
}

func TestPhoneTimeoutStopsRetriesAndMarksPass(t *testing.T) {
	saved := retryBaseDelay
	retryBaseDelay = 0
	defer func() { retryBaseDelay = saved }()
	calls := 0
	_, err := withRetries(context.Background(), zerolog.Nop(), "FetchMessages", func() (int, error) {
		calls++
		return 0, fmt.Errorf("fetch: %w", libgm.ErrPhoneNotResponding)
	})
	if calls != 1 {
		t.Fatalf("made %d attempts", calls)
	}
	loop, buf := newTestLoop(&fakePasses{err: err})
	if err := loop.handle(context.Background(), []byte(`{"id":"1","op":"pass"}`)); err != nil {
		t.Fatal(err)
	}
	loop.done.Wait()
	if got := buf.lines(t); len(got) != 1 || got[0]["phone_unresponsive"] != true {
		t.Fatalf("unexpected output: %v", got)
	}
}
