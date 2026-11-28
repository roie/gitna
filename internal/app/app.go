// Package app wires the local workbench process together: loopback server,
// browser launch, and (in later tasks) repository discovery and sessions.
package app

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/roie/gitna/internal/agentlink"
	"github.com/roie/gitna/internal/agentrun"
	"github.com/roie/gitna/internal/browser"
	"github.com/roie/gitna/internal/conversations"
	"github.com/roie/gitna/internal/drafts"
	"github.com/roie/gitna/internal/folder"
	"github.com/roie/gitna/internal/gitx"
	"github.com/roie/gitna/internal/prefs"
	"github.com/roie/gitna/internal/protocol"
	"github.com/roie/gitna/internal/server"
	"github.com/roie/gitna/internal/session"
	"github.com/roie/gitna/internal/statedir"
	"github.com/roie/gitna/internal/webui"
)

// repoAdapter bridges the git-backed repository to the server's Repo interface.
// Mutations are serialized through a shared queue so concurrent requests cannot
// interleave Git index operations.
type repoAdapter struct {
	ctx              context.Context
	runner           *gitx.ExecRunner
	queue            *gitx.MutationQueue
	search           folderSearchIndex
	directories      folderDirectoryIndexCache
	observeDirectory func(string) protocol.WatchCoverage

	baselines   gitx.IndexBaselineCache
	historyOnce sync.Once
	historySlot chan struct{}

	mu   sync.RWMutex
	repo gitx.Repository
}

func (a *repoAdapter) current() gitx.Repository {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.repo
}

func (a *repoAdapter) switchTo(ctx context.Context, repo gitx.Repository) error {
	return a.queue.Do(ctx, func(context.Context) error {
		a.mu.Lock()
		a.repo = repo
		a.mu.Unlock()
		a.invalidateFileSearch()
		return nil
	})
}

func (a *repoAdapter) Snapshot(ctx context.Context) (protocol.RepoSnapshot, error) {
	repo := a.current()
	if repo.IsGit() {
		snapshot, err := repo.Status(ctx, a.runner)
		if err != nil {
			return protocol.RepoSnapshot{}, err
		}
		snapshot.IndexRevision, err = a.baselines.Revision(repo)
		return snapshot, err
	}
	return protocol.RepoSnapshot{
		Root:       repo.Root,
		Operation:  protocol.OperationNone,
		Staged:     make([]protocol.FileChange, 0),
		Unstaged:   make([]protocol.FileChange, 0),
		Conflicts:  make([]protocol.ConflictEntry, 0),
		Repository: false,
	}, nil
}

func (a *repoAdapter) RepositoryFiles(ctx context.Context, after string, limit int) (protocol.RepositoryFiles, error) {
	return a.current().RepositoryFiles(ctx, a.runner, after, limit)
}

func (a *repoAdapter) RepositoryFileCount(ctx context.Context) (int, error) {
	return a.current().RepositoryFileCount(ctx, a.runner)
}

func (a *repoAdapter) DirectoryEntries(ctx context.Context, directory, after string, limit int) (protocol.DirectoryEntries, error) {
	repo := a.current()
	var entries protocol.DirectoryEntries
	var err error
	if repo.IsGit() {
		entries, err = repo.DirectoryEntries(ctx, directory, after, limit)
		if err == nil {
			paths := make([]string, len(entries.Entries))
			for index, entry := range entries.Entries {
				paths[index] = entry.Path
			}
			var ignored map[string]struct{}
			ignored, err = repo.IgnoredPaths(ctx, a.runner, paths)
			if err == nil {
				for index := range entries.Entries {
					_, entries.Entries[index].Ignored = ignored[entries.Entries[index].Path]
				}
			}
		}
	} else {
		entries, err = a.directories.page(ctx, repo, directory, after, limit)
	}
	if err == nil && a.observeDirectory != nil {
		entries.WatchCoverage = a.observeDirectory(directory)
	}
	return entries, err
}

func (a *repoAdapter) SearchFiles(
	ctx context.Context,
	query string,
	recentPaths []string,
	refresh bool,
	includeIgnored bool,
	limit int,
) (protocol.FileSearchResults, error) {
	if refresh {
		a.invalidateFileSearch()
	}
	return a.searchFiles(ctx, query, recentPaths, includeIgnored, limit)
}

