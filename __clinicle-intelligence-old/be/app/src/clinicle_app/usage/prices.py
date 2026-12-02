"""The operator's own sell prices: a port of be/ai/server/prices.ts.

The price list is the Node server's (config `billing.prices`, read only with the `billing` entitlement), answered by
its host socket. The config schema holds each entry to `{inputPerMillion, outputPerMillion, cachedInputPerMillion?}`,
numbers from 0 to 1,000,000. Every sum is a double's, in JavaScript's order, so an amount here is the same number.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import cast

from ..core.jscompat import UNDEFINED, is_js_number, js_to_string

PriceList = Mapping[str, object]


def _nullish(value: object) -> bool:
    return value is None or value is UNDEFINED


def price_for(turn: Mapping[str, object], prices: PriceList) -> object:
    """The price for `driver/model`, else the model's, else `default`; None when there is none."""
    model = js_to_string(turn.get("model", UNDEFINED))
    driver_key = f"{js_to_string(turn.get('driverKind', UNDEFINED))}/{model}"
    for key in (driver_key, model, "default"):
        price = prices.get(key, UNDEFINED)
        if not _nullish(price):
            return price
    return None


def _clean(value: object) -> float:
    """prices.ts clean: a finite number, at least 0 (not truncated)."""
    if not is_js_number(value) or not math.isfinite(cast(float, value)):
        return 0.0
    return max(0.0, float(cast(float, value)))


def billable_for(turn: Mapping[str, object], prices: PriceList) -> float | None:
    """What the operator bills for a turn: fresh input, cached input (at its own rate, else the input rate) and output,
    per million tokens. None when no price applies."""
    price = price_for(turn, prices)
    if price is None:
        return None
    rates = cast(Mapping[str, object], price)
    tokens_in = _clean(turn.get("input", UNDEFINED))
    cached = min(_clean(turn.get("cachedInput", UNDEFINED)), tokens_in)
    fresh = tokens_in - cached
    input_rate = float(cast(float, rates["inputPerMillion"]))
    cached_rate_raw = rates.get("cachedInputPerMillion", UNDEFINED)
    cached_rate = input_rate if _nullish(cached_rate_raw) else float(cast(float, cached_rate_raw))
    output_rate = float(cast(float, rates["outputPerMillion"]))
    output = _clean(turn.get("output", UNDEFINED))
    return (fresh * input_rate + cached * cached_rate + output * output_rate) / 1_000_000
