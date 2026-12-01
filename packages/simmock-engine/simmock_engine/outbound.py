"""Injectable outbound URL security policy and self-loop guard."""

from __future__ import annotations

import ipaddress
import socket
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Protocol, runtime_checkable
from urllib.parse import urlsplit

from simmock_engine.bilingual import BilingualError

_LOCAL_HOSTNAMES = frozenset({"localhost", "127.0.0.1", "::1", "0.0.0.0"})
_PRIVATE_NETS = (
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


class OutboundBlocked(BilingualError):
    """Raised when an outbound HTTP URL violates policy or targets a self Mock port."""

    def __init__(
        self,
        key: str,
        zh: str,
        en: str,
        *,
        code: str = "private_blocked",
    ) -> None:
        super().__init__(key, zh, en)
        self.code = code


@runtime_checkable
class OutboundPolicy(Protocol):
    """Protocol implemented by desktop or strict server outbound guards."""

    def assert_url_allowed(self, url: str) -> None:
        """Raise OutboundBlocked if `url` is not permitted."""


@dataclass(frozen=True)
class _RuleEntry:
    raw: str
    port: int | None
    kind: str  # ip | cidr | domain
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address | None = None
    net_obj: ipaddress.IPv4Network | ipaddress.IPv6Network | None = None
    domain: str = ""


def _parse_entry(raw_text: str) -> _RuleEntry | None:
    text = raw_text.strip().lower()
    if not text:
        return None
    port: int | None = None
    host = text
    if text.startswith("[") and "]" in text:
        end = text.index("]")
        host = text[1:end]
        rest = text[end + 1 :]
        if rest.startswith(":") and rest[1:].isdigit():
            port = int(rest[1:])
    elif text.count(":") == 1:
        maybe_host, maybe_port = text.rsplit(":", 1)
        if maybe_port.isdigit():
            host = maybe_host
            port = int(maybe_port)
    try:
        ip_obj = ipaddress.ip_address(host)
        return _RuleEntry(raw=text, port=port, kind="ip", ip_obj=ip_obj)
    except ValueError:
        pass
    try:
        net_obj = ipaddress.ip_network(host, strict=False)
        return _RuleEntry(raw=text, port=port, kind="cidr", net_obj=net_obj)
    except ValueError:
        pass
    return _RuleEntry(raw=text, port=port, kind="domain", domain=host)


def _normalize_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def _is_private_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    norm = _normalize_ip(ip)
    return norm.is_loopback or norm.is_private or norm.is_link_local or norm.is_reserved or any(
        norm in net for net in _PRIVATE_NETS if norm.version == net.version
    )


def _resolve_ips(host: str) -> list[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    clean = host.strip().strip("[]")
    try:
        return [_normalize_ip(ipaddress.ip_address(clean))]
    except ValueError:
        pass
    ips: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    try:
        for info in socket.getaddrinfo(clean, None, proto=socket.IPPROTO_TCP):
            addr = info[4][0].split("%", 1)[0]
            try:
                norm = _normalize_ip(ipaddress.ip_address(addr))
                if norm not in ips:
                    ips.append(norm)
            except ValueError:
                continue
    except OSError:
        return []
    return ips


def _entry_matches(
    entry: _RuleEntry,
    host: str,
    port: int | None,
    ips: list[ipaddress.IPv4Address | ipaddress.IPv6Address],
) -> bool:
    if entry.port is not None and port != entry.port:
        return False
    if entry.kind == "ip" and entry.ip_obj is not None:
        return any(ip == _normalize_ip(entry.ip_obj) for ip in ips)
    if entry.kind == "cidr" and entry.net_obj is not None:
        return any(ip.version == entry.net_obj.version and ip in entry.net_obj for ip in ips)
    if entry.kind == "domain":
        h = host.strip().lower().rstrip(".")
        d = entry.domain.rstrip(".")
        return h == d or h.endswith("." + d)
    return False


def _parse_url_target(url: str) -> tuple[str, int]:
    parts = urlsplit(url.strip())
    if parts.scheme.lower() not in {"http", "https"} or not parts.hostname:
        raise OutboundBlocked(
            "errors.outbound.invalidUrl",
            f"不支持或非法的出站 URL：{url}",
            f"Invalid or unsupported outbound URL: {url}",
            code="invalid_url",
        )
    port = parts.port or (443 if parts.scheme.lower() == "https" else 80)
    return parts.hostname, port


def _is_local_target(host: str, ips: list[ipaddress.IPv4Address | ipaddress.IPv6Address]) -> bool:
    low = host.strip().lower().strip("[]")
    if low in _LOCAL_HOSTNAMES or low.endswith(".localhost"):
        return True
    return any(_normalize_ip(ip).is_loopback for ip in ips)


class DesktopOutboundPolicy:
    """Default desktop policy: allows local/private networks while enforcing denylist and self-loop protection."""

    def __init__(
        self,
        *,
        allow_private: bool = True,
        allowlist: tuple[str, ...] = (),
        denylist: tuple[str, ...] = (),
        self_ports_provider: Callable[[], set[int]] | None = None,
    ) -> None:
        self.allow_private = allow_private
        self.allowlist = tuple(allowlist)
        self.denylist = tuple(denylist)
        self.self_ports_provider = self_ports_provider

    def assert_url_allowed(self, url: str) -> None:
        host, port = _parse_url_target(url)
        ips = _resolve_ips(host)

        for raw in self.denylist:
            entry = _parse_entry(raw)
            if entry and _entry_matches(entry, host, port, ips):
                raise OutboundBlocked(
                    "errors.outbound.denylist",
                    f"目标地址命中出站黑名单：{host}",
                    f"Target host blocked by outbound denylist: {host}",
                    code="denylist_blocked",
                )

        if self.self_ports_provider is not None:
            self_ports = self.self_ports_provider()
            if port in self_ports and _is_local_target(host, ips):
                raise OutboundBlocked(
                    "errors.outbound.selfLoop",
                    f"禁止回环访问自身运行中的 Mock 端口 :{port}",
                    f"Blocked self-loop request to active local mock port :{port}",
                    code="self_loop_blocked",
                )

        if not self.allow_private:
            if not ips:
                raise OutboundBlocked(
                    "errors.outbound.dnsError",
                    f"无法解析目标主机名：{host}",
                    f"DNS resolution failed for target host: {host}",
                    code="dns_error",
                )
            if any(_is_private_ip(ip) for ip in ips):
                allow_entries = [e for raw in self.allowlist if (e := _parse_entry(raw)) is not None]
                if not any(_entry_matches(entry, host, port, ips) for entry in allow_entries):
                    raise OutboundBlocked(
                        "errors.outbound.private",
                        f"私有或环回地址未在允许名单中：{host}",
                        f"Private or loopback target blocked by outbound policy: {host}",
                        code="private_blocked",
                    )


class StrictServerOutboundPolicy(DesktopOutboundPolicy):
    """Server-aligned policy that blocks private/loopback networks unless allowlisted."""

    def __init__(
        self,
        *,
        allow_private: bool = False,
        allowlist: tuple[str, ...] = (),
        denylist: tuple[str, ...] = (),
    ) -> None:
        super().__init__(
            allow_private=allow_private,
            allowlist=allowlist,
            denylist=denylist,
            self_ports_provider=None,
        )


_DEFAULT_DESKTOP_POLICY = DesktopOutboundPolicy()
outbound_policy_var: ContextVar[OutboundPolicy | None] = ContextVar(
    "simmock_engine_outbound_policy",
    default=None,
)


def get_active_outbound_policy() -> OutboundPolicy:
    """Return the active ContextVar OutboundPolicy or the default desktop policy."""
    return outbound_policy_var.get() or _DEFAULT_DESKTOP_POLICY


@contextmanager
def use_outbound_policy(policy: OutboundPolicy | None) -> Iterator[None]:
    """Bind an OutboundPolicy for the duration of the current context."""
    if policy is None:
        yield
        return
    token = outbound_policy_var.set(policy)
    try:
        yield
    finally:
        outbound_policy_var.reset(token)