func (a *repoAdapter) OpenWorktreeMedia(ctx context.Context, path string) (*os.File, error) {
	return a.current().OpenWorktreeMedia(ctx, path)
}

func (a *repoAdapter) ReadWorktreeFile(ctx context.Context, path string, budget ...int64) (protocol.WorktreeFile, error) {
	return a.current().ReadWorktreeFile(ctx, path, budget...)
}

func (a *repoAdapter) CompareWorktreeFiles(ctx context.Context, leftPath, rightPath string) (protocol.FileDiff, error) {
	return a.current().CompareWorktreeFiles(ctx, leftPath, rightPath)
}

func (a *repoAdapter) LineHistory(ctx context.Context, path string, line int, budget ...int64) (protocol.LineHistory, error) {
	a.historyOnce.Do(func() { a.historySlot = make(chan struct{}, 1) })
	select {
	case a.historySlot <- struct{}{}:
		defer func() { <-a.historySlot }()
	case <-ctx.Done():
		return protocol.LineHistory{}, ctx.Err()
	}
	// Blame is read-only: never hold up saves or Git mutations in their queue.
	return a.current().LineHistory(ctx, a.runner, path, line, budget...)
}

func (a *repoAdapter) FileBlame(ctx context.Context, path string, budget ...int64) (protocol.FileBlame, error) {
	a.historyOnce.Do(func() { a.historySlot = make(chan struct{}, 1) })
	select {
	case a.historySlot <- struct{}{}:
		defer func() { <-a.historySlot }()
	case <-ctx.Done():
		return protocol.FileBlame{}, ctx.Err()
	}
	return a.current().FileBlame(ctx, a.runner, path, budget...)
}

func (a *repoAdapter) WriteWorktreeFile(ctx context.Context, path, content, expectedHash string, budget ...int64) (protocol.WorktreeFile, error) {
	return gitx.DoResult(ctx, a.queue, func(ctx context.Context) (protocol.WorktreeFile, error) {
		return a.current().WriteWorktreeFile(ctx, path, content, expectedHash, budget...)
	})
}

func (a *repoAdapter) CreateWorktreeFile(ctx context.Context, path, content string, budget ...int64) (protocol.WorktreeFile, error) {
	return gitx.DoResult(ctx, a.queue, func(ctx context.Context) (protocol.WorktreeFile, error) {
		file, err := a.current().CreateWorktreeFile(ctx, path, content, budget...)
		if err == nil {
			a.invalidateFileSearch()
		}
		return file, err
	})
}

func (a *repoAdapter) CreateWorktreeEntry(ctx context.Context, path string, directory bool) error {
	err := a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().CreateWorktreeEntry(ctx, path, directory)
	})
	if err == nil {
		a.invalidateFileSearch()
	}
	return err
}

func (a *repoAdapter) RenameWorktreeEntry(ctx context.Context, source, destination string) error {
	err := a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().RenameWorktreeEntry(ctx, source, destination)
	})
	if err == nil {
		a.invalidateFileSearch()
	}
	return err
}

func (a *repoAdapter) Diff(ctx context.Context, scope protocol.DiffScope, opts protocol.DiffOptions) (protocol.FileDiff, error) {
	return a.current().Diff(ctx, a.runner, scope, opts)
}

func (a *repoAdapter) Review(ctx context.Context, scope protocol.DiffScope, opts protocol.DiffOptions, after string) (protocol.ReviewPage, error) {
	return a.current().Review(ctx, a.runner, scope, opts, after)
}

func (a *repoAdapter) SearchCommits(ctx context.Context, query string, all bool, skip int) (protocol.GraphPage, error) {
	return a.current().SearchCommits(ctx, a.runner, query, all, skip)
}

func (a *repoAdapter) HistoryAt(ctx context.Context, tip string, skip, limit int) ([]protocol.GraphCommit, error) {
	return a.current().HistoryAt(ctx, a.runner, tip, skip, limit)
}

func (a *repoAdapter) HistoryCount(ctx context.Context, tip string) (int, error) {
	return a.current().HistoryCount(ctx, a.runner, tip)
}

