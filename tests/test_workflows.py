from __future__ import annotations

import json
import os
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from microoflow import App, WorkflowStorageError, WorkflowStore
from microoflow.cli import _load_app
from microoflow.server import MicrooflowHTTPServer
from microoflow.workflows import normalize_workflow_name, resolve_project_root


class _EchoNode(BaseModel):
    input_val: str = "ok"
    output_val: str

    def execute(self) -> None:
        self.output_val = self.input_val


def _sample_flow(label: str = "ok") -> dict[str, Any]:
    return {
        "version": 1,
        "nodes": [{"id": "n1", "type": "_EchoNode", "x": 100, "y": 100, "values": {"input_val": label}}],
        "edges": [],
    }


def _http_json(
    url: str, *, method: str = "GET", body: dict[str, Any] | None = None
) -> tuple[int, dict[str, Any]]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"} if body is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=3.0) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


class TestProjectRootResolution:
    def test_resolves_root_for_direct_script_venv_script_and_dotted_package(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        proj = tmp_path / "my_proj"
        proj.mkdir()
        direct_script = proj / "main.py"
        direct_script.write_text("x = 1\n", encoding="utf-8")

        venv_script = proj / ".venv" / "main3.py"
        venv_script.parent.mkdir()
        venv_script.write_text("x = 1\n", encoding="utf-8")

        pkg_script = proj / "pkg" / "sub" / "app.py"
        pkg_script.parent.mkdir(parents=True)
        (proj / "pkg" / "__init__.py").write_text("", encoding="utf-8")
        (proj / "pkg" / "sub" / "__init__.py").write_text("", encoding="utf-8")
        pkg_script.write_text(
            "from microoflow import App\napp = App()\n", encoding="utf-8"
        )

        elsewhere = tmp_path / "other_cwd"
        elsewhere.mkdir()

        # Always anchored to project root regardless of caller cwd
        assert resolve_project_root(module_file=direct_script, cwd=elsewhere) == proj.resolve()
        assert resolve_project_root(module_file=venv_script, cwd=elsewhere) == proj.resolve()
        assert (
            resolve_project_root(
                module_file=pkg_script, module_name="pkg.sub.app", cwd=elsewhere
            )
            == proj.resolve()
        )

        # CLI _load_app sets app.workflow_store.workflows_dir relative to package root
        monkeypatch.syspath_prepend(str(proj))
        monkeypatch.chdir(elsewhere)
        loaded_app = _load_app("pkg.sub.app:app")
        assert loaded_app.project_root == proj.resolve()
        assert loaded_app.workflow_store.workflows_dir == (proj / "saved_workflows").resolve()

        # Package __init__.py modules (e.g. myapp/__init__.py) also resolve above package dir
        pkg_init = proj / "myapp" / "__init__.py"
        pkg_init.parent.mkdir()
        pkg_init.write_text("from microoflow import App\napp = App()\n", encoding="utf-8")
        assert (
            resolve_project_root(module_file=pkg_init, module_name="myapp", cwd=elsewhere)
            == proj.resolve()
        )
        loaded_pkg_app = _load_app("myapp:app")
        assert loaded_pkg_app.project_root == proj.resolve()
        assert loaded_pkg_app.workflow_store.workflows_dir == (proj / "saved_workflows").resolve()

    def test_explicit_workflows_dir_is_preserved_across_set_project_root(
        self, tmp_path: Path
    ) -> None:
        custom = tmp_path / "custom_flows"
        app = App(workflows_dir=custom)
        app.set_project_root(tmp_path / "other_root")
        assert app.workflow_store.workflows_dir == custom.resolve()


class TestWorkflowStoreValidationAndOps:
    def test_lazy_creation_save_load_rename_delete_and_list(self, tmp_path: Path) -> None:
        wf_dir = tmp_path / "saved_workflows"
        store = WorkflowStore(wf_dir)

        # Lazy creation: listing never creates the directory prematurely
        assert not wf_dir.exists()
        assert store.list_workflows() == []
        assert not wf_dir.exists()

        # Save creates saved_workflows/ and stores .flow.json
        saved = store.save_workflow("Alpha Flow.flow.json", _sample_flow("first"))
        assert saved == {"name": "Alpha Flow", "filename": "Alpha Flow.flow.json"}
        assert wf_dir.is_dir()
        assert (wf_dir / "Alpha Flow.flow.json").is_file()

        # Non-workflow files inside saved_workflows are ignored by list_workflows
        (wf_dir / "notes.txt").write_text("ignore", encoding="utf-8")
        store.save_workflow("beta", _sample_flow("second"))

        listed = store.list_workflows()
        assert [item["name"] for item in listed] == ["Alpha Flow", "beta"]

        # Load returns normalized payload
        loaded = store.load_workflow("Alpha Flow")
        assert loaded["name"] == "Alpha Flow"
        assert loaded["workflow"]["nodes"][0]["values"]["input_val"] == "first"

        # overwrite=False rejects duplicate
        with pytest.raises(WorkflowStorageError) as exc_dup:
            store.save_workflow("beta", _sample_flow("dup"), overwrite=False)
        assert exc_dup.value.status_code == 409

        # Rename works and prevents clobbering another existing workflow
        with pytest.raises(WorkflowStorageError) as exc_col:
            store.rename_workflow("Alpha Flow", "beta")
        assert exc_col.value.status_code == 409

        renamed = store.rename_workflow("Alpha Flow", "gamma")
        assert renamed == {"name": "gamma", "filename": "gamma.flow.json"}
        assert not (wf_dir / "Alpha Flow.flow.json").exists()
        assert (wf_dir / "gamma.flow.json").is_file()

        # Case-only rename on Windows/macOS/Linux works safely
        case_renamed = store.rename_workflow("gamma", "Gamma")
        assert case_renamed == {"name": "Gamma", "filename": "Gamma.flow.json"}

        # Delete removes file and raises 404 thereafter
        assert store.delete_workflow("Gamma") == {"deleted": True, "name": "Gamma"}
        assert not (wf_dir / "Gamma.flow.json").exists()
        with pytest.raises(WorkflowStorageError) as exc_missing:
            store.load_workflow("Gamma")
        assert exc_missing.value.status_code == 404

    @pytest.mark.parametrize(
        "bad_name",
        [
            "",
            "   ",
            ".hidden",
            "trailing.",
            "../escape",
            "a/b",
            "a\\b",
            "bad..name",
            "bad\x00name",
            "CON",
            "nul.txt",
            "x" * 81,
            "bad:name",
            123,
        ],
    )
    def test_rejects_unsafe_or_invalid_workflow_names(
        self, tmp_path: Path, bad_name: Any
    ) -> None:
        store = WorkflowStore(tmp_path / "saved_workflows")
        with pytest.raises(WorkflowStorageError) as exc:
            normalize_workflow_name(bad_name)
        assert exc.value.status_code == 400

        with pytest.raises(WorkflowStorageError) as exc_save:
            store.save_workflow(bad_name, _sample_flow())
        assert exc_save.value.status_code == 400

    def test_rejects_symlink_escape_attempts(self, tmp_path: Path) -> None:
        wf_dir = tmp_path / "saved_workflows"
        wf_dir.mkdir()
        outside = tmp_path / "secret.json"
        outside.write_text(json.dumps(_sample_flow("secret")), encoding="utf-8")

        link_path = wf_dir / "linked.flow.json"
        try:
            os.symlink(outside, link_path)
        except (OSError, NotImplementedError) as exc:
            pytest.skip(f"Symlink creation unavailable on this OS/privilege level: {exc}")

        store = WorkflowStore(wf_dir)
        assert store.list_workflows() == []
        with pytest.raises(WorkflowStorageError) as exc:
            store.load_workflow("linked")
        assert exc.value.status_code == 400


class TestWorkflowHTTPAPI:
    def test_http_crud_endpoints_and_security_guards(self, tmp_path: Path) -> None:
        wf_dir = tmp_path / "saved_workflows"
        app = App(title="WF HTTP", workflows_dir=wf_dir).register(_EchoNode)
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=tmp_path,
            workflow_store=app.workflow_store,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            # Initially empty and directory not created
            st, data = _http_json(f"{base_url}/api/workflows")
            assert st == 200 and data == {"workflows": []}
            assert not wf_dir.exists()

            # Save new workflow (overwrite=False)
            st, data = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "flow_one", "workflow": _sample_flow("v1"), "overwrite": False},
            )
            assert st == 200 and data["name"] == "flow_one"

            # Conflict on duplicate save with overwrite=False
            st, data = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "flow_one", "workflow": _sample_flow("v2"), "overwrite": False},
            )
            assert st == 409

            # Overwrite=True succeeds
            st, _ = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "flow_one", "workflow": _sample_flow("v2"), "overwrite": True},
            )
            assert st == 200

            # Load back via GET
            st, data = _http_json(f"{base_url}/api/workflows/flow_one")
            assert st == 200
            assert data["workflow"]["nodes"][0]["values"]["input_val"] == "v2"

            # Path traversal rejected with 400
            st, _ = _http_json(f"{base_url}/api/workflows/..%2Fescape")
            assert st == 400
            st, _ = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "../evil", "workflow": _sample_flow()},
            )
            assert st == 400

            # Rename
            st, data = _http_json(
                f"{base_url}/api/workflows/rename",
                method="POST",
                body={"old_name": "flow_one", "new_name": "flow_two"},
            )
            assert st == 200 and data["name"] == "flow_two"
            st, _ = _http_json(f"{base_url}/api/workflows/flow_one")
            assert st == 404

            # Delete
            st, data = _http_json(
                f"{base_url}/api/workflows/delete",
                method="POST",
                body={"name": "flow_two"},
            )
            assert st == 200 and data == {"deleted": True, "name": "flow_two"}
            st, data = _http_json(f"{base_url}/api/workflows")
            assert st == 200 and data == {"workflows": []}

            # Spaces, dots, unicode payload, and run_file compatibility
            unicode_flow = _sample_flow("café 🚀")
            st, data = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "my flow v1.2", "workflow": unicode_flow, "overwrite": False},
            )
            assert st == 200 and data["name"] == "my flow v1.2"
            st, loaded = _http_json(f"{base_url}/api/workflows/my%20flow%20v1.2")
            assert st == 200
            assert loaded["workflow"]["nodes"][0]["values"]["input_val"] == "café 🚀"
            ctx = app.run_file(wf_dir / "my flow v1.2.flow.json")
            assert ctx.status == "completed"
            assert ctx.outputs[("n1", "output_val")] == "café 🚀"

            # Malformed payloads & non-bool overwrite rejected cleanly with 400
            st, _ = _http_json(f"{base_url}/api/workflows/")
            assert st == 400
            st, _ = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "bad_ow", "workflow": _sample_flow(), "overwrite": "false"},
            )
            assert st == 400
            st, _ = _http_json(
                f"{base_url}/api/workflows/save",
                method="POST",
                body={"name": "bad_nodes", "workflow": {"nodes": ["not-a-dict"], "edges": []}},
            )
            assert st == 400

            # Corrupted or NaN JSON on disk returns 400 instead of crashing
            (wf_dir / "corrupt.flow.json").write_text("{bad json", encoding="utf-8")
            st, _ = _http_json(f"{base_url}/api/workflows/corrupt")
            assert st == 400

            (wf_dir / "nanflow.flow.json").write_text(
                '{"version": 1, "nodes": [{"x": NaN}], "edges": []}', encoding="utf-8"
            )
            st, _ = _http_json(f"{base_url}/api/workflows/nanflow")
            assert st == 400

            # UTF-8 BOM file on disk loads cleanly
            (wf_dir / "bomflow.flow.json").write_text(
                json.dumps(_sample_flow("bom")), encoding="utf-8-sig"
            )
            st, bom_data = _http_json(f"{base_url}/api/workflows/bomflow")
            assert st == 200
            assert bom_data["workflow"]["nodes"][0]["values"]["input_val"] == "bom"
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

