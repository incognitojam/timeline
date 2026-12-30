package main

// serve holds one connection open for Timeline's live listener
// (src/platforms/google-messages/live.ts). It prints messages as the phone
// pushes them and runs the same passes as dump when Timeline asks on stdin,
// over the connection it already holds. See README.md for the protocol.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/rs/zerolog"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

const (
	// servePingInterval replaces libgm's 1-minute default. Pings are how a
	// stalled connection is noticed; mautrix-gmessages defaults to 20 minutes
	// because frequent pings cost the phone battery.
	servePingInterval = 5 * time.Minute
	// pushMediaWindow: a pushed message older than this when serve started is
	// a re-sent copy (a status change or reaction on a message a pass has
	// already stored), so its attachments are not downloaded again.
	pushMediaWindow = time.Hour
	// exitRepairNeeded tells Timeline that the pairing is gone and restarting
	// cannot help.
	exitRepairNeeded = 3
	// shutdownGrace bounds how long serve waits for a cancelled pass or push
	// to finish before disconnecting.
	shutdownGrace = 10 * time.Second
)

var errRepairNeeded = errors.New("session logged out or rejected — delete session.json and re-pair")

// ---- stdout envelopes -----------------------------------------------------

// Every line serve prints is exactly one of these.
type passRecordT struct {
	Pass   string `json:"pass"`
	Record any    `json:"record"`
}

type passEndT struct {
	Pass              string `json:"pass"`
	Done              bool   `json:"done,omitempty"`
	Error             string `json:"error,omitempty"`
	PhoneUnresponsive bool   `json:"phone_unresponsive,omitempty"`
}

type pushRecordT struct {
	Push any `json:"push"`
}

// statusT carries only a state name and a fixed reason, never content.
type statusT struct {
	Status string `json:"status"` // connected | reconnecting | phone_not_responding | phone_responding | catch_up | repair_needed
	Reason string `json:"reason,omitempty"`
}

// serveOutput serializes writes so a multi-line group (a conversation and its
// pushed message) is never interleaved with another goroutine's lines.
type serveOutput struct {
	mu  sync.Mutex
	enc *json.Encoder

	// Statuses come from libgm's long-poll goroutine, which must not wait on
	// a full stdout pipe: they go through this queue, in order.
	statusOnce    sync.Once
	statuses      chan statusT
	statusDropped atomic.Bool
	// Statuses queued but not yet written.
	statusPending atomic.Int64
}

func (o *serveOutput) write(lines ...any) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, line := range lines {
		if err := o.enc.Encode(line); err != nil {
			return err
		}
	}
	return nil
}

// status queues a status line without blocking. If the queue is full, a
// catch_up follows once it drains, since a dropped status may have been one.
func (o *serveOutput) status(status, reason string) {
	o.statusOnce.Do(func() {
		o.statuses = make(chan statusT, 64)
		go o.writeStatuses()
	})
	o.statusPending.Add(1)
	select {
	case o.statuses <- statusT{Status: status, Reason: reason}:
	default:
		o.statusPending.Add(-1)
		o.statusDropped.Store(true)
	}
}

func (o *serveOutput) writeStatuses() {
	for status := range o.statuses {
		_ = o.write(status)
		if len(o.statuses) == 0 && o.statusDropped.Swap(false) {
			_ = o.write(statusT{Status: "catch_up", Reason: "status_overflow"})
		}
		o.statusPending.Add(-1)
	}
}

// flushStatuses waits, briefly, until every queued status is written.
func (o *serveOutput) flushStatuses() {
	deadline := time.Now().Add(2 * time.Second)
	for o.statusPending.Load() > 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
}

// ---- commands on stdin ----------------------------------------------------

type serveCommand struct {
	ID string `json:"id"`
	Op string `json:"op"` // pass | refresh | cancel
	// refresh: the native conversation to read.
	Conversation string `json:"conversation,omitempty"`
	// pass and refresh: per-conversation since values, as dump's -cursors.
	Cursors map[string]int64 `json:"cursors,omitempty"`
	// pass: as dump's -list-until.
	ListUntil int64 `json:"list_until,omitempty"`
	// pass and refresh: as dump's -media and -existing-media.
	Media         string `json:"media,omitempty"`
	ExistingMedia string `json:"existing_media,omitempty"`
}

