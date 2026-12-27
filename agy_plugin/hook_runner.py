"""Cold hook path. Drop all text and never open the memory database here."""
import json
import re
import sys

from local_link import lookup, send


def skip(data):
    for section in (data, data.get("annotations", {}), data.get("metadata", {})):
        if not isinstance(section, dict):
            return True
        if (section.get("partition", "work") != "work" or
                str(section.get("visibility", "")).lower() in ("private", "incognito") or
                str(section.get("title", "")).startswith("__nekogravity_") or
                any(section.get(k) for k in ("private","is_private","isPrivate","incognito",
                                             "ephemeral","stop_hook_active"))):
            return True
        tags = section.get("tags", [])
        if not isinstance(tags,list) or any(not isinstance(t,str) or t.lower() in
                ("nekogravity-soul","chat","private","incognito") for t in tags):
            return True
    return False


def unique(pairs):
    d = dict(pairs)
    if len(d)!=len(pairs):
        raise ValueError
    return d


def run():
    raw = sys.stdin.buffer.read(65537)
    if len(raw)>65536:
        return
    data = json.loads(raw or b"{}", object_pairs_hook=unique)
    if skip(data) or ("conversation" in data and skip(data["conversation"])):
        return
    event = data.get("hook_event_name",data.get("event",sys.argv[1] if len(sys.argv)>1 else ""))
    if event not in ("Stop","SessionStart"):
        return
    payload = {"event":event}
    if event=="Stop":
        cid = data.get("conversation_id",data.get("session_id"))
        if not isinstance(cid,str) or not re.fullmatch("[a-zA-Z0-9_-]{1,128}",cid):
            return
        payload["id"] = cid
    _, port, key = lookup("hook")
    r = send(port,"/api/hooks/event",payload,key=key,role="hook",timeout=.14)
    if event=="SessionStart":
        sys.stdout.buffer.write(r.get("context","").encode()[:1499].decode("utf-8","ignore").encode())


if __name__=="__main__":
    try:
        run()
    except Exception:
        pass  # No daemon, malformed event or timeout must never stall the host.
