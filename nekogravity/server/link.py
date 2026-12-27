"""The same stdlib transport is bundled into the standalone plugin."""
from importlib.util import find_spec

if find_spec("nekogravity.agy_plugin"):
    from ..agy_plugin.local_link import lookup, publish, send, sign
else:
    from agy_plugin.local_link import lookup, publish, send, sign