// passRunner runs dump's passes; the real one uses the held client.
type passRunner interface {
	folderPass(ctx context.Context, emit emitFunc, o passOptions) error
	conversationPass(ctx context.Context, emit emitFunc, target string, o passOptions) error
}

type clientPasses struct {
	log zerolog.Logger
	cli *libgm.Client
}

func (c clientPasses) folderPass(ctx context.Context, emit emitFunc, o passOptions) error {
	return runFolderPass(ctx, c.log, c.cli, emit, nil, o)
}

func (c clientPasses) conversationPass(ctx context.Context, emit emitFunc, target string, o passOptions) error {
	return runConversationPass(ctx, c.log, c.cli, emit, target, o)
}

// commandLoop runs one pass at a time; Timeline never asks for two.
type commandLoop struct {
	out    *serveOutput
	runner passRunner
	log    zerolog.Logger

	mu      sync.Mutex
	running string
	cancel  context.CancelFunc
	closed  bool
	done    sync.WaitGroup
}

// close refuses new passes, so done can be waited on.
func (l *commandLoop) close() {
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
}

// handle starts, or cancels, the pass a command names. It returns an error
// only for a line that is not a valid command, which is a bug in Timeline.
func (l *commandLoop) handle(ctx context.Context, line []byte) error {
	var cmd serveCommand
	if err := json.Unmarshal(line, &cmd); err != nil {
		return fmt.Errorf("invalid command: %w", err)
	}
	if cmd.ID == "" {
		return errors.New("command has no id")
	}
	switch cmd.Op {
	case "cancel":
		l.mu.Lock()
		if l.running == cmd.ID {
			l.cancel()
		}
		l.mu.Unlock()
		return nil
	case "pass", "refresh":
	default:
		return fmt.Errorf("unknown command op %q", cmd.Op)
	}
	if cmd.Op == "refresh" && cmd.Conversation == "" {
		return errors.New("refresh command has no conversation")
	}

	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		_ = l.out.write(passEndT{Pass: cmd.ID, Error: "serve is stopping"})
		return nil
	}
	if l.running != "" {
		_ = l.out.write(passEndT{Pass: cmd.ID, Error: "another pass is running"})
		return nil
	}
	knownMedia, err := readExistingMedia(cmd.ExistingMedia)
	if err == nil && cmd.Media != "" {
		err = os.MkdirAll(cmd.Media, 0o700)
	}
	if err != nil {
		_ = l.out.write(passEndT{Pass: cmd.ID, Error: err.Error()})
		return nil
	}
	cursors := cmd.Cursors
	if cursors == nil {
		cursors = map[string]int64{}
	}
	opts := passOptions{
		folders:     allFolders(),
		cursors:     cursors,
		listUntilMs: cmd.ListUntil,
		mediaDir:    cmd.Media,
		knownMedia:  knownMedia,
	}
	passCtx, cancel := context.WithCancel(ctx)
	l.running, l.cancel = cmd.ID, cancel
	l.done.Add(1)
	go func() {
		defer l.done.Done()
		emit := func(record any) error { return l.out.write(passRecordT{Pass: cmd.ID, Record: record}) }
		var err error
		if cmd.Op == "refresh" {
			err = l.runner.conversationPass(passCtx, emit, cmd.Conversation, opts)
		} else {
			err = l.runner.folderPass(passCtx, emit, opts)
		}
		l.mu.Lock()
		l.running, l.cancel = "", nil
		l.mu.Unlock()
		cancel()
		end := passEndT{Pass: cmd.ID, Done: true}
		if err != nil {
			l.log.Warn().Err(err).Str("pass", cmd.ID).Msg("Pass failed")
			end = passEndT{Pass: cmd.ID, Error: err.Error(), PhoneUnresponsive: errors.Is(err, libgm.ErrPhoneNotResponding)}
		}
		_ = l.out.write(end)
	}()
	return nil
}

