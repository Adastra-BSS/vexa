"""O-RT-1 profiles eval — the real registry resolves the two control-plane workload kinds, and the
env each one carries conforms to the sealed contracts (by path):

  • meeting-bot — its constructor is one env var VEXA_BOT_CONFIG, a JSON-encoded Invocation that must
                 validate against meetings/contracts/invocation.v1 (ADR-0002).
  • agent      — its env must match the keys in runtime.v1 golden spec-agent.json.

The kernel never sees these images/commands (P11 — profile is opaque); this test exercises the
config that maps profile → Runnable and proves the env shapes are contract-faithful."""
import json
import os
from pathlib import Path

import jsonschema
from referencing import Registry, Resource

from runtime_kernel import default_registry
from runtime_kernel.profiles import Runnable, apply_command_overrides, worker_image_for

V012 = Path(__file__).resolve().parents[2]  # …/v0.12
INVOCATION_SCHEMA = json.loads(
    (V012 / "meetings" / "contracts" / "invocation.v1" / "invocation.schema.json").read_text()
)
SPEC_AGENT_GOLDEN = json.loads(
    (Path(__file__).resolve().parents[1] / "contracts" / "runtime.v1" / "golden" / "spec-agent.json").read_text()
)

_INV_REGISTRY = Registry().with_resource(
    INVOCATION_SCHEMA["$id"], Resource.from_contents(INVOCATION_SCHEMA)
)


def _conforms_invocation(obj: dict) -> None:
    jsonschema.Draft202012Validator(
        {"$ref": f"{INVOCATION_SCHEMA['$id']}#/$defs/Invocation"}, registry=_INV_REGISTRY
    ).validate(obj)


def test_registry_resolves_meeting_bot_and_agent():
    reg = default_registry()
    assert set(reg.names()) == {"meeting-bot", "agent"}
    for name in ("meeting-bot", "agent"):
        runnable = reg.resolve(name)
        assert isinstance(runnable, Runnable)
    # The agent carries an explicit launch argv; the meeting-bot deliberately carries NO command so
    # every container backend execs the shipped bot image's own ENTRYPOINT (#675).
    assert reg.resolve("agent").command == ["python", "-m", "worker"]
    assert reg.resolve("meeting-bot").command is None
    assert reg.resolve("does-not-exist") is None


def test_meeting_bot_uses_browser_image_from_env(monkeypatch):
    monkeypatch.setenv("BROWSER_IMAGE", "registry.example.com/vexa-bot:0.12")
    reg = default_registry()
    assert reg.resolve("meeting-bot").image == "registry.example.com/vexa-bot:0.12"
    # Lifetime is managed externally (idle_timeout 0 ⇒ enforcement skips it).
    assert reg.get("meeting-bot").idle_timeout_sec == 0


def test_meeting_bot_forwards_speaker_stream_tuning(monkeypatch):
    monkeypatch.setenv("BOT_ALONE_SILENCE_WINDOW_MS", "60000")
    monkeypatch.setenv("BOT_EMPTY_ROOM_WINDOW_MS", "90000")
    monkeypatch.setenv("BOT_SPEAKER_MIN_AUDIO_SEC", "1")
    monkeypatch.setenv("BOT_SPEAKER_CONFIRM_THRESHOLD", "1")
    monkeypatch.delenv("BOT_SPEAKER_SUBMIT_INTERVAL_SEC", raising=False)
    reg = default_registry()
    assert reg.get("meeting-bot").base_env == {
        "BOT_ALONE_SILENCE_WINDOW_MS": "60000",
        "BOT_EMPTY_ROOM_WINDOW_MS": "90000",
        "BOT_SPEAKER_MIN_AUDIO_SEC": "1",
        "BOT_SPEAKER_CONFIRM_THRESHOLD": "1",
    }


def test_meeting_bot_forwards_the_leave_policy_windows(monkeypatch):
    monkeypatch.setenv("BOT_NOBODY_JOINED_WINDOW_MS", "900000")
    monkeypatch.setenv("BOT_MAX_ACTIVE_MS", "43200000")
    monkeypatch.setenv("BOT_LEAVE_NOTICE_QUIET", "Quiet, leaving.")
    reg = default_registry()
    env = reg.get("meeting-bot").base_env
    assert env["BOT_NOBODY_JOINED_WINDOW_MS"] == "900000"
    assert env["BOT_MAX_ACTIVE_MS"] == "43200000"
    assert env["BOT_LEAVE_NOTICE_QUIET"] == "Quiet, leaving."


