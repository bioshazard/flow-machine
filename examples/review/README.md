# Review a patch

The [delivery workflow](../orchestrator/README.md) creates a patch and
requests a review. This [second graph](machine.ts) starts with a patch you
already have. Both use the same [reviewer](../reviewer/index.ts).

```sh
dir=$(mktemp -d)
echo '{"id":1,"title":"Greeting","criteria":["Greet the world"]}' > "$dir/item.json"
cat > "$dir/patch.diff" <<'DIFF'
--- a/greeting.txt
+++ b/greeting.txt
@@ -1 +1 @@
-Hello
+Hello world
DIFF
bun examples/review/cli.ts run "$dir/item.json" "$dir/patch.diff"
```

To review your own work, use `git diff HEAD -- path/to/file` to generate
the patch and replace the example criteria with your own.
The command sends the item and diff to the configured Pi model. It requires a
nonempty UTF-8 text patch of at most 64,000 bytes. It has no tools, worker
history, worktree or backlog. Review covers only the supplied text. Testing
the change and checking that it applies remain separate tasks.

The [gate](../reviewer/contract.ts) requires a positive check with nonblank
evidence for each criterion, in order. It can downgrade an approval to
`changes_requested`. XState routes on that result. The CLI prints the
verdict and IDs for the run, process, snapshot, composition and harness. Its exit code is 0 for approval,
1 for requested changes and 2 for errors.

## Use a delivery reviewer independently

```sh
bun examples/orchestrator/release.ts definition > "$dir/delivery.json"
bun scripts/compose.ts "$dir/delivery.json" review --extract > "$dir/reviewer.json"
bun examples/review/cli.ts definition > "$dir/base.json"
bun scripts/compose.ts "$dir/base.json" review --use "$dir/reviewer.json" > "$dir/release.json"
bun examples/review/cli.ts run "$dir/item.json" "$dir/patch.diff" --release "$dir/release.json"
```

Add `--agents ./AGENTS.md` or `--skill name` to the extraction command to
try a new reviewer here while keeping delivery unchanged. The resulting JSON
pins the selected text. The standalone process keeps its registry in memory by default.

## Keep the trace

Add `--trace` to retain the release and its events together. Each review gets a
new process, even when it reuses a release.

```sh
bun examples/review/cli.ts run "$dir/item.json" "$dir/patch.diff" --trace "$dir/reviews.sqlite"
sqlite3 "$dir/reviews.sqlite" 'SELECT event FROM review_trace ORDER BY id'
```

The first event identifies the pinned release. Use its `process` with
`registry.resume(process)` and then `registry.load(pin.composition)` to inspect
the harness that ran. Events contain digests of the patch and replies.
The registry contains the actual instructions and skills, so treat the file
as project data.

Run `bun test examples/review` for an offline demonstration.