func allFolders() []gmproto.ListConversationsRequest_Folder {
	folders, _ := parseFolders("all")
	return folders
}

// ---- lifecycle ------------------------------------------------------------

// serveLifecycle turns libgm's connection events into status lines. Events
// before the session is ready belong to connecting and are not reported.
type serveLifecycle struct {
	out *serveOutput

	mu           sync.Mutex
	ready        bool
	reconnecting bool

	repair     chan struct{}
	repairOnce sync.Once
	// tokenRefreshed holds at most one pending save.
	tokenRefreshed chan struct{}
}

func newServeLifecycle(out *serveOutput) *serveLifecycle {
	return &serveLifecycle{out: out, repair: make(chan struct{}), tokenRefreshed: make(chan struct{}, 1)}
}

func (l *serveLifecycle) markReady() {
	l.mu.Lock()
	l.ready = true
	l.mu.Unlock()
	l.out.status("connected", "")
}

func (l *serveLifecycle) handle(rawEvt any) {
	switch rawEvt.(type) {
	case *events.ListenFatalError, *events.GaiaLoggedOut:
		l.repairOnce.Do(func() { close(l.repair) })
		return
	case *events.AuthTokenRefreshed:
		select {
		case l.tokenRefreshed <- struct{}{}:
		default:
		}
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.ready {
		return
	}
	switch rawEvt.(type) {
	case *events.ListenTemporaryError:
		if !l.reconnecting {
			l.reconnecting = true
			l.out.status("reconnecting", "")
		}
	case *events.ListenRecovered:
		// libgm reports this after any reconnect, including the one its
		// pinger forces; events sent meanwhile may not be redelivered.
		l.reconnecting = false
		l.out.status("connected", "")
		l.out.status("catch_up", "reconnected")
	case *events.NoDataReceived:
		// A gap: the long poll was down for over a minute (sleep, network),
		// the phone came back, or nothing arrived for hours.
		l.out.status("catch_up", "gap")
	case *events.PhoneNotResponding:
		l.out.status("phone_not_responding", "")
	case *events.PhoneRespondingAgain:
		l.out.status("phone_responding", "")
	}
}

// ---- pushes ---------------------------------------------------------------

type pushClient interface {
	GetConversation(ctx context.Context, conversationID string) (*gmproto.Conversation, error)
	DownloadMedia(ctx context.Context, mediaID string, key []byte) (io.ReadCloser, error)
}

// pusher prints each pushed message after its conversation's record, so
// every pushed message can be imported on its own. It runs on one goroutine:
// libgm delivers events from its long-poll reader, which must not wait on a
// request whose reply arrives through that same reader.
type pusher struct {
	cli      pushClient
	out      *serveOutput
	log      zerolog.Logger
	mediaDir string
	// Messages older than this carry their media as pending.
	mediaSinceMs int64

	conversations map[string]*gmproto.Conversation
	// Message ID → the media IDs already downloaded for it this session.
	downloaded map[string]string
}

func newPusher(cli pushClient, out *serveOutput, log zerolog.Logger, mediaDir string, mediaSinceMs int64) *pusher {
	return &pusher{
		cli:           cli,
		out:           out,
		log:           log,
		mediaDir:      mediaDir,
		mediaSinceMs:  mediaSinceMs,
		conversations: map[string]*gmproto.Conversation{},
		downloaded:    map[string]string{},
	}
}

func (p *pusher) handle(ctx context.Context, rawEvt any) {
	switch evt := rawEvt.(type) {
	case *gmproto.Conversation:
		// A conversation without participants would key its messages
		// differently; GetConversation fills it in on the next message.
		if len(evt.GetParticipants()) > 0 {
			p.conversations[evt.GetConversationID()] = evt
		}
	case *libgm.WrappedMessage:
		// A replay of an event an earlier connection was sent, possibly with
		// stale reactions; the catch-up pass on connect reads the current copy.
		if !evt.IsOld {
			p.pushMessage(ctx, evt.Message)
		}
	}
}

// settledStatuses are the statuses whose copy of a message is final enough
// to store it from. Earlier copies (an MMS still downloading, an RCS message
// not yet decrypted, an outgoing message still sending) can lack the text,
// the media, or even move to another conversation.
var settledStatuses = map[gmproto.MessageStatusType]bool{
	gmproto.MessageStatusType_INCOMING_COMPLETE:  true,
	gmproto.MessageStatusType_INCOMING_DELIVERED: true,
	gmproto.MessageStatusType_INCOMING_DISPLAYED: true,
	gmproto.MessageStatusType_OUTGOING_COMPLETE:  true,
	gmproto.MessageStatusType_OUTGOING_DELIVERED: true,
	gmproto.MessageStatusType_OUTGOING_DISPLAYED: true,
}

var deletedStatuses = map[gmproto.MessageStatusType]bool{
	gmproto.MessageStatusType_MESSAGE_DELETED:  true,
	gmproto.MessageStatusType_INCOMING_DELETED: true,
	gmproto.MessageStatusType_OUTGOING_DELETED: true,
}

func (p *pusher) pushMessage(ctx context.Context, msg *gmproto.Message) {
	status := msg.GetMessageStatus().GetStatus()
	// A deletion carries no reactions, so as an update it would only clear them.
	if deletedStatuses[status] {
		return
	}
	convID := msg.GetConversationID()
	conv := p.conversations[convID]
	if conv == nil {
		fetched, err := withRetries(ctx, p.log, "GetConversation", func() (*gmproto.Conversation, error) {
			return p.cli.GetConversation(ctx, convID)
		})
		if err != nil || fetched.GetConversationID() != convID {
			p.log.Warn().Err(err).Str("conversation", convID).Msg("Could not read a pushed message's conversation")
			p.out.status("catch_up", "push_failed")
			return
		}
		conv = fetched
		p.conversations[convID] = conv
	}
	convRec, err := targetConversationRecord(conv)
	if err != nil {
		p.log.Warn().Err(err).Str("conversation", convID).Msg("Pushed message's conversation has no folder")
		p.out.status("catch_up", "push_failed")
		return
	}
	rec := messageRecord(msg)
	if settledStatuses[status] || statusDirection(status) == "system" {
		media, complete := p.media(ctx, msg)
		rec.Media = media
		rec.UpdateOnly = !complete
	} else {
		rec.UpdateOnly = true
	}
	_ = p.out.write(pushRecordT{Push: convRec}, pushRecordT{Push: rec})
}

// media downloads a new message's attachments, once per session, and reports
// whether the copy is complete enough to store. A message with parts the
// phone has only a thumbnail for, or none yet, or one already handled, is
// left to the next pass: a push must never store a smaller copy over a full
// one a pass stored.
func (p *pusher) media(ctx context.Context, msg *gmproto.Message) ([]mediaRecord, bool) {
	var ids []string
	ready := true
	for _, part := range msg.GetMessageInfo() {
		mc, ok := part.GetData().(*gmproto.MessageInfo_MediaContent)
		if !ok {
			continue
		}
		media := mc.MediaContent
		ids = append(ids, media.GetMediaID())
		ready = ready && media.GetMediaID() != "" && len(media.GetDecryptionKey()) > 0
	}
	if len(ids) == 0 {
		return nil, true
	}
	if p.mediaDir == "" || !ready || toMillis(msg.GetTimestamp()) < p.mediaSinceMs {
		return nil, false
	}
	key := strings.Join(ids, "\x00")
	if done, seen := p.downloaded[msg.GetMessageID()]; seen && done == key {
		return nil, false
	}
	records := downloadMedia(ctx, p.log, p.cli.DownloadMedia, p.mediaDir, msg, nil)
	for _, record := range records {
		if record.Status != "stored" {
			// Stored as failed now; the next push or pass downloads it again.
			return records, true
		}
	}
	p.downloaded[msg.GetMessageID()] = key
	return records, true
}

// pushQueue hands events from libgm's goroutine to the pusher without ever
// blocking libgm. An event that does not fit asks Timeline for a catch-up
// pass instead.
type pushQueue struct {
	events chan any
	out    *serveOutput
}

func (q *pushQueue) offer(rawEvt any) {
	switch rawEvt.(type) {
	case *libgm.WrappedMessage, *gmproto.Conversation:
	default:
		return
	}
	select {
	case q.events <- rawEvt:
	default:
		q.out.status("catch_up", "push_overflow")
	}
}

// ---- main loop ------------------------------------------------------------

func runServe(log zerolog.Logger, args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	mediaDir := fs.String("media", "", "download pushed messages' media into this directory (default: mark it pending)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *mediaDir != "" {
		if err := os.MkdirAll(*mediaDir, 0o700); err != nil {
			return err
		}
	}

	out := &serveOutput{enc: json.NewEncoder(os.Stdout)}
	life := newServeLifecycle(out)
	queue := &pushQueue{events: make(chan any, 1024), out: out}
	started := time.Now()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cli, sess, _, err := connectFromSession(ctx, log, sessionHooks{
		configure: func(cli *libgm.Client) { cli.SetPingInterval(servePingInterval) },
		onEvent: func(evt any) {
			life.handle(evt)
			queue.offer(evt)
		},
	})
	if err != nil {
		if isClosed(life.repair) || errors.Is(err, errLoggedOut) || errors.Is(err, errSessionRejected) {
			_ = out.write(statusT{Status: "repair_needed"})
			return errRepairNeeded
		}
		return err
	}
	var sessionMu sync.Mutex
	saveSession := func() {
		sessionMu.Lock()
		defer sessionMu.Unlock()
		// Deleting session.json is how a user unpairs; do not write it back.
		if _, err := os.Stat(sessionFile); errors.Is(err, os.ErrNotExist) {
			log.Warn().Msg("session.json was removed; not saving the session")
			return
		}
		if err := writeSession(sess); err != nil {
			log.Error().Err(err).Msg("Failed to save session")
		}
	}
	life.markReady()
	log.Info().Dur("ping_interval", servePingInterval).Msg("Serving")

	var workers sync.WaitGroup
	workers.Add(2)
	go func() {
		defer workers.Done()
		saveOnRefresh(ctx, life.tokenRefreshed, saveSession)
	}()
	go func() {
		defer workers.Done()
		p := newPusher(cli, out, log, *mediaDir, started.Add(-pushMediaWindow).UnixMilli())
		for {
			select {
			case <-ctx.Done():
				return
			case evt := <-queue.events:
				p.handle(ctx, evt)
			}
		}
	}()

	commands := &commandLoop{out: out, runner: clientPasses{log: log, cli: cli}, log: log}
	stdinDone := make(chan error, 1)
	go func() { stdinDone <- readCommands(ctx, os.Stdin, commands) }()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	var result error
	select {
	case sig := <-signals:
		log.Info().Str("signal", sig.String()).Msg("Stopping")
	case err := <-stdinDone:
		// Timeline closes stdin when it stops listening, or dies.
		if err != nil {
			log.Error().Err(err).Msg("Command input failed")
			result = err
		} else {
			log.Info().Msg("Command input closed, stopping")
		}
	case <-life.repair:
		result = errRepairNeeded
	}

	commands.close()
	cancel()
	finished := make(chan struct{})
	go func() {
		commands.done.Wait()
		workers.Wait()
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(shutdownGrace):
		log.Warn().Msg("Pass or push still running at shutdown")
	}
	cli.Disconnect()
	saveSession()
	out.flushStatuses()
	if errors.Is(result, errRepairNeeded) {
		_ = out.write(statusT{Status: "repair_needed"})
	}
	return result
}

// saveOnRefresh saves the session each time libgm refreshes its token, so a
// crash later cannot lose it; the bridge does the same.
func saveOnRefresh(ctx context.Context, refreshed <-chan struct{}, save func()) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-refreshed:
			save()
		}
	}
}

// readCommands handles one command per line until input ends.
func readCommands(ctx context.Context, r io.Reader, commands *commandLoop) error {
	scanner := bufio.NewScanner(r)
	// A cursor map for thousands of conversations is one long line.
	scanner.Buffer(make([]byte, 64*1024), 64*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}
		if err := commands.handle(ctx, line); err != nil {
			return err
		}
	}
	return scanner.Err()
}
