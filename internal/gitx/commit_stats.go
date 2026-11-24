package gitx

import (
	"bytes"
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/roie/gitna/internal/protocol"
)

// CommitDetails returns the subject, changed paths, and first-parent line statistics.
func (r Repository) CommitDetails(ctx context.Context, runner Runner, oid string) (protocol.CommitFiles, error) {
	if err := r.validateCommitRevision(ctx, runner, oid); err != nil {
		return protocol.CommitFiles{}, err
	}
	res, err := runner.Run(ctx, r.Root, "show", "--no-patch", "--format=%P%n%s", oid, "--")
	if err != nil {
		return protocol.CommitFiles{}, err
	}
	if res.ExitCode != 0 {
		return protocol.CommitFiles{}, fmt.Errorf("gitx: commit details failed for %s: %s", oid, strings.TrimSpace(string(res.Stderr)))
	}
	parentLine, subject, _ := strings.Cut(string(res.Stdout), "\n")
	parents := strings.Fields(parentLine)
	files, err := r.changedFiles(ctx, runner, oid, parents)
	if err != nil {
		return protocol.CommitFiles{}, err
	}
	stats, err := r.commitStats(ctx, runner, oid, parents)
	if err != nil {
		return protocol.CommitFiles{}, err
	}
	return protocol.CommitFiles{Subject: strings.TrimSuffix(subject, "\n"), Files: files, Stats: stats}, nil
}

func (r Repository) commitStats(ctx context.Context, runner Runner, oid string, parents []string) (protocol.CommitStats, error) {
	args := []string{"diff", "--numstat", "-z", "--find-renames"}
	if len(parents) == 0 {
		args = []string{"diff-tree", "--root", "--no-commit-id", "--numstat", "-r", "-z", "--find-renames", oid, "--"}
	} else {
		args = append(args, parents[0], oid, "--")
	}
	res, err := runner.Run(ctx, r.Root, args...)
	if err != nil {
		return protocol.CommitStats{}, err
	}
	if res.ExitCode != 0 {
		return protocol.CommitStats{}, fmt.Errorf("gitx: commit stats failed for %s: %s", oid, strings.TrimSpace(string(res.Stderr)))
	}
	return ParseNumstat(res.Stdout)
}

// ParseNumstat parses `git diff --numstat -z` output, including the extra old
// and new path fields emitted for rename records.
func ParseNumstat(raw []byte) (protocol.CommitStats, error) {
	var stats protocol.CommitStats
	for len(raw) > 0 {
		end := bytes.IndexByte(raw, 0)
		if end < 0 {
			return protocol.CommitStats{}, fmt.Errorf("gitx: malformed numstat record")
		}
		record := raw[:end]
		raw = raw[end+1:]
		parts := bytes.SplitN(record, []byte{'\t'}, 3)
		if len(parts) != 3 {
			return protocol.CommitStats{}, fmt.Errorf("gitx: malformed numstat fields")
		}
		stats.Files++
		if string(parts[0]) == "-" || string(parts[1]) == "-" {
			stats.BinaryFiles++
		} else {
			additions, err := strconv.Atoi(string(parts[0]))
			if err != nil {
				return protocol.CommitStats{}, fmt.Errorf("gitx: invalid addition count: %w", err)
			}
			deletions, err := strconv.Atoi(string(parts[1]))
			if err != nil {
				return protocol.CommitStats{}, fmt.Errorf("gitx: invalid deletion count: %w", err)
			}
			stats.Additions += additions
			stats.Deletions += deletions
		}

		if len(parts[2]) == 0 {
			for range 2 {
				end = bytes.IndexByte(raw, 0)
				if end < 0 {
					return protocol.CommitStats{}, fmt.Errorf("gitx: malformed rename numstat record")
				}
				raw = raw[end+1:]
			}
		}
	}
	return stats, nil
}
