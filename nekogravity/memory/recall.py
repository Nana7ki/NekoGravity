"""CJK-aware indexed retrieval and a dependency-free fallback."""
import math
import re
import sqlite3
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from ..common import dumps, strict_json
from ..config import RECALL_BYTES, RECALL_ITEMS, partition_name
from ..redactor import redact

if TYPE_CHECKING:
    from .store import MemoryStore

_CJK = r"\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff"
_WORDS = re.compile(fr"[{_CJK}]+|[^\W_{_CJK}]+")


def terms(text: str) -> list[str]:
    """Emit case-folded words and overlapping CJK characters and bigrams."""
    result = []
    for word in _WORDS.findall(text.casefold()):
        if re.match(fr"[{_CJK}]", word):
            result.extend(word)
            result.extend(word[i:i+2] for i in range(len(word)-1))
        else:
            result.append(word)
    return result


def has_fts(c: sqlite3.Connection, p: str) -> bool:
    """Check both the physical partition index and this SQLite runtime."""
    return bool(c.execute("SELECT 1 FROM sqlite_master WHERE name=?", (p + "_fts",)).fetchone()
                and c.execute("SELECT 1 FROM pragma_module_list WHERE name='fts5'").fetchone())


@dataclass(frozen=True)
class Recall:
    text: str
    ids: list[str]
    backend: str


class MemoryRecall:
    def __init__(self, store: "MemoryStore", *, use_fts: bool = True) -> None:
        self.store = store
        self.use_fts = use_fts

    def recall(self, query: str, partition: str, *, max_items: int = RECALL_ITEMS,
               max_bytes: int = RECALL_BYTES) -> Recall:
        """Budget includes IDs, escaped content, separators and all multibyte text."""
        p = partition_name(partition)
        if type(max_items) is not int or type(max_bytes) is not int or min(max_items, max_bytes) < 0:
            raise ValueError("invalid recall budget")
        if not max_items or not max_bytes:
            return Recall("", [], "lexical")
        text = redact(query)[:1024]
        # Preserve bigrams even if the first CJK run alone exceeds the term limit.
        keys = sorted(dict.fromkeys(terms(text)), key=lambda k: len(k) == 1)[:96]
        if len(keys) > 1:
            # Ignore conversational particles, but retain semantic single characters.
            keys = [k for k in keys if len(k) > 1 or k not in "的了过呢吧吗呀啊着是我你他她这那就和与在也很有点"]
        preference = p == "chat" and any(cue in text for cue in ("推荐", "想要", "喜欢", "偏好", "爱好", "最爱", "选什么"))
        with self.store.db.connection() as c:
            indexed = bool(keys and self.use_fts and has_fts(c, p))
            population = c.execute(f"""SELECT count(*) FROM {p}_memories
                WHERE partition=? AND status='active'""", (p,)).fetchone()[0]
            if not keys and (p == "chat" or text.strip()):
                rows = []
            elif indexed:
                search = " OR ".join(f'"{k}"' for k in keys)
                rows = c.execute(f"""SELECT m.*,rank FROM {p}_fts f JOIN {p}_memories m
                    ON m.id=f.id WHERE {p}_fts MATCH ? AND f.partition=? AND m.partition=?
                    AND m.status='active' ORDER BY rank LIMIT 512""", (search, p, p)).fetchall()
            else:
                rows = c.execute(f"""SELECT *,0 AS rank FROM {p}_memories WHERE partition=?
                    AND status='active' ORDER BY occurred_at DESC""" + ("" if keys else " LIMIT 512"), (p,)).fetchall()
            # Corrections are new rows. created_at reflects edits, occurred_at may be backdated.
            recent = []
            if p == "chat":
                recent = c.execute("""SELECT id,content FROM chat_memories
                    WHERE partition='chat' AND status='active' AND confidence>=0.7
                    AND kind IN ('preference','mood','event','fact')
                    ORDER BY created_at DESC,rowid DESC LIMIT ?""", (min(max_items, population),)).fetchall()

        now = datetime.now(UTC)
        docs = [(r, Counter(terms(r["content"])), set(terms(" ".join(strict_json(r["tags_json"]))))) for r in rows]
        df = Counter(k for _, counts, tags in docs for k in keys if k in counts or k in tags)
        ranked = []
        for r, counts, tags in docs:
            score = 0.0 if keys else 1.0
            norm = 0.45 + 0.55 * sum(counts.values()) / 48
            matches = 0
            for k in keys:
                freq = counts[k] + 4 * (k in tags)
                if freq:
                    idf = math.log1p((max(population, len(docs)) - df[k] + .5) / (df[k] + .5))
                    weight = 3 if len(k) > 1 else min(1.4, .4 + idf / 3)
                    matches += len(k)
                    score += weight * idf * freq * 2.2 / (freq + 1.2 * norm)
            # A single common character in a longer sentence is weak evidence.
            # Let the high-confidence chat fallback supply it instead of guessing.
            if matches == 1 and len(keys) > 1 and score < .5:
                continue
            if preference and r["kind"] == "preference":
                score *= 1.45
            age = max(0, (now - datetime.fromisoformat(r["occurred_at"])).total_seconds())
            score *= (0.20 + 0.80 * 2 ** (-age / 7776000)) * r["confidence"]
            score *= 1 + min(.25, -r["rank"] / 10)
            if score > 0:
                ranked.append((score, r["occurred_at"], r["id"], r["content"]))

        def candidates():
            for _, _, mid, content in sorted(ranked, reverse=True):
                yield mid, content, {}
            for r in recent:
                yield r["id"], r["content"], {"reason": "recency_fallback"}

        lines, ids = [], []
        for mid, content, meta in candidates():
            if len(ids) >= max_items or max_bytes < 1:
                break
            if mid in ids:
                continue
            remaining = max_bytes - bool(lines)
            body = redact(content)[:480]
            line = dumps({"id": mid, "text": body, **meta})
            if len(line.encode()) > remaining:
                # Find a valid UTF-8 prefix including JSON escaping and reason metadata.
                lo, hi = 0, len(body)
                while lo < hi:
                    n = (lo + hi + 1) // 2
                    trial = dumps({"id": mid, "text": body[:n] + "…", **meta})
                    if len(trial.encode()) <= remaining:
                        lo, line = n, trial
                    else:
                        hi = n - 1
                if not lo:
                    continue
            lines.append(line)
            ids.append(mid)
            max_bytes = remaining - len(line.encode())
        return Recall("\n".join(lines), ids, "fts5" if indexed else "lexical")