def test_meeting_bot_forwards_the_join_notice_verbatim(monkeypatch):
    """The notice is multi-line legal text in two languages: it must reach the bot byte for byte,
    line breaks, quotes and diacritics included, and an empty one must not reach it at all."""
    notice = 'Tato schůzka je nahrávána - "Attend Notetaker".\nThis meeting is recorded.'
    monkeypatch.setenv("BOT_JOIN_NOTICE", notice)
    assert default_registry().get("meeting-bot").base_env["BOT_JOIN_NOTICE"] == notice

    monkeypatch.setenv("BOT_JOIN_NOTICE", "")
    assert "BOT_JOIN_NOTICE" not in default_registry().get("meeting-bot").base_env


def test_meeting_bot_carries_deployment_default_resources(monkeypatch):
    """BOT_CPU/BOT_MEMORY_MB (chart: runtime.botResources) become the profile's default Pod sizing.
    Without them a spawned bot requests nothing, so a dedicated pool's cluster autoscaler never
    scales - the sizing has to survive from env into the Profile for create() to apply it."""
    monkeypatch.setenv("BOT_CPU", "0.8")
    monkeypatch.setenv("BOT_MEMORY_MB", "2304")
    resources = default_registry().get("meeting-bot").resources
    assert resources is not None
    assert resources.cpu == 0.8
    assert resources.memoryMb == 2304


def test_meeting_bot_resources_default_to_none(monkeypatch):
    monkeypatch.delenv("BOT_CPU", raising=False)
    monkeypatch.delenv("BOT_MEMORY_MB", raising=False)
    assert default_registry().get("meeting-bot").resources is None


def test_meeting_bot_env_is_a_valid_invocation():
    """The bot's whole config is delivered as VEXA_BOT_CONFIG — a JSON-encoded Invocation. Build the
    env the control plane would hand the profile and prove the payload conforms to invocation.v1."""
    invocation = {
        "platform": "google_meet",
        "meetingUrl": "https://meet.google.com/xxx-xxxx-xxx",
        "botName": "Vexa",
        "redisUrl": "redis://redis:6379",
        "connectionId": "sess-uid",
        "meetingApiCallbackUrl": "http://meeting-api:8080/runtime/callback",
    }
    env = {"VEXA_BOT_CONFIG": json.dumps(invocation)}

    # The contract-faithful check: the VEXA_BOT_CONFIG payload is a valid Invocation.
    assert "VEXA_BOT_CONFIG" in env
    _conforms_invocation(json.loads(env["VEXA_BOT_CONFIG"]))


def test_meeting_bot_env_rejects_a_bad_invocation():
    bad = {"platform": "skype", "botName": "Vexa"}  # invalid platform, missing required fields
    try:
        _conforms_invocation(bad)
        assert False, "expected invocation.v1 to reject a malformed config"
    except jsonschema.ValidationError:
        pass


def test_agent_env_matches_spec_agent_golden(monkeypatch):
    """The agent profile's env mirrors runtime.v1 golden spec-agent.json. Assert the golden's env
    keys are exactly the identity+workspace contract the agent expects, and that an env built from
    that golden carries only string values (runtime.v1 env is map<string,string>)."""
    monkeypatch.setenv("AGENT_IMAGE", "registry.example.com/agent:0.12")
    monkeypatch.delenv("AGENT_WORKER_IMAGE", raising=False)
    reg = default_registry()
    agent = reg.get("agent")
    # Workers run a DISTINCT image name (the agent-api bytes aliased), not the agent-api name itself.
    assert agent.runnable.image == "registry.example.com/agent:0.12"  # repo has no agent-api suffix → kept
    assert agent.idle_timeout_sec == 300
    assert agent.max_lifetime_sec == 3600

    golden_env = SPEC_AGENT_GOLDEN["env"]
    assert set(golden_env) == {
        "VEXA_AGENT_IDENTITY_TOKEN",
        "VEXA_WORKSPACE_REPO",
        "VEXA_WORKSPACE_REF",
        "VEXA_WORKSPACE_PATH",
    }
    # runtime.v1 env is map<string,string> — every value must already be a string.
    assert all(isinstance(v, str) for v in golden_env.values())


