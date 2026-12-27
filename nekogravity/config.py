"""Portable source checkout or per-user install. No I/O during import."""
from pathlib import Path
from typing import Literal

from .runtime_paths import HOOK_BYTES, PREFIX, TAG, storage_path

Partition = Literal["work", "chat"]
ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SKIN = "starlight-mochi"
DEFAULT_PERSONA = "starlight_mochi"
PERSONAS = Path(__file__).parent / "personas"
_MODELS = {"flash_lite": "轻量闪思", "gemini-4-hydrogen-medium": "星辰 Hydrogen",
           "flash": "疾风 Flash", "gemini-helium-medium": "明月 Helium"}
MODELS = tuple(_MODELS)
_CHANNELS = {"demo_offline": "未连接 · 演示态", "env_rpc": "AGY 直连", "sidecar_rpc": "插件桥接"}
TRACE_WARNINGS = {
    "inference_attempt_failed": "一次推理未成功，已尝试重连",
    "cleanup_failed": "会话清理未确认，请检查 AGY",
    "unverified_citation": "已忽略无法核对的引用",
    "rejected_delta": "已过滤不符合要求的记忆",
    "action_normalized": "已按心情调整动作",
    "activity_unavailable": "暂时无法获取活动状态",
    "quota_unavailable": "暂时无法获取额度",
}
PORT_RANGE = (1, 65535)
RECALL_ITEMS = 6
RECALL_BYTES = 3000
PROMPT_TIMEOUT = 45.0
POLL_INTERVAL = 0.20
IDLE_COOLDOWN = 90
MOOD_HALF_LIFE = 3600
MIN_CONFIDENCE = 0.65
BACKUPS = 10
MOODS = ("idle", "happy", "curious", "sleep", "work", "eat", "drag", "peek", "shy", "proud")


def model_display_name(model: str | None) -> str:
    return _MODELS.get(model, "其他模型" if model else "未调用模型")


def channel_display_name(channel: str) -> str:
    return _CHANNELS.get(channel, "未知通道")


def display_labels() -> dict:
    """Serve the same vocabulary to the browser without changing signed traces."""
    return dict(models=_MODELS.copy(), channels=_CHANNELS.copy(), warnings=TRACE_WARNINGS.copy())


def data_dir() -> Path:
    """An explicit override wins. Portable checkouts carry pyproject.toml."""
    return Path(storage_path())


def partition_name(value: str) -> Partition:
    """Allow only the two fixed identifiers used for SQL table selection."""
    if value not in ("work", "chat"):
        raise ValueError("invalid partition")
    return value

