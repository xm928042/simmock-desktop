from __future__ import annotations

import pytest

from simmock_engine.bilingual import BilingualError, BilingualText, BilingualValueError, en_of
from simmock_engine.datetimes import local_tz, localize_datetimes, now_local, now_utc, to_local_text, utc_epoch
from simmock_engine.outbound import (
    DesktopOutboundPolicy,
    OutboundBlocked,
    StrictServerOutboundPolicy,
    get_active_outbound_policy,
    use_outbound_policy,
)


def test_bilingual_error_keeps_zh_and_en_separated():
    text = BilingualText(zh="命中出站黑名单", en="Blocked by outbound denylist")
    err = OutboundBlocked(
        "errors.outbound.blocked",
        text.zh,
        text.en,
        code="denylist_blocked",
    )
    assert isinstance(err, BilingualError)
    assert "命中" in str(err)
    assert err.en == "Blocked by outbound denylist"
    assert not any("\u4e00" <= ch <= "\u9fff" for ch in err.en)


def test_en_of_never_leaks_chinese_into_english_slot():
    pure_zh = ValueError("纯中文报错信息")
    assert en_of(pure_zh, "Generic error") == "Generic error"

    bilingual = BilingualValueError("中文提示", "English detail")
    assert en_of(bilingual, "Generic error") == "English detail"

    pure_en = RuntimeError("Connection reset by peer")
    assert en_of(pure_en, "Generic error") == "Connection reset by peer"


def test_local_tz_and_datetime_helpers():
    dt_local = now_local()
    dt_utc = now_utc()
    assert dt_local.tzinfo is not None
    assert dt_utc.tzinfo is not None
    assert local_tz() is not None

    epoch = utc_epoch(dt_utc)
    assert epoch > 1_700_000_000

    localized = localize_datetimes({"ts": dt_utc, "nested": [dt_utc]})
    assert isinstance(localized["ts"], str) and isinstance(localized["nested"][0], str)
    assert isinstance(to_local_text(dt_utc), str)


def test_desktop_outbound_allows_loopback_unless_self_mock_port_or_denylisted():
    policy = DesktopOutboundPolicy(
        denylist=("10.9.9.9",),
        self_ports_provider=lambda: {9001},
    )
    policy.assert_url_allowed("http://127.0.0.1:8080/api/ping")

    with pytest.raises(OutboundBlocked) as exc_self:
        policy.assert_url_allowed("http://127.0.0.1:9001/orders")
    assert exc_self.value.code == "self_loop_blocked"

    with pytest.raises(OutboundBlocked) as exc_deny:
        policy.assert_url_allowed("http://10.9.9.9/secret")
    assert exc_deny.value.code == "denylist_blocked"


def test_strict_server_outbound_blocks_private_and_loopback():
    strict = StrictServerOutboundPolicy(allow_private=False)
    with pytest.raises(OutboundBlocked) as exc:
        strict.assert_url_allowed("http://127.0.0.1:8080/internal")
    assert exc.value.code == "private_blocked"


def test_use_outbound_policy_context_isolation():
    default_pol = get_active_outbound_policy()
    assert isinstance(default_pol, DesktopOutboundPolicy)

    custom = DesktopOutboundPolicy(self_ports_provider=lambda: {9123})
    with use_outbound_policy(custom):
        assert get_active_outbound_policy() is custom
        with pytest.raises(OutboundBlocked) as exc:
            get_active_outbound_policy().assert_url_allowed("http://localhost:9123/test")
        assert exc.value.code == "self_loop_blocked"

    assert get_active_outbound_policy() is default_pol
