"""muteki-preset bundle 与 canonical 源的一致性测试（unittest）。

bundle 的 orchestrator/core/assets/patch 全部由 scripts/sync_bundle.py 生成，
这里守住「不许手改 bundle 造成两条安装路径漂移」的纪律。
"""
import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "plugins" / "muteki-preset"

spec = importlib.util.spec_from_file_location("sync_bundle", ROOT / "scripts" / "sync_bundle.py")
sync_bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync_bundle)


class TestBundleSync(unittest.TestCase):
    def test_no_drift(self):
        self.assertEqual(sync_bundle.main(check=True), 0, "bundle 与 canonical 源漂移，运行 python scripts/sync_bundle.py")

    def test_exports_exist(self):
        pkg = json.loads((PKG / "package.json").read_text(encoding="utf-8"))
        for sub, rel in pkg["exports"].items():
            self.assertTrue((PKG / rel).is_file(), f"exports[{sub}] 指向的文件不存在：{rel}")
        self.assertEqual(pkg["dsh"]["bundle"]["patch"], ["./cordis.patch.yml"])

    def test_patch_shape(self):
        patch = (PKG / "cordis.patch.yml").read_text(encoding="utf-8")
        self.assertIn("name: muteki-preset/orchestrator", patch)
        self.assertIn("name: muteki-preset/core", patch)
        self.assertIn("id: muteki-bootstrap", patch)
        self.assertIn("id: preset-muteki", patch)
        self.assertNotIn("./muteki-orchestrator.mjs", patch)
        self.assertNotIn("./muteki-core.mjs", patch)
        # DSH 0.4 移除了 workflow / Ralph 工具，预设不能再引用（否则整只预设在 0.4 上加载失败）
        for removed in ("dsh-workflow-ptc", "dsh-tool-workflow", "dsh-tool-ralph", "workflowEngine"):
            self.assertNotIn(removed, patch, f"DSH 0.4 已移除 {removed}，预设不应再引用")
        self.assertIn("id: tool-subagent-control", patch)
        self.assertIn("id: tool-subagent-fork", patch)
        self.assertIn("id: muteki-orchestrator", patch)
        self.assertIn("id: preset-muteki-worker", patch)
        self.assertIn("id: preset-muteki-writeup", patch)
        for placeholder in ("{{PYTHON}}", "{{BOARD_PY}}", "{{STORAGE_DIR}}", "{{CLAUDE_BIN}}", "{{CLAUDE_CONFIG_DIR}}"):
            self.assertNotIn(placeholder, patch, f"bundle patch 不应含安装期占位符 {placeholder}")

    def test_worker_presets_and_slim_persona(self):
        """v1.17.0：worker/writeup 子预设不含编排/子代理工具；主预设去掉 todo/plan-mode；persona 瘦身。"""
        import yaml

        class Loader(yaml.SafeLoader):
            pass

        Loader.add_multi_constructor("tag:yaml.org,2002:js", lambda loader, _suffix, node: "JS:" + str(loader.construct_scalar(node)))
        template = (ROOT / "preset" / "preset-muteki.patch.yml").read_text(encoding="utf-8")
        data = yaml.load(template, Loader=Loader)
        rows = {row["id"]: row for row in data[0]["insert"]}
        self.assertEqual(set(rows), {"preset-muteki", "preset-muteki-worker", "preset-muteki-writeup"})

        main_ids = [p["id"] for p in rows["preset-muteki"]["config"]["plugins"]]
        self.assertNotIn("planning", main_ids, "plan-mode 已从 Muteki 主预设移除")
        self.assertNotIn("tool-todo", main_ids, "tool-todo 已从 Muteki 主预设移除")
        self.assertIn("muteki-orchestrator", main_ids)
        persona = rows["preset-muteki"]["config"]["plugins"][0]["config"]["prefix"]
        self.assertLess(len(persona), 2500, f"persona 应瘦身到 2500 字以内，实际 {len(persona)}")
        self.assertIn("muteki_run", persona)
        self.assertIn("[writeup]", persona)

        for pid, expected in (("preset-muteki-worker", "muteki-worker"), ("preset-muteki-writeup", "muteki-writeup")):
            cfg = rows[pid]["config"]
            self.assertEqual(cfg["id"], expected)
            pids = [p["id"] for p in cfg["plugins"]]
            for forbidden in ("muteki-orchestrator", "tool-subagent", "tool-subagent-control", "tool-subagent-fork", "tool-goal", "planning", "tool-todo"):
                self.assertNotIn(forbidden, pids, f"{expected} 不应包含 {forbidden}")
            for needed in ("persona", "tool-pwsh", "tool-fs", "skill-filesystem", "tool-skill", "compaction", "tool-web"):
                self.assertIn(needed, pids, f"{expected} 缺少 {needed}")

    def test_dsh04_compat(self):
        for rel in ("plugins/muteki-preset/package.json", "plugins/muteki-workbench/package.json"):
            pkg = json.loads((ROOT / rel).read_text(encoding="utf-8"))
            eng = pkg["engines"]["dsh"]
            self.assertIn(">=0.4.0-rc.0 <0.5.0-0", eng, f"{rel} 的 engines.dsh 应覆盖 0.4.x")
            peers = pkg.get("peerDependencies", {})
            self.assertNotIn("@deepseek-ai/dsh-workflow-ptc", peers)
            self.assertNotIn("@deepseek-ai/dsh-tool-ralph", peers)
            for name, rng in peers.items():
                if name.startswith("@deepseek-ai/dsh"):
                    self.assertIn(">=0.4.0-rc.0 <0.5.0-0", rng, f"{rel} peer {name} 应覆盖 0.4.x")

    def test_persona_has_no_install_placeholders(self):
        # persona 命令行走技能引用（两条安装路径统一），不再依赖安装期路径替换
        template = (ROOT / "preset" / "preset-muteki.patch.yml").read_text(encoding="utf-8")
        persona = template.split("prefix: |", 1)[1].split("complete: false", 1)[0]
        self.assertNotIn("{{PYTHON}}", persona)
        self.assertNotIn("{{BOARD_PY}}", persona)
        self.assertIn("muteki-board", persona)


if __name__ == "__main__":
    unittest.main()