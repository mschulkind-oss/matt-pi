import pathlib
import re
import unittest


ROOT = pathlib.Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / ".github" / "workflows"


class CiWorkflowTest(unittest.TestCase):
    def setUp(self) -> None:
        self.ci = (WORKFLOWS / "ci.yml").read_text()
        self.drift = (WORKFLOWS / "fork-drift.yml").read_text()
        self.update = (WORKFLOWS / "fork-update.yml").read_text()
        self.native_tui_visual = (WORKFLOWS / "native-tui-visual.yml").read_text()
        self.publish_patch_branches = (WORKFLOWS / "publish-patch-branches.yml").read_text()

    def test_ci_runs_for_main_and_pull_requests(self) -> None:
        self.assertRegex(self.ci, r"\bmain\b")
        self.assertNotIn("'patch/**'", self.ci)
        self.assertIn("pull_request:", self.ci)
        self.assertIn("schedule:", self.ci)
        self.assertIn("workflow_dispatch:", self.ci)

    def test_extension_matrix_covers_every_active_extension_fork(self) -> None:
        matrix = self.ci.split("fork-extensions:", 1)[1].split("fork-deep:", 1)[0]
        for fork in (
            "pi-automode",
            "pi-session-search",
            "pi-manage-todo-list",
            "pi-subagents",
            "pi-background-tasks",
        ):
            self.assertIn(f"fork: {fork}", matrix)
        self.assertIn("tools/run-fork-ci.sh", matrix)

    def test_drift_and_update_schedules_are_distinct(self) -> None:
        drift_cron = re.search(r"- cron: '([^']+)'", self.drift).group(1)
        update_cron = re.search(r"- cron: '([^']+)'", self.update).group(1)
        self.assertEqual(drift_cron, "17 * * * *")
        self.assertEqual(update_cron, "47 5 * * *")
        self.assertIn("tools/fork-drift.py check --json", self.drift)
        self.assertIn("tools/fork-drift.py update --apply --json", self.update)
        self.assertIn('"gh", "issue"', self.drift)
        self.assertIn("gh pr create", self.update)

    def test_native_tui_visual_workflow_runs_all_checks_and_uploads_artifacts(self) -> None:
        self.assertIn("pull_request:", self.native_tui_visual)
        self.assertRegex(self.native_tui_visual, r"\bmain\b")
        self.assertIn("yolo-packs/pi-native-tui/**", self.native_tui_visual)
        self.assertIn("tools/native-tui-*", self.native_tui_visual)
        self.assertIn("activity-row.ts", self.native_tui_visual)
        self.assertIn("activity-summary.ts", self.native_tui_visual)
        self.assertIn("npm run test:native-tui", self.native_tui_visual)
        self.assertIn("npm run test:native-tui-compare", self.native_tui_visual)
        self.assertIn("npm run test:native-tui-visual", self.native_tui_visual)
        self.assertIn("actions/upload-artifact@v4", self.native_tui_visual)
        self.assertIn("native-tui-compare", self.native_tui_visual)
        self.assertIn("native-tui-qa", self.native_tui_visual)

    def test_native_tui_pull_request_trigger_covers_storybook_gallery(self) -> None:
        lines = self.native_tui_visual.splitlines()
        start = next(i for i, line in enumerate(lines) if line == "  pull_request:")
        block = []
        for line in lines[start + 1 :]:
            if (line and not line.startswith(" ")) or re.match(r"^  \S", line):
                break
            block.append(line)
        self.assertIn("'docs/storybook/**'", "\n".join(block))

    def test_native_tui_visual_is_the_single_native_tui_workflow(self) -> None:
        self.assertFalse((WORKFLOWS / "native-tui-qa.yml").exists())
        self.assertIn("npm run storybook:check", self.native_tui_visual)
        self.assertIn("npm run test:native-tui-e2e", self.native_tui_visual)
        self.assertIn("31 scenarios", self.native_tui_visual)
        self.assertIn("tools/storybook/**", self.native_tui_visual)
        self.assertIn("apt-get install -y chromium", self.native_tui_visual)

    def test_fork_update_fails_on_crash_or_invalid_json(self) -> None:
        self.assertIn("set -e", self.update)
        self.assertNotIn("\n          exit 0\n", self.update)
        self.assertIn("if rc != 0 and not conflicts:", self.update)

    def test_publish_patch_branches_is_gated_on_ci_success(self) -> None:
        self.assertIn("workflow_run:", self.publish_patch_branches)
        self.assertIn('workflows: ["CI"]', self.publish_patch_branches)
        self.assertIn("types: [completed]", self.publish_patch_branches)
        self.assertIn("- main", self.publish_patch_branches)
        self.assertNotIn("\n  push:\n", self.publish_patch_branches)
        self.assertIn(
            "github.event.workflow_run.conclusion == 'success'",
            self.publish_patch_branches,
        )
        self.assertIn(
            "github.event.workflow_run.head_sha",
            self.publish_patch_branches,
        )


if __name__ == "__main__":
    unittest.main()