func (a *repoAdapter) FilesChanged(ctx context.Context, oid string) (protocol.CommitFiles, error) {
	return a.current().CommitDetails(ctx, a.runner, oid)
}

func (a *repoAdapter) Branches(ctx context.Context) ([]protocol.Branch, error) {
	return a.current().ListBranches(ctx, a.runner)
}

func (a *repoAdapter) Remotes(ctx context.Context) ([]string, error) {
	return a.current().ListRemotes(ctx, a.runner)
}

func (a *repoAdapter) StagePaths(ctx context.Context, paths []string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Stage(ctx, a.runner, paths)
	})
}

func (a *repoAdapter) UnstagePaths(ctx context.Context, paths []string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Unstage(ctx, a.runner, paths)
	})
}

func (a *repoAdapter) DiscardTracked(ctx context.Context, paths []string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().DiscardTracked(ctx, a.runner, paths)
	})
}

func (a *repoAdapter) DeleteUntracked(ctx context.Context, paths []string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().DeleteUntracked(ctx, a.runner, paths)
	})
}

func (a *repoAdapter) StagePatch(ctx context.Context, patch []byte) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().ApplyPatch(ctx, a.runner, patch, false)
	})
}

func (a *repoAdapter) UnstagePatch(ctx context.Context, patch []byte) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().ApplyPatch(ctx, a.runner, patch, true)
	})
}

func (a *repoAdapter) Commit(ctx context.Context, req protocol.CommitRequest) (protocol.OperationResult, error) {
	return gitx.DoResult(ctx, a.queue, func(ctx context.Context) (protocol.OperationResult, error) {
		res, err := a.current().Commit(ctx, a.runner, req.Message, req.Amend)
		return protocol.OperationResult{
			OK:       res.ExitCode == 0,
			ExitCode: res.ExitCode,
			Stdout:   strings.TrimSpace(string(res.Stdout)),
			Stderr:   strings.TrimSpace(string(res.Stderr)),
		}, err
	})
}

func (a *repoAdapter) CreateBranch(ctx context.Context, name, start string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().CreateBranch(ctx, a.runner, name, start)
	})
}

func (a *repoAdapter) SwitchBranch(ctx context.Context, name string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().SwitchBranch(ctx, a.runner, name)
	})
}

func (a *repoAdapter) DeleteBranch(ctx context.Context, name string, force bool) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().DeleteBranch(ctx, a.runner, name, force)
	})
}

func (a *repoAdapter) Fetch(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Fetch(ctx, a.runner)
	})
}

func (a *repoAdapter) Pull(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Pull(ctx, a.runner)
	})
}

func (a *repoAdapter) Push(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Push(ctx, a.runner)
	})
}

func (a *repoAdapter) PushSetUpstream(ctx context.Context, remote, branch string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().PushSetUpstream(ctx, a.runner, remote, branch)
	})
}

func (a *repoAdapter) Stashes(ctx context.Context) ([]protocol.StashEntry, error) {
	return a.current().ListStashes(ctx, a.runner)
}

func (a *repoAdapter) StashPush(ctx context.Context, message string, includeUntracked bool) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().StashPush(ctx, a.runner, message, includeUntracked)
	})
}

func (a *repoAdapter) StashApply(ctx context.Context, ref, oid string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().StashApply(ctx, a.runner, ref, oid)
	})
}

func (a *repoAdapter) StashPop(ctx context.Context, ref, oid string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().StashPop(ctx, a.runner, ref, oid)
	})
}

func (a *repoAdapter) StashDrop(ctx context.Context, ref, oid string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().StashDrop(ctx, a.runner, ref, oid)
	})
}

func (a *repoAdapter) Tags(ctx context.Context) ([]protocol.Tag, error) {
	return a.current().ListTags(ctx, a.runner)
}

func (a *repoAdapter) CreateTag(ctx context.Context, name, target, message string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().CreateTag(ctx, a.runner, name, target, message)
	})
}

func (a *repoAdapter) DeleteTag(ctx context.Context, name string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().DeleteTag(ctx, a.runner, name)
	})
}

func (a *repoAdapter) PushTag(ctx context.Context, remote, name string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().PushTag(ctx, a.runner, remote, name)
	})
}

func (a *repoAdapter) CherryPick(ctx context.Context, oid string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().CherryPick(ctx, a.runner, oid)
	})
}