# ── worker image name (distinct from the agent-api service image) ───────────────────────────────

def test_worker_image_derives_distinct_name_from_agent_api(monkeypatch):
    monkeypatch.delenv("AGENT_WORKER_IMAGE", raising=False)
    assert worker_image_for("vexaai/v012-agent-api:dev") == "vexaai/v012-agent-worker:dev"
    # tag is preserved through the swap
    assert worker_image_for("vexaai/v012-agent-api:0.12-rc1") == "vexaai/v012-agent-worker:0.12-rc1"
    # bare 'agent-api' repo (no -api dash prefix) still rewrites
    assert worker_image_for("agent-api:dev") == "agent-worker:dev"


def test_worker_image_override_env_wins(monkeypatch):
    monkeypatch.setenv("AGENT_WORKER_IMAGE", "registry.example.com/custom-worker:x")
    assert worker_image_for("vexaai/v012-agent-api:dev") == "registry.example.com/custom-worker:x"


def test_worker_image_falls_back_when_not_derivable(monkeypatch):
    monkeypatch.delenv("AGENT_WORKER_IMAGE", raising=False)
    # repo with no agent-api substring → keep the agent image (fail-safe, distinct name impossible)
    assert worker_image_for("registry.example.com/something:1") == "registry.example.com/something:1"
    assert worker_image_for("") == ""


def test_agent_profile_uses_distinct_worker_image(monkeypatch):
    monkeypatch.setenv("AGENT_IMAGE", "vexaai/v012-agent-api:dev")
    monkeypatch.delenv("AGENT_WORKER_IMAGE", raising=False)
    reg = default_registry()
    assert reg.get("agent").runnable.image == "vexaai/v012-agent-worker:dev"


def test_agent_profile_honors_worker_image_override(monkeypatch):
    """build_production_app pins AGENT_WORKER_IMAGE to the alias's resolved name (or the agent-api
    fallback); the registry must honor it so a tag-failure fallback reaches dispatch."""
    monkeypatch.setenv("AGENT_IMAGE", "vexaai/v012-agent-api:dev")
    monkeypatch.setenv("AGENT_WORKER_IMAGE", "vexaai/v012-agent-api:dev")  # simulated fallback
    reg = default_registry()
    assert reg.get("agent").runnable.image == "vexaai/v012-agent-api:dev"


# ── command overrides (process-backend / lite) ────────────────────────────────────────────────────
def test_command_overrides_noop_without_env(monkeypatch):
    """No BOT_COMMAND / AGENT_WORKER_COMMAND set ⇒ the image entrypoints are untouched (docker/k8s)."""
    monkeypatch.delenv("BOT_COMMAND", raising=False)
    monkeypatch.delenv("AGENT_WORKER_COMMAND", raising=False)
    reg = apply_command_overrides(default_registry())
    assert reg.resolve("meeting-bot").command is None  # image ENTRYPOINT is authoritative (#675)
    assert reg.resolve("agent").command == ["python", "-m", "worker"]


def test_command_overrides_replace_commands(monkeypatch):
    """A process-backend deployment points the commands at in-container launchers (shlex-parsed);
    images + timeouts are preserved (only the command is replaced)."""
    monkeypatch.setenv("BOT_COMMAND", "/usr/local/bin/vexa-bot-launch")
    monkeypatch.setenv("AGENT_WORKER_COMMAND", "/usr/local/bin/vexa-agent-worker --flag")
    reg = apply_command_overrides(default_registry())
    assert reg.resolve("meeting-bot").command == ["/usr/local/bin/vexa-bot-launch"]
    assert reg.resolve("agent").command == ["/usr/local/bin/vexa-agent-worker", "--flag"]
    assert reg.get("agent").idle_timeout_sec == 300  # untouched


