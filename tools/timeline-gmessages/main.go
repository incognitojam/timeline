// Command timeline-gmessages is the Google Messages sidecar for Timeline's
// google-messages sync source. It wraps Beeper's libgm (the reverse-engineered
// Google Messages for Web protocol): Timeline runs `dump` as a one-shot
// subprocess and imports the JSONL it prints (src/platforms/google-messages).
//
// It never sends messages or mutates anything on the account: it lists
// conversations, pages message history, lists contacts, and optionally
// downloads media. Output is newline-delimited JSON (JSONL) on stdout —
// conversation records always precede their messages — while human-readable
// logs go to stderr.
//
// Subcommands:
//
//	pair    Read cookies.txt, pair with the phone (prints an emoji to confirm
//	        on the device), and write session.json.
//	dump    Load session.json, connect, and stream conversations, messages and
//	        contacts as JSONL. Flags: -since, -folder, -max-messages, -media.
//	watch   Load session.json, connect, and log events until interrupted.
//
// See README.md for pairing and the JSONL contract.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/util/exhttp"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

const (
	exitPhoneUnresponsive = 4
	sessionFile           = "session.json"
	sessionLockFile       = "session.lock"
	cookiesFile           = "cookies.txt"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	args := os.Args[2:]

	log := newLogger()

	var run func() error
	switch cmd {
	case "pair":
		run = func() error { return runPair(log) }
	case "dump":
		run = func() error { return runDump(log, args) }
	case "watch":
		run = func() error { return runWatch(log) }
	case "serve":
		run = func() error { return runServe(log, args) }
	case "-h", "--help", "help":
		usage()
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n", cmd)
		usage()
		os.Exit(2)
	}
	lock, err := lockSession(sessionLockFile)
	if err == nil {
		err = run()
		lock.Close()
	}
	if errors.Is(err, libgm.ErrPhoneNotResponding) {
		log.Info().Msg("Phone not responding")
		os.Exit(exitPhoneUnresponsive)
	}
	if errors.Is(err, errRepairNeeded) {
		log.Error().Err(err).Msg("Command failed")
		os.Exit(exitRepairNeeded)
	}
	if err != nil {
		log.Fatal().Err(err).Msg("Command failed")
	}
}

var errLoggedOut = errors.New("session logged out — delete session.json and re-pair")

var errSessionRejected = errors.New("the pairing's credentials were rejected")

var errSessionBusy = errors.New("another timeline-gmessages process is using this session (" + sessionLockFile + " is locked)")

// lockSession takes an exclusive lock that the process holds for as long as it
// uses the session. Every connection made from one session.json is the same
// device to Google, so a second process would receive replies meant for the
// first. The lock is on its own file because writeSession replaces
// session.json by rename, and the kernel releases it however the process ends.
func lockSession(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errSessionBusy
		}
		return nil, fmt.Errorf("lock %s: %w", path, err)
	}
	return f, nil
}

func usage() {
	fmt.Fprint(os.Stderr, `timeline-gmessages — Google Messages sidecar for Timeline

Usage:
  timeline-gmessages pair              Pair using ./cookies.txt, write ./session.json
  timeline-gmessages dump [flags]      Stream conversations + messages as JSONL to stdout
  timeline-gmessages watch             Connect and log events until Ctrl-C
  timeline-gmessages serve [-media DIR] Stay connected for Timeline's live listener (protocol in README.md)

dump flags:
  -since MS         Only messages at/after this Unix-ms timestamp; skip idle conversations (default 0 = all)
  -cursors PATH     JSON {"<conversation id>": <unix ms>} overriding -since per conversation ("-" = stdin)
  -max-messages N   Stop paging each conversation after ~N messages (0 = all, default 0)
  -media DIR        Download message media into DIR (default: skip media)
  -existing-media PATH  JSON manifest of stored attachments to verify and reuse
  -conversation ID  Read one native conversation with its current participants and folder
  -folder inbox|archive|spam|all   Which folders to dump (default all, including spam & blocked)

Files (in the working directory):
  cookies.txt   INPUT for pair: paste of devtools "Copy as cURL" (or Cookie header, or JSON)
  session.json   Session state written by pair, read by dump/watch (secret — gitignored)
  session.lock   Held by the running command; a second command on the same session exits at once
`)
}

// newLogger defaults to info level: libgm logs full decrypted response
// payloads (real message content) at debug. Set GMESSAGES_DEBUG=1 to opt in.
func newLogger() zerolog.Logger {
	level := zerolog.InfoLevel
	if os.Getenv("GMESSAGES_DEBUG") != "" {
		level = zerolog.DebugLevel
	}
	return zerolog.New(zerolog.NewConsoleWriter(func(w *zerolog.ConsoleWriter) {
		w.Out = os.Stderr
		w.TimeFormat = time.Stamp
	})).Level(level).With().Timestamp().Logger()
}

// ---- pair -----------------------------------------------------------------