func (a *repoAdapter) CherryPickAbort(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().CherryPickAbort(ctx, a.runner)
	})
}

func (a *repoAdapter) CherryPickContinue(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().CherryPickContinue(ctx, a.runner)
	})
}

func (a *repoAdapter) Revert(ctx context.Context, oid string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Revert(ctx, a.runner, oid)
	})
}

func (a *repoAdapter) RevertAbort(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().RevertAbort(ctx, a.runner)
	})
}

func (a *repoAdapter) RevertContinue(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().RevertContinue(ctx, a.runner)
	})
}

func (a *repoAdapter) Reset(ctx context.Context, target, mode string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Reset(ctx, a.runner, target, mode)
	})
}

func (a *repoAdapter) CompareFiles(ctx context.Context, from, to string) ([]protocol.CommitFile, error) {
	return a.current().CompareFiles(ctx, a.runner, from, to)
}

func (a *repoAdapter) Conflicts(ctx context.Context) ([]protocol.ConflictEntry, error) {
	return a.current().ListConflicts(ctx, a.runner)
}

func (a *repoAdapter) Merge(ctx context.Context, branch string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Merge(ctx, a.runner, branch)
	})
}

func (a *repoAdapter) MergeAbort(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().MergeAbort(ctx, a.runner)
	})
}

func (a *repoAdapter) MergeContinue(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().MergeContinue(ctx, a.runner)
	})
}

func (a *repoAdapter) Rebase(ctx context.Context, upstream string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().Rebase(ctx, a.runner, upstream)
	})
}

func (a *repoAdapter) RebaseAbort(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().RebaseAbort(ctx, a.runner)
	})
}

func (a *repoAdapter) RebaseContinue(ctx context.Context) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().RebaseContinue(ctx, a.runner)
	})
}

func (a *repoAdapter) ResolveConflict(ctx context.Context, path string, theirs bool) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().ResolveConflictSide(ctx, a.runner, path, theirs)
	})
}

func (a *repoAdapter) ResolveConflictBoth(ctx context.Context, path string) error {
	return a.queue.Do(ctx, func(ctx context.Context) error {
		return a.current().ResolveConflictBoth(ctx, a.runner, path)
	})
}

func shutdownServer(server *http.Server, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return server.Close()
		}
		return err
	}
	return nil
}

// Run starts the workbench session for path and blocks until ctx is cancelled
// or the server fails. path must be an existing directory; Git worktrees open
// at their repository root. The session binds to a loopback-only OS-assigned port.
func splitOpenTarget(path string) (folder, file string) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return path, ""
	}
	info, err := os.Stat(resolved)
	if err != nil || info.IsDir() {
		return path, ""
	}
	absolute, err := filepath.Abs(resolved)
	if err != nil {
		return path, ""
	}
	return filepath.Dir(absolute), absolute
}

func openFileQuery(root, file string) (string, error) {
	if file == "" {
		return "", nil
	}
	relative, err := filepath.Rel(root, file)
	if err != nil || !filepath.IsLocal(relative) {
		return "", fmt.Errorf("open file: %q is outside %q", file, root)
	}
	return "?" + neturl.Values{"open": {filepath.ToSlash(relative)}}.Encode(), nil
}

