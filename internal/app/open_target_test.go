package app

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSplitOpenTargetOpensAFileFromItsFolder(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "docs", "guide.md")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("# Guide\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if folder, opened := splitOpenTarget(root); folder != root || opened != "" {
		t.Fatalf("folder target = %q, %q", folder, opened)
	}
	missing := filepath.Join(root, "missing")
	if folder, opened := splitOpenTarget(missing); folder != missing || opened != "" {
		t.Fatalf("missing target = %q, %q", folder, opened)
	}
	folder, opened := splitOpenTarget(file)
	if folder != filepath.Dir(file) || opened != file {
		t.Fatalf("file target = %q, %q", folder, opened)
	}
	query, err := openFileQuery(root, opened)
	if err != nil || query != "?open=docs%2Fguide.md" {
		t.Fatalf("query = %q, %v", query, err)
	}
	if _, err := openFileQuery(filepath.Join(root, "docs"), filepath.Join(root, "other.md")); err == nil {
		t.Fatal("accepted a file outside the root")
	}
}
