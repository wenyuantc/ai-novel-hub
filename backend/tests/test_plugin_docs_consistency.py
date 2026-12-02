"""功能插件开发文档与真实框架代码的一致性门禁。"""

import dataclasses
import re
from pathlib import Path

import pytest

from app.community_plugins.manifest import CommunityPluginManifest, parse_plugin_manifest, parse_registry
from app.plugins.manifest import PluginManifest

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_CONTENT_TS = REPO_ROOT / "frontend/src/components/developerDocs/pluginContent.ts"
COMMUNITY_CONTENT_TS = REPO_ROOT / "frontend/src/components/developerDocs/communityPluginContent.ts"


def _extract_marked_block(source: str, name: str) -> str:
    pattern = re.compile(rf"// BEGIN {name}\n(.*?)// END {name}", re.DOTALL)
    match = pattern.search(source)
    if match is None:
        pytest.fail(f"未在 {PLUGIN_CONTENT_TS.relative_to(REPO_ROOT)} 中找到 {name} 标记块")
    return match.group(1)


def test_backend_manifest_fields_match_documentation():
    source = PLUGIN_CONTENT_TS.read_text(encoding="utf-8")
    block = _extract_marked_block(source, "BACKEND_MANIFEST_FIELDS")
    documented_list = re.findall(r"^\s{2}([a-z_][a-z0-9_]*)\s*:\s*\{", block, re.MULTILINE)
    assert documented_list, "BACKEND_MANIFEST_FIELDS 中未提取到任何字段名"
    assert len(documented_list) == len(set(documented_list)), "BACKEND_MANIFEST_FIELDS 存在重复字段名"

    documented = set(documented_list)
    actual = {f.name for f in dataclasses.fields(PluginManifest)}
    missing = sorted(actual - documented)
    extra = sorted(documented - actual)
    assert documented == actual, f"PluginManifest 字段与文档不一致：缺少 {missing}，多余 {extra}"


def test_frontend_manifest_tables_keep_type_constraints():
    source = PLUGIN_CONTENT_TS.read_text(encoding="utf-8")
    assert "satisfies Record<keyof FeaturePlugin, ManifestFieldDoc>" in source
    assert "satisfies Record<keyof PluginPage, ManifestFieldDoc>" in source


def test_referenced_paths_exist_and_cover_walkthrough():
    source = PLUGIN_CONTENT_TS.read_text(encoding="utf-8")
    block = _extract_marked_block(source, "REFERENCED_PATHS")
    paths = re.findall(r"'([^']+)'", block)
    assert paths, "REFERENCED_PATHS 中未提取到任何仓库路径"
    assert len(paths) == len(set(paths)), "REFERENCED_PATHS 存在重复路径"

    missing = [path for path in paths if not (REPO_ROOT / path).exists()]
    assert not missing, f"文档引用了不存在的仓库路径：{missing}"

    walkthrough_block = _extract_marked_block(source, "DRAMA_WALKTHROUGH_FILES")
    walkthrough_paths = re.findall(r"path:\s*'([^']+)'", walkthrough_block)
    assert walkthrough_paths, "DRAMA_WALKTHROUGH_FILES 中未提取到任何走读路径"
    uncovered = [path for path in walkthrough_paths if path not in paths]
    assert not uncovered, f"短剧走读中的路径未纳入 REFERENCED_PATHS：{uncovered}"


def test_community_manifest_fields_and_json_examples_are_valid():
    source = COMMUNITY_CONTENT_TS.read_text(encoding="utf-8")
    fields = _extract_marked_block(source, "COMMUNITY_MANIFEST_FIELDS")
    documented = re.findall(r"^\s{2}([a-z_][a-z0-9_]*)\s*:\s*\{", fields, re.MULTILINE)
    assert len(documented) == len(set(documented))
    assert set(documented) == set(CommunityPluginManifest.model_fields)

    def example(name):
        match = re.search(rf"export const {name} = `([^`]+)`", source)
        assert match is not None, f"未找到社区插件文档示例 {name}"
        return match.group(1)

    manifest = parse_plugin_manifest(example("COMMUNITY_MANIFEST_EXAMPLE"))
    registry = parse_registry(example("COMMUNITY_REGISTRY_EXAMPLE"))
    entry = registry.plugins[0]
    assert (entry.id, entry.version) == (manifest.id, manifest.version)
    assert entry.permissions == manifest.permissions


def test_community_rpc_methods_and_permissions_match_host_bridge():
    source = COMMUNITY_CONTENT_TS.read_text(encoding="utf-8")
    methods = _extract_marked_block(source, "COMMUNITY_RPC_METHODS")
    documented = re.findall(r"^\s{2}'([^']+)':\s*\{", methods, re.MULTILINE)
    host = (REPO_ROOT / "frontend/src/plugins/communityHostSdk.ts").read_text(encoding="utf-8")
    actual = re.findall(r"case '([^']+)':", host)
    assert len(documented) == len(set(documented))
    assert set(documented) == set(actual)

    for constant in ("COMMUNITY_READ_PERMISSIONS", "COMMUNITY_WRITE_PERMISSIONS"):
        host_table = re.search(rf"export const {constant} = \{{(.*?)\}} as const", host, re.DOTALL)
        assert host_table is not None
        actual_actions = dict(re.findall(r"'([^']+)': '([^']+)'", host_table.group(1)))
        documented_block = _extract_marked_block(source, f"{constant}_DOCS")
        documented_actions = dict(re.findall(r"'([^']+)': \{ permission: '([^']+)'", documented_block))
        assert documented_actions == actual_actions