func Run(ctx context.Context, path, version string) error {
	runner := &gitx.ExecRunner{}
	folderPath, filePath := splitOpenTarget(path)
	repo, err := gitx.OpenFolder(ctx, runner, folderPath)
	if err != nil {
		return fmt.Errorf("app: %w", err)
	}
	openQuery, err := openFileQuery(repo.Root, filePath)
	if err != nil {
		return fmt.Errorf("app: %w", err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("app: listen: %w", err)
	}

	defer ln.Close()
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return fmt.Errorf("app: unexpected listener address %T", ln.Addr())
	}

	token, err := session.NewToken()
	if err != nil {
		return fmt.Errorf("app: %w", err)
	}
	host := fmt.Sprintf("127.0.0.1:%d", tcpAddr.Port)
	pdfListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("app: PDF listener: %w", err)
	}
	defer pdfListener.Close()
	pdfPreviews := server.NewPDFPreviews(pdfListener.Addr().String(), "http://"+host)
	defer pdfPreviews.Close()

	staticFS, err := webui.Assets()
	if err != nil {
		return fmt.Errorf("app: load embedded assets: %w", err)
	}

	stateDir, err := statedir.Dir()
	if err != nil {
		return fmt.Errorf("app: state directory: %w", err)
	}
	draftJournal, err := drafts.Open(filepath.Join(stateDir, "drafts", "v1"), drafts.Options{})
	if err != nil {
		return fmt.Errorf("app: open draft journal: %w", err)
	}

	agentSettings, err := agentrun.Open(filepath.Join(stateDir, "conversations", "settings.json"))
	if err != nil {
		return fmt.Errorf("app: open agent settings: %w", err)
	}
	agentSettings.Adapters = filepath.Join(stateDir, "adapters")
	library := conversations.NewLibrary(filepath.Join(stateDir, "conversations", "v2"))
	defer library.Close()
	preferences := prefs.Open(filepath.Join(stateDir, "preferences.json"))
	manager := agentrun.NewManager(agentSettings, func() bool {
		all, err := preferences.All()
		return err == nil && all["gitna:conversations"] == "true"
	})
	defer manager.Close()
	agentToken, err := session.NewToken()
	if err != nil {
		return fmt.Errorf("app: %w", err)
	}

	basePath := server.CapabilityPath(token)
	registry, err := newFolderRegistry(
		ctx,
		runner,
		staticFS,
		version,
		folder.Open(filepath.Join(stateDir, "folders.json"), folder.DefaultRecentLimit),
		basePath,
		repo,
		folderRegistryOptions{
			dormancyGrace: defaultFolderDormancyGrace,
			drafts:        draftJournal,
			preferences:   preferences,
			pdfPreviews:   pdfPreviews,
			conversations: library,
			agentSettings: agentSettings,
			agents:        manager,
			preferenceChanged: func(key string) {
				if key == "gitna:conversations" {
					manager.Refresh()
				}
			},
		},
	)
	if err != nil {
		return fmt.Errorf("app: create folder registry: %w", err)
	}
	defer func() { manager.Close(); registry.close() }()

	url := fmt.Sprintf("http://%s%s%s", host, registry.initialHref(), openQuery)
	browserHandler := server.Security{
		Token:     token,
		Host:      host,
		PDFOrigin: pdfPreviews.Origin(),
	}.Wrap(registry)
	agentHandler := &server.AgentAPI{Token: agentToken, Host: host, Version: version, Resolve: registry.conversationsFor}
	httpSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, server.AgentPathPrefix+"/") {
				agentHandler.ServeHTTP(w, r)
				return
			}
			browserHandler.ServeHTTP(w, r)
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
	}

	defer httpSrv.Close()
	pdfHTTP := &http.Server{
		Handler:           pdfPreviews,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
	defer pdfHTTP.Close()
	errCh := make(chan error, 2)
	go func() { errCh <- httpSrv.Serve(ln) }()
	go func() { errCh <- pdfHTTP.Serve(pdfListener) }()

	if dir, err := agentlink.Dir(); err == nil {
		unpublish, err := agentlink.Publish(dir, agentlink.Endpoint{
			PID: os.Getpid(), URL: "http://" + host, Token: agentToken, Version: version,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "gitna: agent discovery unavailable: %v\n", err)
		} else {
			defer unpublish()
		}
	}

	fmt.Printf("Gitna %s\n", version)
	fmt.Printf("Folder      %s\n", repo.Root)
	fmt.Printf("URL         %s\n", url)

	// Full-process browser tests drive the emitted capability URL themselves.
	// Production sessions retain the normal default-browser launch.
	if os.Getenv("GITNA_NO_BROWSER") != "1" {
		if err := browser.Open(url); err != nil {
			fmt.Fprintf(os.Stderr, "gitna: could not open browser: %v\n", err)
		}
	}

	select {
	case err := <-errCh:
		return fmt.Errorf("app: server: %w", err)
	case <-ctx.Done():
		pdfPreviews.Close()
		manager.Close()
		registryErr := registry.close()
		return errors.Join(registryErr, shutdownServer(httpSrv, 5*time.Second), shutdownServer(pdfHTTP, 5*time.Second))
	}
}
