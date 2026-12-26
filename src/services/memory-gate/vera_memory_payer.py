"""Hindsight's request extension of a Vera installation (docs/develop/servers/hindsight.md, "Who pays for memory work").

The install mounts this file into Hindsight's container and names it in HINDSIGHT_API_LLM_REQUEST_EXTENSION. Hindsight asks it once
per model call which LLM and credentials the call uses; it asks the memory gate's relay (`model-relay.mjs`), which knows whose the
archive is:

  installation   Hindsight's own model, as configured: the group's archive, a bank that is nobody's.
  person         the call goes to the relay in the dialect of that person's plan or key, naming the bank; the relay spends their account.
  wait           the operation is kept and tried again then (a plan above its window, no account, a relay that does not answer): the
                 one refusal Hindsight keeps without counting a retry is ProviderRateLimitResetError.

It never answers anything else: a relay that cannot be asked holds the work, and nothing falls back on the installation's model.
`check()` says whether this Hindsight still has what the extension hangs on; `veractl doctor` runs it, and loading runs it.
"""

import asyncio
import inspect
import json
import os
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from hindsight_api import operation_runs
from hindsight_api.config import LLMMemberConfig
from hindsight_api.engine import llm_wrapper, memory_engine
from hindsight_api.engine.llm_interface import ProviderRateLimitResetError
from hindsight_api.extensions import loader
from hindsight_api.extensions.llm_request import LLMRequestExtension, LLMRequestOverrides

SELF = "vera_memory_payer:MemoryPayer"
# How long an answer of the relay is used again: one operation makes many calls, and a plan given or a window filled must soon be seen.
ANSWER_SECONDS = 20
ASK_TIMEOUT_SECONDS = 45
UNASKED_RETRY_SECONDS = 60
# How the reason travels inside Hindsight's error to whoever waits on the answer: the gate reads it out and says it in plain words (`payer.mjs`, `waitingWords`).
WAITS = "vera-memory-waits{%s}"


def check():
    """Raises, with what is missing, when this Hindsight no longer asks the extension or no longer keeps what it refuses."""
    missing = []
    if not any(kind.prefix == "LLM_REQUEST" for kind in loader.EXTENSION_KINDS):
        missing.append("the LLM_REQUEST extension kind")
    if 'load_extension("LLM_REQUEST"' not in inspect.getsource(memory_engine):
        missing.append("the engine loading it")
    if "bind_llm_request" not in inspect.getsource(llm_wrapper.LLMProvider.call):
        missing.append("each model call asking it")
    if "except ProviderRateLimitResetError" not in inspect.getsource(memory_engine):
        missing.append("a deferred operation for ProviderRateLimitResetError")
    if not hasattr(operation_runs, "_task"):
        missing.append("the mark of a queued task (operation_runs._task)")
    if os.environ.get("HINDSIGHT_API_LLM_REQUEST_EXTENSION") != SELF:
        missing.append(f"HINDSIGHT_API_LLM_REQUEST_EXTENSION={SELF} in its environment")
    if missing:
        raise RuntimeError(
            "Vera cannot charge memory work to whose archive it is: this Hindsight lacks " + ", ".join(missing)
            + ". Rerun tools/proofs/memory-payer-proof.mjs against the image (docs/develop/servers/hindsight.md, \"Upgrading the image\")."
        )


class MemoryPayer(LLMRequestExtension):
    def __init__(self, config):
        super().__init__(config)
        check()
        self._relay = config["relay"].rstrip("/")
        self._key = os.environ["HINDSIGHT_API_TENANT_API_KEY"]
        self._answers = {}

    async def resolve(self, target):
        if target.bank_id is None:
            return None
        # A queued task is work nobody waits for, which is held while a plan is nearly used up; a request someone waits on never is.
        background = operation_runs._task.get() is not None
        answer = await self._answer(target.bank_id, background)
        payer = answer.get("payer")
        if payer == "installation":
            return None
        if payer == "person":
            openai = answer["format"] == "openai"
            llm = LLMMemberConfig(
                provider="openai" if openai else "anthropic",
                model=answer["model"],
                base_url=self._relay + "/v1" if openai else self._relay,
                api_key=self._key,
            )
            headers = {"x-vera-bank": quote(target.bank_id, safe=""), "x-vera-background": "1" if background else "0"}
            return LLMRequestOverrides(llm=llm, headers=headers)
        retry_at = datetime.fromisoformat(answer["retryAt"].replace("Z", "+00:00"))
        raise ProviderRateLimitResetError(retry_at=retry_at, message=WAITS % answer["reason"])

    async def _answer(self, bank, background):
        held = self._answers.get((bank, background))
        if held and held[0] > time.monotonic():
            return held[1]
        try:
            answer = await asyncio.to_thread(self._ask, bank, background)
            if answer.get("payer") not in ("installation", "person", "wait"):
                raise ValueError("an answer of another shape")
        except Exception as error:
            raise ProviderRateLimitResetError(
                retry_at=datetime.now(timezone.utc) + timedelta(seconds=UNASKED_RETRY_SECONDS),
                message=WAITS % f"the memory relay could not be asked who pays for this archive ({type(error).__name__})",
            ) from error
        self._answers[(bank, background)] = (time.monotonic() + ANSWER_SECONDS, answer)
        return answer

    def _ask(self, bank, background):
        request = urllib.request.Request(
            self._relay + "/v1/payer",
            data=json.dumps({"bank": bank, "background": background}).encode(),
            headers={"content-type": "application/json", "x-api-key": self._key},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=ASK_TIMEOUT_SECONDS) as response:
            return json.loads(response.read())