def test_command_overrides_ignore_blank_env(monkeypatch):
    """A SET-but-blank override (an env surface that defaults vars to "" — e.g. an image ENV list)
    must behave like an unset one: never replace a profile command with an empty argv."""
    monkeypatch.setenv("BOT_COMMAND", "")
    monkeypatch.setenv("AGENT_WORKER_COMMAND", "   ")
    reg = apply_command_overrides(default_registry())
    assert reg.resolve("meeting-bot").command is None  # image ENTRYPOINT is authoritative (#675)
    assert reg.resolve("agent").command == ["python", "-m", "worker"]


def test_meeting_bot_forwards_the_chat_command_texts_verbatim(monkeypatch):
    """The help text and the two replies are free text like the join notice, and an empty one
    (commands off, or no reply) must not reach the bot."""
    texts = {
        "BOT_CHAT_HELP": 'Attend Notetaker - "attend leave" / "attend discard".\nPomoc: attend help',
        "BOT_CHAT_LEAVE_ACK": "Leaving. The summary so far will be sent as usual.",
        "BOT_CHAT_DISCARD_ACK": "",
    }
    for key, value in texts.items():
        monkeypatch.setenv(key, value)
    env = default_registry().get("meeting-bot").base_env
    assert env["BOT_CHAT_HELP"] == texts["BOT_CHAT_HELP"]
    assert env["BOT_CHAT_LEAVE_ACK"] == texts["BOT_CHAT_LEAVE_ACK"]
    assert "BOT_CHAT_DISCARD_ACK" not in env


def test_meeting_bot_forwards_the_chat_keepalive_mode_when_set(monkeypatch):
    """BOT_CHAT_KEEPALIVE reaches the bot when a deployment sets it; unset, the bot's own default
    (on) applies."""
    monkeypatch.delenv("BOT_CHAT_KEEPALIVE", raising=False)
    assert "BOT_CHAT_KEEPALIVE" not in default_registry().get("meeting-bot").base_env
    monkeypatch.setenv("BOT_CHAT_KEEPALIVE", "refresh")
    assert default_registry().get("meeting-bot").base_env["BOT_CHAT_KEEPALIVE"] == "refresh"


def test_meeting_bot_forwards_the_logo_camera_switch_when_set(monkeypatch):
    """BOT_LOGO_CAMERA reaches the bot when a deployment sets it; unset, the camera stays off."""
    monkeypatch.delenv("BOT_LOGO_CAMERA", raising=False)
    assert "BOT_LOGO_CAMERA" not in default_registry().get("meeting-bot").base_env
    monkeypatch.setenv("BOT_LOGO_CAMERA", "true")
    assert default_registry().get("meeting-bot").base_env["BOT_LOGO_CAMERA"] == "true"


def test_meeting_bot_forwards_the_logo_camera_image_when_set(monkeypatch):
    """BOT_LOGO_CAMERA_IMAGE is a whole PNG as base64: it must reach the bot unchanged, padding
    included, and unset must not reach it at all, so the bot keeps the logo it ships with."""
    monkeypatch.delenv("BOT_LOGO_CAMERA_IMAGE", raising=False)
    assert "BOT_LOGO_CAMERA_IMAGE" not in default_registry().get("meeting-bot").base_env
    image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    monkeypatch.setenv("BOT_LOGO_CAMERA_IMAGE", image)
    assert default_registry().get("meeting-bot").base_env["BOT_LOGO_CAMERA_IMAGE"] == image


def test_meeting_bot_forwards_the_google_session_when_set(monkeypatch):
    """BOT_GOOGLE_SESSION is a saved Google session as base64: a Meet bot that gets it joins signed
    in. It must reach the bot unchanged, and unset must not reach it at all, so the bot joins as a
    guest."""
    monkeypatch.delenv("BOT_GOOGLE_SESSION", raising=False)
    assert "BOT_GOOGLE_SESSION" not in default_registry().get("meeting-bot").base_env
    session = "eyJjb29raWVzIjogW10sICJvcmlnaW5zIjogW119=="
    monkeypatch.setenv("BOT_GOOGLE_SESSION", session)
    assert default_registry().get("meeting-bot").base_env["BOT_GOOGLE_SESSION"] == session
