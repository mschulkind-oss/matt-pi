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

    def test_ci_runs_for_main_patch_branches_and_pull_requests(self) -> None:
        self.assertRegex(self.ci, r"\bmain\b")
        self.assertIn("'patch/**'", self.ci)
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
            "pi-extensions",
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


if __name__ == "__main__":
    unittest.main()