func runPair(log zerolog.Logger) error {
	if _, err := os.Stat(sessionFile); err == nil {
		return fmt.Errorf("%s already exists; delete it to re-pair", sessionFile)
	}

	cookies, err := readCookies(cookiesFile)
	if err != nil {
		return err
	}
	sess := libgm.NewAuthData()
	sess.SetCookies(cookies)

	cli := libgm.NewClient(sess, nil, log, exhttp.SensibleClientSettings)
	defer cli.Disconnect()
	cli.SetEventHandler(func(evt any) {
		switch evt.(type) {
		case *events.GaiaLoggedOut:
			log.Error().Msg("Logged out during pairing — cookies rejected")
		default:
			log.Debug().Type("event", evt).Msg("event")
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return pair(ctx, log, cli, sess)
}

type pairingClient interface {
	StartGaiaPairing(context.Context, context.Context, *libgm.BotGuardToken) (string, *libgm.PairingSession, error)
	FinishGaiaPairing(context.Context, *libgm.PairingSession) (string, error)
}

func pair(ctx context.Context, log zerolog.Logger, cli pairingClient, sess *libgm.AuthData) error {
	log.Info().Msg("Starting pairing — confirm the matching emoji on your phone")
	emoji, pairing, err := cli.StartGaiaPairing(ctx, ctx, nil)
	if err != nil {
		return fmt.Errorf("pairing failed: %w", err)
	}
	fmt.Fprintf(os.Stderr, "\n  Confirm this on your phone:  %s\n\n", emoji)
	if _, err := cli.FinishGaiaPairing(ctx, pairing); err != nil {
		return fmt.Errorf("pairing failed: %w", err)
	}
	log.Info().Msg("Pairing successful — writing session.json")
	return writeSession(sess)
}

// ---- dump -----------------------------------------------------------------

func runDump(log zerolog.Logger, args []string) error {
	fs := flag.NewFlagSet("dump", flag.ContinueOnError)
	maxMessages := fs.Int("max-messages", 0, "stop paging each conversation after ~N messages (0 = all)")
	mediaDir := fs.String("media", "", "download media into this directory (default: skip)")
	existingMediaPath := fs.String("existing-media", "", "JSON file of stored full-size media candidates by message ID and media ID")
	target := fs.String("conversation", "", "read only this native conversation ID")
	folderArg := fs.String("folder", "all", "inbox|archive|spam|all")
	sinceMs := fs.Int64("since", 0, "only emit messages at/after this Unix-ms timestamp; skip conversations idle before it (0 = everything)")
	cursorsPath := fs.String("cursors", "", "JSON object of conversation id -> Unix-ms cursor, overriding -since per conversation (\"-\" = stdin)")
	listUntilMs := fs.Int64("list-until", 0, "stop listing a folder after a page entirely older than this Unix-ms timestamp (0 = list everything)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	knownMedia, err := readExistingMedia(*existingMediaPath)
	if err != nil {
		return err
	}
	folders, err := parseFolders(*folderArg)
	if err != nil {
		return err
	}
	cursors, err := readCursors(*cursorsPath)
	if err != nil {
		return err
	}
	if *mediaDir != "" {
		if err := os.MkdirAll(*mediaDir, 0o700); err != nil {
			return err
		}
	}

	ctx := context.Background()
	cli, sess, contacts, err := connectFromSession(ctx, log, sessionHooks{})
	if err != nil {
		return err
	}
	defer func() {
		cli.Disconnect()
		_ = writeSession(sess) // persist refreshed tokens/cookies
	}()

	emit := json.NewEncoder(os.Stdout).Encode
	pass := passOptions{
		folders:     folders,
		cursors:     cursors,
		sinceMs:     *sinceMs,
		maxMessages: *maxMessages,
		listUntilMs: *listUntilMs,
		mediaDir:    *mediaDir,
		knownMedia:  knownMedia,
	}
	if *target != "" {
		return runConversationPass(ctx, log, cli, emit, *target, pass)
	}
	return runFolderPass(ctx, log, cli, emit, contacts, pass)
}

// emitFunc writes one JSONL record.
type emitFunc func(record any) error

// passOptions selects what a pass reads; the zero value of each field means
// everything (see the dump flags).
type passOptions struct {
	folders     []gmproto.ListConversationsRequest_Folder
	cursors     map[string]int64
	sinceMs     int64
	maxMessages int
	listUntilMs int64
	mediaDir    string
	knownMedia  existingMedia
}

// runConversationPass reads one native conversation with its current
// participants and folder.
func runConversationPass(ctx context.Context, log zerolog.Logger, cli *libgm.Client, emit emitFunc, target string, o passOptions) error {
	conv, err := withRetries(ctx, log, "GetConversation", func() (*gmproto.Conversation, error) {
		return cli.GetConversation(ctx, target)
	})
	if err != nil {
		return err
	}
	if conv.GetConversationID() != target {
		return fmt.Errorf("requested conversation was not returned")
	}
	rec, err := targetConversationRecord(conv)
	if err != nil {
		return err
	}
	if err := emit(rec); err != nil {
		return err
	}
	since := o.sinceMs
	if cursor, ok := o.cursors[target]; ok {
		since = cursor
	}
	n, err := dumpMessages(ctx, log, cli, emit, target, 0, since, o.mediaDir, o.knownMedia)
	if err != nil {
		return err
	}
	return emit(conversationDoneT{Kind: "conversation_done", ID: target, Messages: n})
}

// runFolderPass emits the contacts, then every conversation in the folders
// that moved since its cursor, each followed by its completion record.
// contacts may already have been listed by the readiness probe.
func runFolderPass(ctx context.Context, log zerolog.Logger, cli *libgm.Client, emit emitFunc, contacts *gmproto.ListContactsResponse, o passOptions) error {
	// Contacts first — cheap, and useful for mapping participant IDs to names.
	if contacts == nil {
		var err error
		if contacts, err = cli.ListContacts(ctx, ""); err != nil {
			if errors.Is(err, libgm.ErrPhoneNotResponding) {
				return err
			}
			log.Warn().Err(err).Msg("ListContacts failed")
			contacts = nil
		}
	}
	if contacts != nil {
		for _, c := range contacts.GetContacts() {
			_ = emit(contactRecord(c))
		}
		log.Info().Int("count", len(contacts.GetContacts())).Msg("Dumped contacts")
	}

	seen := map[string]bool{}
	var totalConvs, totalMsgs, idleConvs, failedConvs int
	for _, folder := range o.folders {
		conversations, err := listConversations(ctx, log, cli.ListConversations, folder, o.listUntilMs)
		if err != nil {
			return fmt.Errorf("list conversations (%v): %w", folder, err)
		}

		for _, conv := range conversations {
			if err := ctx.Err(); err != nil {
				return err
			}
			convID := conv.GetConversationID()
			if seen[convID] {
				continue
			}
			seen[convID] = true
			since := o.sinceMs
			if c, ok := o.cursors[convID]; ok {
				since = c
			}
			if since > 0 && conv.GetLastMessageTimestamp() > 0 && toMillis(conv.GetLastMessageTimestamp()) < since {
				idleConvs++
				continue
			}
			totalConvs++

			_ = emit(conversationRecord(conv, folder))

			n, err := dumpMessages(ctx, log, cli, emit, convID, o.maxMessages, since, o.mediaDir, o.knownMedia)
			totalMsgs += n
			if err != nil {
				if errors.Is(err, libgm.ErrPhoneNotResponding) {
					return err
				}
				// The consumer must not advance this conversation's cursor:
				// pages older than the failure were never fetched.
				failedConvs++
				log.Warn().Err(err).Str("conversation", convID).Msg("Failed to fully page conversation")
				_ = emit(conversationErrorT{Kind: "conversation_error", ID: convID, Error: err.Error()})
				continue
			}
			_ = emit(conversationDoneT{Kind: "conversation_done", ID: convID, Messages: n})
			log.Info().Str("conversation", convID).Str("name", conv.GetName()).Int("messages", n).Msg("Dumped conversation")
		}
	}
	log.Info().Int("conversations", totalConvs).Int("idle_skipped", idleConvs).Int("failed", failedConvs).Int("messages", totalMsgs).Msg("Dump complete")
	return nil
}

// conversationPageSize keeps each list request well inside libgm's 60s wait
// for the phone, which takes about 0.2s per conversation it returns.
const conversationPageSize = 25

// listConversations follows the phone's conversation-list cursor, newest
// activity first, until it runs out or a whole page is older than listUntilMs
// (0 = list everything).
func listConversations(
	ctx context.Context,
	log zerolog.Logger,
	list func(context.Context, *gmproto.ListConversationsRequest) (*gmproto.ListConversationsResponse, error),
	folder gmproto.ListConversationsRequest_Folder,
	listUntilMs int64,
) ([]*gmproto.Conversation, error) {
	var all []*gmproto.Conversation
	var cursor *gmproto.Cursor
	for page := 1; ; page++ {
		resp, err := withRetries(ctx, log, "ListConversations", func() (*gmproto.ListConversationsResponse, error) {
			return list(ctx, &gmproto.ListConversationsRequest{
				Count:  conversationPageSize,
				Folder: folder,
				Cursor: cursor,
			})
		})
		if err != nil {
			return all, err
		}
		conversations := resp.GetConversations()
		all = append(all, conversations...)
		next := resp.GetCursor()
		exhausted := len(conversations) == 0 || next == nil || next.GetLastItemID() == ""
		if exhausted || pageOlderThan(conversations, listUntilMs) {
			log.Info().Str("folder", folder.String()).Int("pages", page).Int("count", len(all)).Bool("complete", exhausted).Msg("Listed conversations")
			return all, nil
		}
		cursor = next
	}
}

// pageOlderThan reports whether every dated conversation on a page predates
// cutoffMs. Conversations without a timestamp say nothing about the list's
// position, so a page holding only those does not count.
func pageOlderThan(conversations []*gmproto.Conversation, cutoffMs int64) bool {
	if cutoffMs <= 0 {
		return false
	}
	dated := false
	for _, conversation := range conversations {
		timestamp := conversation.GetLastMessageTimestamp()
		if timestamp == 0 {
			continue
		}
		if toMillis(timestamp) >= cutoffMs {
			return false
		}
		dated = true
	}
	return dated
}

// readCursors loads the per-conversation cursor map ("-" = stdin, "" = none).
func readCursors(path string) (map[string]int64, error) {
	cursors := map[string]int64{}
	if path == "" {
		return cursors, nil
	}
	var r io.Reader = os.Stdin
	if path != "-" {
		f, err := os.Open(path)
		if err != nil {
			return nil, fmt.Errorf("open cursors: %w", err)
		}
		defer f.Close()
		r = f
	}
	if err := json.NewDecoder(r).Decode(&cursors); err != nil {
		return nil, fmt.Errorf("parse cursors: %w", err)
	}
	return cursors, nil
}

// retryBaseDelay scales the wait between attempts in withRetries.
var retryBaseDelay = 2 * time.Second

// withRetries retries transient request failures (phone-proxied requests drop
// occasionally) before giving up. A cancelled ctx ends the retries at once.
func withRetries[T any](ctx context.Context, log zerolog.Logger, operation string, request func() (T, error)) (T, error) {
	const attempts = 3
	var resp T
	var err error
	for attempt := 1; attempt <= attempts; attempt++ {
		resp, err = request()
		if err == nil || ctx.Err() != nil || errors.Is(err, libgm.ErrPhoneNotResponding) {
			return resp, err
		}
		if attempt < attempts {
			delay := time.Duration(attempt*attempt) * retryBaseDelay
			log.Warn().Err(err).Str("operation", operation).Int("attempt", attempt).Dur("retry_in", delay).Msg("Phone request failed, retrying")
			select {
			case <-ctx.Done():
				return resp, ctx.Err()
			case <-time.After(delay):
			}
		}
	}
	return resp, err
}

// dumpMessages pages one conversation from newest to oldest following the
// response cursor, emitting one JSONL record per message at/after sinceMs
// (0 = no bound). It returns the number of messages emitted.
// messageClient is the part of libgm's client dumpMessages uses.
type messageClient interface {
	FetchMessages(ctx context.Context, conversationID string, count int64, cursor *gmproto.Cursor) (*gmproto.ListMessagesResponse, error)
	DownloadMedia(ctx context.Context, mediaID string, key []byte) (io.ReadCloser, error)
}

func dumpMessages(ctx context.Context, log zerolog.Logger, cli messageClient, emit emitFunc, convID string, maxMessages int, sinceMs int64, mediaDir string, knownMedia existingMedia) (int, error) {
	const pageSize = 100
	var cursor *gmproto.Cursor
	var count int
	for {
		resp, err := withRetries(ctx, log, "FetchMessages", func() (*gmproto.ListMessagesResponse, error) {
			return cli.FetchMessages(ctx, convID, pageSize, cursor)
		})
		if err != nil {
			return count, err
		}
		msgs := resp.GetMessages()
		if len(msgs) == 0 {
			return count, ctx.Err()
		}
		reachedSince := false
		for _, msg := range msgs {
			if sinceMs > 0 && toMillis(msg.GetTimestamp()) < sinceMs {
				reachedSince = true
				continue
			}
			rec := messageRecord(msg)
			if mediaDir != "" {
				rec.Media = downloadMedia(ctx, log, cli.DownloadMedia, mediaDir, msg, knownMedia)
			}
			if err := emit(rec); err != nil {
				return count, err
			}
			count++
		}
		// A cancelled pass may have failed this page's downloads, so the
		// conversation must not count as complete.
		if err := ctx.Err(); err != nil {
			return count, err
		}
		if reachedSince || (maxMessages > 0 && count >= maxMessages) {
			return count, nil
		}
		next := resp.GetCursor()
		if next == nil || next.GetLastItemID() == "" {
			return count, nil
		}
		cursor = next
	}
}

// downloadMedia downloads any attachment parts of a message into mediaDir and
// returns their metadata. Google stores a thumbnail beside every attachment,
// under its own media ID and key; when the phone unlocks only that one, it is
// downloaded instead so the part is not lost entirely. The record's status says
// which copy landed on disk.
func downloadMedia(ctx context.Context, log zerolog.Logger, download func(context.Context, string, []byte) (io.ReadCloser, error), mediaDir string, msg *gmproto.Message, knownMedia existingMedia) []mediaRecord {
	var out []mediaRecord
	for _, part := range msg.GetMessageInfo() {
		mc, ok := part.GetData().(*gmproto.MessageInfo_MediaContent)
		if !ok {
			continue
		}
		media := mc.MediaContent
		rec := mediaRecord{
			MediaID:  media.GetMediaID(),
			Name:     media.GetMediaName(),
			MimeType: media.GetMimeType(),
			Format:   media.GetFormat().String(),
			Size:     media.GetSize(),
			Width:    media.GetDimensions().GetWidth(),
			Height:   media.GetDimensions().GetHeight(),
		}
		if size, ok := knownMedia.verified(msg.GetMessageID(), media.GetMediaID()); ok {
			rec.Status = "cached"
			rec.Size = size
			out = append(out, rec)
			continue
		}
		id, key := media.GetMediaID(), media.GetDecryptionKey()
		status := "stored"
		if id == "" || len(key) == 0 {
			id, key = media.GetThumbnailMediaID(), media.GetThumbnailDecryptionKey()
			status = "thumbnail"
		}
		if id == "" || len(key) == 0 {
			rec.Status = "unavailable"
			out = append(out, rec)
			continue
		}
		path := filepath.Join(mediaDir, mediaFileName(id, media.GetMediaName()))
		size, err := downloadMediaFile(ctx, download, id, key, path)
		if err != nil {
			log.Warn().Err(err).Str("media_id", id).Str("copy", status).Str("path", path).Msg("Media download failed")
			rec.Status = "failed"
		} else {
			rec.Status = status
			rec.Path = path
			rec.Size = size
		}
		out = append(out, rec)
	}
	return out
}

// mediaFileName names a staged download after the media ID it came from, which
// can contain "/" — flatten so everything lands directly in mediaDir.
func mediaFileName(mediaID, mediaName string) string {
	name := strings.ReplaceAll(mediaID, "/", "_")
	if mediaName != "" {
		name += "-" + filepath.Base(mediaName)
	}
	return name
}

// downloadMediaFile streams one decrypted attachment to path and returns the
// number of bytes written.
func downloadMediaFile(ctx context.Context, download func(context.Context, string, []byte) (io.ReadCloser, error), mediaID string, key []byte, path string) (int64, error) {
	body, err := download(ctx, mediaID, key)
	if err != nil {
		return 0, err
	}
	defer body.Close()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	size, err := io.Copy(f, body)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return size, err
}

// ---- watch ----------------------------------------------------------------

func runWatch(log zerolog.Logger) error {
	cli, sess, _, err := connectFromSession(context.Background(), log, sessionHooks{})
	if err != nil {
		return err
	}
	defer func() {
		cli.Disconnect()
		_ = writeSession(sess)
	}()

	log.Info().Msg("Watching for events — Ctrl-C to stop")
	c := make(chan os.Signal, 1)
	signal.Notify(c, os.Interrupt, syscall.SIGTERM)
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	start := time.Now()
	for {
		select {
		case <-c:
			log.Info().Str("uptime", time.Since(start).Round(time.Second).String()).Msg("Interrupt — exiting")
			return nil
		case <-ticker.C:
			log.Info().
				Str("uptime", time.Since(start).Round(time.Second).String()).
				Bool("connected", cli.IsConnected()).
				Msg("Still watching")
		}
	}
}

// ---- shared connect + event handling --------------------------------------

// sessionEvents turns libgm events into the two signals connectFromSession
// waits for, and logs the rest.
type sessionEvents struct {
	log                   zerolog.Logger
	ready, loggedOut      chan struct{}
	readyOnce, logoutOnce sync.Once
	// onEvent, when set, sees every event after it is logged.
	onEvent func(any)
}

func newSessionEvents(log zerolog.Logger, onEvent func(any)) *sessionEvents {
	return &sessionEvents{log: log, ready: make(chan struct{}), loggedOut: make(chan struct{}), onEvent: onEvent}
}

func (s *sessionEvents) handle(rawEvt any) {
	log := s.log
	switch evt := rawEvt.(type) {
	case *gmproto.UserAlertEvent:
		// libgm delivers alerts as the raw proto (event_handler.go), never as
		// events.BrowserActive. BROWSER_ACTIVE answers the SetActiveSession
		// request postConnect sends once the long poll is open.
		log.Debug().Str("alert", evt.GetAlertType().String()).Msg("User alert")
		if evt.GetAlertType() == gmproto.AlertType_BROWSER_ACTIVE {
			log.Info().Msg("Browser active — session is live")
			s.readyOnce.Do(func() { close(s.ready) })
		}
	case *events.AuthTokenRefreshed:
		log.Debug().Msg("Auth token refreshed")
	case *events.GaiaLoggedOut:
		log.Error().Msg("Session logged out — re-pair required")
		s.logoutOnce.Do(func() { close(s.loggedOut) })
	case *events.PhoneNotResponding:
		log.Warn().Msg("Phone not responding (is it online?)")
	case *events.PhoneRespondingAgain:
		log.Info().Msg("Phone responding again")
	case *events.ListenFatalError:
		log.Error().Err(evt.Error).Msg("Fatal listen error")
	case *events.ListenTemporaryError:
		log.Warn().Err(evt.Error).Msg("Temporary listen error")
	case *libgm.WrappedMessage:
		log.Info().Str("conversation", evt.GetConversationID()).Str("message", evt.GetMessageID()).Msg("Incoming message event")
		log.Debug().
			Str("conversation", evt.GetConversationID()).
			Str("message", evt.GetMessageID()).
			Str("status", evt.GetMessageStatus().GetStatus().String()).
			Str("direction", statusDirection(evt.GetMessageStatus().GetStatus())).
			Msg("Message event")
	case *gmproto.Conversation:
		log.Debug().Str("conversation", evt.GetConversationID()).Msg("Conversation event")
	default:
		log.Debug().Type("event", evt).Msg("event")
	}
	if s.onEvent != nil {
		s.onEvent(rawEvt)
	}
}

func isClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// sessionHooks let a long-lived command adjust the client before it connects
// and see every event. The zero value is what dump and watch use.
type sessionHooks struct {
	configure func(*libgm.Client)
	onEvent   func(any)
}

// connectFromSession loads session.json, connects, and blocks until the client
// is usable (or logs out / times out). The returned AuthData is the live
// session and should be re-persisted on exit to keep refreshed tokens.
//
// Readiness is the BROWSER_ACTIVE alert. If it doesn't arrive, confirm the
// session with a real request (ListContacts), re-setting the active session
// between attempts like the bridge's hackyResetActive. The probe's contacts
// are returned so dump need not list them again; they are nil when the
// alert arrived.
func connectFromSession(ctx context.Context, log zerolog.Logger, hooks sessionHooks) (*libgm.Client, *libgm.AuthData, *gmproto.ListContactsResponse, error) {
	sess, err := readSession(sessionFile)
	if err != nil {
		return nil, nil, nil, err
	}
	cli := libgm.NewClient(sess, nil, log, exhttp.SensibleClientSettings)
	if hooks.configure != nil {
		hooks.configure(cli)
	}
	evts := newSessionEvents(log, hooks.onEvent)
	cli.SetEventHandler(evts.handle)

	// libgm's Connect fails only when the token refresh was rejected.
	if err := cli.Connect(ctx); err != nil {
		return nil, nil, nil, fmt.Errorf("connect: %w: %w", errSessionRejected, err)
	}

	var probeErr error
	for attempt := 1; attempt <= 3; attempt++ {
		select {
		case <-evts.ready:
		case <-evts.loggedOut:
		case <-time.After(5 * time.Second):
		}
		// Check logout first: a select picks at random when both are closed.
		if isClosed(evts.loggedOut) {
			cli.Disconnect()
			return nil, nil, nil, errLoggedOut
		}
		if isClosed(evts.ready) {
			return cli, sess, nil, nil
		}
		var contacts *gmproto.ListContactsResponse
		if contacts, probeErr = cli.ListContacts(ctx, ""); probeErr == nil {
			log.Info().Int("attempt", attempt).Msg("Session probe succeeded")
			return cli, sess, contacts, nil
		}
		// An inactive session times out like an offline phone, so re-set it once before giving up.
		if attempt > 1 && errors.Is(probeErr, libgm.ErrPhoneNotResponding) {
			break
		}
		log.Warn().Err(probeErr).Int("attempt", attempt).Msg("Session probe failed, re-setting active session")
		if err := cli.SetActiveSession(ctx); err != nil {
			log.Warn().Err(err).Msg("SetActiveSession failed")
		}
	}
	cli.Disconnect()
	return nil, nil, nil, fmt.Errorf("session unusable (is the phone online?): %w", probeErr)
}

// ---- JSONL record shapes --------------------------------------------------
//
// The contract consumed by src/platforms/google-messages/parser.ts.

// Google timestamps are microseconds; the JSONL carries milliseconds.
func toMillis(micros int64) int64 { return micros / 1000 }

type conversationRecordT struct {
	Kind         string              `json:"kind"` // "conversation"
	ID           string              `json:"id"`
	Name         string              `json:"name,omitempty"`
	Folder       string              `json:"folder"`
	IsGroup      bool                `json:"is_group"`
	Type         string              `json:"type"` // SMS / RCS / ...
	Participants []participantRecord `json:"participants"`
	LastTS       int64               `json:"last_message_ts_ms,omitempty"`
}

// Emitted after a conversation's pages are exhausted; the consumer may
// advance that conversation's cursor.
type conversationDoneT struct {
	Kind     string `json:"kind"` // "conversation_done"
	ID       string `json:"id"`
	Messages int    `json:"messages"`
}

// Emitted when a conversation could not be fully paged even after retries.
type conversationErrorT struct {
	Kind  string `json:"kind"` // "conversation_error"
	ID    string `json:"id"`
	Error string `json:"error"`
}

type participantRecord struct {
	ParticipantID string `json:"participant_id"`
	Number        string `json:"number,omitempty"`
	Name          string `json:"name,omitempty"`
	IsMe          bool   `json:"is_me"`
	// Conversations list stale/alternate identities for the same number as
	// invisible participants alongside the visible one.
	Visible bool `json:"visible"`
}

type messageRecordT struct {
	Kind           string           `json:"kind"` // "message"
	ID             string           `json:"id"`
	ConversationID string           `json:"conversation_id"`
	TimestampMS    int64            `json:"timestamp_ms"`
	Direction      string           `json:"direction"` // incoming | outgoing | system | unknown
	Status         string           `json:"status,omitempty"`
	MessageType    string           `json:"message_type"`
	SenderID       string           `json:"sender_participant_id,omitempty"`
	SenderNumber   string           `json:"sender_number,omitempty"`
	SenderName     string           `json:"sender_name,omitempty"`
	Text           string           `json:"text,omitempty"`
	Subject        string           `json:"subject,omitempty"`
	ReplyTo        string           `json:"reply_to,omitempty"`
	Reactions      []reactionRecord `json:"reactions,omitempty"`
	Media          []mediaRecord    `json:"media,omitempty"`
	// Set only by serve: an early copy of the message, good for updating a
	// stored one but not for storing it (see the importer).
	UpdateOnly bool `json:"update_only,omitempty"`
}

// reactionRecord is one reaction entry on a message. The phone may list several
// people on one entry or give each their own.
type reactionRecord struct {
	// The phone's emoji, else the standard one for Type. An EMOTIFY reaction has
	// a UUID here instead: its image is only addressed by content:// and file://
	// URIs local to the phone, so there is nothing else worth emitting for it.
	Emoji          string   `json:"emoji"`
	Type           string   `json:"type"`
	ParticipantIDs []string `json:"participant_ids"`
}

type mediaRecord struct {
	MediaID  string `json:"media_id"`
	Name     string `json:"name,omitempty"`
	MimeType string `json:"mime_type,omitempty"`
	Format   string `json:"format,omitempty"`
	// Bytes written once a copy is on disk, otherwise the size the phone declared.
	Size int64 `json:"size,omitempty"`
	// Dimensions of the full-size image as the phone declared them, whichever copy was downloaded.
	Width  int64  `json:"width,omitempty"`
	Height int64  `json:"height,omitempty"`
	Status string `json:"status,omitempty"` // stored | thumbnail | cached | failed | unavailable
	Path   string `json:"path,omitempty"`
}

type contactRecordT struct {
	Kind      string `json:"kind"` // "contact"
	ID        string `json:"participant_id"`
	ContactID string `json:"contact_id,omitempty"`
	Name      string `json:"name,omitempty"`
	Number    string `json:"number,omitempty"`
}

func targetConversationRecord(conv *gmproto.Conversation) (conversationRecordT, error) {
	var folder gmproto.ListConversationsRequest_Folder
	switch conv.GetStatus() {
	case gmproto.ConversationStatus_ACTIVE:
		folder = gmproto.ListConversationsRequest_INBOX
	case gmproto.ConversationStatus_ARCHIVED, gmproto.ConversationStatus_KEEP_ARCHIVED:
		folder = gmproto.ListConversationsRequest_ARCHIVE
	case gmproto.ConversationStatus_SPAM_FOLDER, gmproto.ConversationStatus_BLOCKED_FOLDER:
		folder = gmproto.ListConversationsRequest_SPAM_BLOCKED
	default:
		return conversationRecordT{}, fmt.Errorf("unsupported conversation status: %v", conv.GetStatus())
	}
	return conversationRecord(conv, folder), nil
}

func conversationRecord(c *gmproto.Conversation, folder gmproto.ListConversationsRequest_Folder) conversationRecordT {
	parts := make([]participantRecord, 0, len(c.GetParticipants()))
	for _, p := range c.GetParticipants() {
		num := p.GetID().GetNumber()
		if num == "" {
			num = p.GetFormattedNumber()
		}
		parts = append(parts, participantRecord{
			ParticipantID: p.GetID().GetParticipantID(),
			Number:        num,
			Name:          p.GetFullName(),
			IsMe:          p.GetIsMe(),
			Visible:       p.GetIsVisible(),
		})
	}
	return conversationRecordT{
		Kind:         "conversation",
		ID:           c.GetConversationID(),
		Name:         c.GetName(),
		Folder:       folder.String(),
		IsGroup:      c.GetIsGroupChat(),
		Type:         c.GetType().String(),
		Participants: parts,
		LastTS:       toMillis(c.GetLastMessageTimestamp()),
	}
}

func messageRecord(m *gmproto.Message) messageRecordT {
	var text strings.Builder
	for _, part := range m.GetMessageInfo() {
		if mc, ok := part.GetData().(*gmproto.MessageInfo_MessageContent); ok {
			if text.Len() > 0 {
				text.WriteByte('\n')
			}
			text.WriteString(mc.MessageContent.GetContent())
		}
	}
	sender := m.GetSenderParticipant()
	return messageRecordT{
		Kind:           "message",
		ID:             m.GetMessageID(),
		ConversationID: m.GetConversationID(),
		TimestampMS:    toMillis(m.GetTimestamp()),
		Direction:      direction(m),
		Status:         m.GetMessageStatus().GetStatus().String(),
		MessageType:    messageKind(m.GetType()),
		SenderID:       m.GetParticipantID(),
		SenderNumber:   sender.GetID().GetNumber(),
		SenderName:     sender.GetFullName(),
		Text:           text.String(),
		Subject:        m.GetSubject(),
		ReplyTo:        m.GetReplyMessage().GetMessageID(),
		Reactions:      reactionRecords(m.GetReactions()),
	}
}

func reactionRecords(entries []*gmproto.ReactionEntry) []reactionRecord {
	var records []reactionRecord
	for _, entry := range entries {
		data := entry.GetData()
		emoji := data.GetUnicode()
		if emoji == "" {
			emoji = data.GetType().Unicode()
		}
		participantIDs := entry.GetParticipantIDs()
		if participantIDs == nil {
			participantIDs = []string{}
		}
		records = append(records, reactionRecord{
			Emoji:          emoji,
			Type:           data.GetType().String(),
			ParticipantIDs: participantIDs,
		})
	}
	return records
}

func contactRecord(c *gmproto.Contact) contactRecordT {
	return contactRecordT{
		Kind:      "contact",
		ID:        c.GetParticipantID(),
		ContactID: c.GetContactID(),
		Name:      c.GetName(),
		Number:    c.GetNumber().GetNumber(),
	}
}

// direction classifies a message using its status code. Outgoing statuses are
// < 100, incoming are >= 100 (see MessageStatusType). Participant "1" is self.
func direction(m *gmproto.Message) string {
	if m.GetParticipantID() == "1" {
		return "outgoing"
	}
	return statusDirection(m.GetMessageStatus().GetStatus())
}

// statusDirection classifies a message by its status alone, as the bridge's
// getEventSenderFromMessage does.
func statusDirection(status gmproto.MessageStatusType) string {
	switch {
	case status == gmproto.MessageStatusType_STATUS_UNKNOWN:
		return "unknown"
	case status < 100:
		return "outgoing"
	case status >= gmproto.MessageStatusType_TOMBSTONE_PARTICIPANT_JOINED:
		// Tombstones: in-thread banners ("Texting with … (SMS/MMS)", joins,
		// renames) that the app renders as messages but nobody sent.
		return "system"
	default:
		return "incoming"
	}
}

// messageKind maps Message.Type (1=sms, 2/3=mms, 4=rcs) to a label.
func messageKind(t int64) string {
	switch t {
	case 1:
		return "sms"
	case 2, 3:
		return "mms"
	case 4:
		return "rcs"
	default:
		return fmt.Sprintf("type%d", t)
	}
}

func parseFolders(arg string) ([]gmproto.ListConversationsRequest_Folder, error) {
	switch strings.ToLower(arg) {
	case "inbox":
		return []gmproto.ListConversationsRequest_Folder{gmproto.ListConversationsRequest_INBOX}, nil
	case "archive":
		return []gmproto.ListConversationsRequest_Folder{gmproto.ListConversationsRequest_ARCHIVE}, nil
	case "spam":
		return []gmproto.ListConversationsRequest_Folder{gmproto.ListConversationsRequest_SPAM_BLOCKED}, nil
	case "all", "":
		return []gmproto.ListConversationsRequest_Folder{
			gmproto.ListConversationsRequest_INBOX,
			gmproto.ListConversationsRequest_ARCHIVE,
			gmproto.ListConversationsRequest_SPAM_BLOCKED,
		}, nil
	default:
		return nil, fmt.Errorf("invalid folder %q (want inbox|archive|spam|all)", arg)
	}
}

// ---- session/cookie persistence -------------------------------------------

func readCookies(path string) (map[string]string, error) {
	content, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("%s not found — see README.md for how to extract account cookies", path)
		}
		return nil, err
	}
	cookies, err := parseCookieInput(string(content))
	if err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	for _, required := range []string{"SID", "HSID", "SSID", "OSID", "APISID", "SAPISID"} {
		if cookies[required] == "" {
			return nil, fmt.Errorf("%s is missing required cookie %q", path, required)
		}
	}
	return cookies, nil
}

// parseCookieInput accepts any of: a JSON object of cookie name→value, a
// browser-devtools "Copy as cURL" command, or a raw Cookie header / cookie
// string ("SID=...; HSID=...").
func parseCookieInput(content string) (map[string]string, error) {
	trimmed := strings.TrimSpace(content)
	if strings.HasPrefix(trimmed, "{") {
		var cookies map[string]string
		if err := json.Unmarshal([]byte(trimmed), &cookies); err != nil {
			return nil, err
		}
		return cookies, nil
	}
	if idx := strings.Index(strings.ToLower(trimmed), "cookie:"); idx >= 0 {
		rest := trimmed[idx+len("cookie:"):]
		if q := strings.IndexAny(rest, `'"`); q >= 0 {
			rest = rest[:q]
		}
		return parseCookiePairs(rest)
	}
	if strings.Contains(trimmed, "=") {
		return parseCookiePairs(trimmed)
	}
	return nil, errors.New("unrecognized cookie input (want JSON object, curl command, or Cookie header)")
}

func parseCookiePairs(s string) (map[string]string, error) {
	cookies := map[string]string{}
	for _, pair := range strings.Split(s, ";") {
		name, value, found := strings.Cut(strings.TrimSpace(pair), "=")
		if !found || name == "" {
			continue
		}
		cookies[strings.TrimSpace(name)] = strings.TrimSpace(value)
	}
	if len(cookies) == 0 {
		return nil, errors.New("no cookie pairs found")
	}
	return cookies, nil
}

func readSession(path string) (*libgm.AuthData, error) {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("%s not found — run `timeline-gmessages pair` first", path)
		}
		return nil, err
	}
	defer f.Close()
	sess := libgm.NewAuthData()
	if err := json.NewDecoder(f).Decode(sess); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return sess, nil
}

func writeSession(sess *libgm.AuthData) error {
	return writeJSONFile(sessionFile, sess)
}

// writeJSONFile replaces path with v's JSON by writing a temporary file in the
// same directory and renaming it over path, so a crash mid-write leaves the
// previous file intact. The new file keeps the old one's permissions (0600 if
// there was none).
func writeJSONFile(path string, v any) (err error) {
	mode := os.FileMode(0o600)
	if info, statErr := os.Stat(path); statErr == nil {
		mode = info.Mode().Perm()
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			f.Close()
			os.Remove(f.Name())
		}
	}()
	if err = f.Chmod(mode); err != nil {
		return err
	}
	if err = json.NewEncoder(f).Encode(v); err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
