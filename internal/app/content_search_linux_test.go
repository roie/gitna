package app

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/roie/gitna/internal/gitx"
)

func TestContentSearchSkipsIndexedFIFO(t *testing.T) {
	root := t.TempDir()
	fifo := filepath.Join(root, "pipe.txt")
	for _, path := range []string{fifo, filepath.Join(root, "ordinary.txt")} {
		if err := os.WriteFile(path, []byte("needle\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	adapter := &repoAdapter{ctx: t.Context(), repo: gitx.Repository{Root: root}, queue: gitx.NewMutationQueue()}
	waitForFolderSearch(t, adapter, "", nil, 100)
	if err := os.Remove(fifo); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		result, err := adapter.SearchContent(t.Context(), "needle", false, false, false, false, "", "", 100)
		if err != nil || len(result.Results) != 1 || result.Results[0].Path != "ordinary.txt" {
			t.Errorf("search = %+v, %v", result, err)
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("search blocked on FIFO without a writer")
	}
}
