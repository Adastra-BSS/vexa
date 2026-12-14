"""The Backend port — the kernel's one dependency on HOW a workload runs. The kernel orchestrates the
lifecycle; a backend just starts/observes/stops a workload. docker/k8s implement this same Protocol."""
from __future__ import annotations

from typing import Optional, Protocol

from .models import Resources
from .profiles import Runnable


# What a backend's optional ``presence(handle)`` answers about a started workload: still running on
# the substrate, finished there, gone from it, or not knowable right now. EXITED and GONE are evidence
# the kernel's pod watch (Runtime.reap_missing) acts on - EXITED with the workload's own exit code -
# and UNKNOWN is no answer at all.
PRESENT = "present"
EXITED = "exited"
GONE = "gone"
UNKNOWN = "unknown"


class WorkloadHandle:
    """An opaque, backend-specific handle to a started workload."""
    __slots__ = ("id", "_impl")

    def __init__(self, id: str, impl: object) -> None:
        self.id = id
        self._impl = impl


class Backend(Protocol):
    name: str

    def start(self, workload_id: str, runnable: Runnable, env: dict[str, str],
              resources: Optional["Resources"] = None) -> WorkloadHandle:
        """Start the workload. ``resources`` is the spec's requests/limits, honoured by the backends
        whose substrate can express them (k8s) and ignored by those that cannot."""
        ...
    def exit_code(self, h: WorkloadHandle) -> Optional[int]:
        """None while running; the exit code once exited."""
        ...
    def terminate(self, h: WorkloadHandle) -> None:
        """Graceful stop (SIGTERM)."""
        ...
    def kill(self, h: WorkloadHandle) -> None:
        """Force stop (SIGKILL)."""
        ...
    def cleanup(self, h: WorkloadHandle) -> None:
        """Reclaim resources (destroy)."""
        ...
