"""Self-signed SAN TLS certificate generator for WebXR HTTPS/WSS over LAN & Tailscale."""

from __future__ import annotations

import ipaddress
import os
import socket
import subprocess
from pathlib import Path
import time
from typing import Dict, List, Optional, Tuple

_IP_CACHE_TTL = 15.0
_IP_CACHE: Optional[Tuple[float, Dict[str, List[str]]]] = None


def discover_host_ips(*, force: bool = False) -> Dict[str, List[str]]:
    """Return discovered local LAN IPv4s and Tailscale IPv4s (cached for 15s)."""
    global _IP_CACHE
    now = time.monotonic()
    if not force and _IP_CACHE is not None and (now - _IP_CACHE[0]) < _IP_CACHE_TTL:
        cached = _IP_CACHE[1]
        return {
            "lan_ips": list(cached["lan_ips"]),
            "tailscale_ips": list(cached["tailscale_ips"]),
        }

    lan_ips: List[str] = []
    tailscale_ips: List[str] = []

    # 1. Try tailscale CLI
    try:
        out = subprocess.check_output(
            ["tailscale", "ip", "-4"],
            stderr=subprocess.DEVNULL,
            timeout=2,
            text=True,
        )
        for line in out.splitlines():
            ip = line.strip()
            if _is_valid_ipv4(ip) and ip not in tailscale_ips:
                tailscale_ips.append(ip)
    except Exception:
        pass

    # 2. Try `hostname -I`
    try:
        out = subprocess.check_output(
            ["hostname", "-I"],
            stderr=subprocess.DEVNULL,
            timeout=2,
            text=True,
        )
        for token in out.split():
            ip = token.strip()
            if not _is_valid_ipv4(ip):
                continue
            addr = ipaddress.IPv4Address(ip)
            if addr.is_loopback:
                continue
            # Tailscale CGNAT range 100.64.0.0/10
            if addr in ipaddress.IPv4Network("100.64.0.0/10"):
                if ip not in tailscale_ips:
                    tailscale_ips.append(ip)
            elif not ip.startswith("172.17."):
                if ip not in lan_ips:
                    lan_ips.append(ip)
    except Exception:
        pass

    # 3. Fallback UDP socket probe for default outbound LAN IP
    if not lan_ips:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("8.8.8.8", 80))
                ip = s.getsockname()[0]
                if _is_valid_ipv4(ip) and ip not in lan_ips and ip not in tailscale_ips:
                    lan_ips.append(ip)
        except Exception:
            pass

    result = {
        "lan_ips": lan_ips,
        "tailscale_ips": tailscale_ips,
    }
    _IP_CACHE = (now, result)
    return {
        "lan_ips": list(lan_ips),
        "tailscale_ips": list(tailscale_ips),
    }


def _is_valid_ipv4(value: str) -> bool:
    try:
        ipaddress.IPv4Address(value)
        return True
    except ValueError:
        return False


def ensure_tls_certificate(
    cert_dir: Path,
    extra_ips: Optional[List[str]] = None,
    extra_dns: Optional[List[str]] = None,
    force: bool = False,
) -> Tuple[Path, Path, Dict[str, List[str]]]:
    """Generate or reuse a self-signed SAN X.509 certificate for HTTPS/WebXR.

    Quest Browser requires a secure HTTPS context for `navigator.xr`.
    """
    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / "cert.pem"
    key_path = cert_dir / "key.pem"
    meta_path = cert_dir / "sans.txt"

    discovered = discover_host_ips(force=True)
    hostname = socket.gethostname()

    dns_names: List[str] = ["localhost"]
    if hostname and hostname not in dns_names:
        dns_names.append(hostname)
    for d in extra_dns or []:
        if d and d not in dns_names:
            dns_names.append(d)

    ip_list: List[str] = ["127.0.0.1"]
    for ip in discovered["lan_ips"] + discovered["tailscale_ips"] + (extra_ips or []):
        if _is_valid_ipv4(ip) and ip not in ip_list:
            ip_list.append(ip)

    san_entries = [f"DNS:{d}" for d in dns_names] + [f"IP:{ip}" for ip in ip_list]
    san_line = ",".join(san_entries)

    if (
        not force
        and cert_path.exists()
        and key_path.exists()
        and meta_path.exists()
        and meta_path.read_text(encoding="utf-8").strip() == san_line
    ):
        return cert_path, key_path, {"dns": dns_names, "ips": ip_list}

    openssl_cfg = cert_dir / "openssl.cnf"
    cfg_text = (
        "[req]\n"
        "default_bits = 2048\n"
        "prompt = no\n"
        "default_md = sha256\n"
        "distinguished_name = dn\n"
        "x509_extensions = v3_ext\n\n"
        "[dn]\n"
        "CN = zoth-vr-desk.local\n"
        "O = Neal Frazier Tech\n\n"
        "[v3_ext]\n"
        "basicConstraints = CA:FALSE\n"
        "keyUsage = digitalSignature, keyEncipherment\n"
        "extendedKeyUsage = serverAuth\n"
        f"subjectAltName = {san_line}\n"
    )
    openssl_cfg.write_text(cfg_text, encoding="utf-8")

    cmd = [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "365",
        "-nodes",
        "-keyout",
        str(key_path),
        "-out",
        str(cert_path),
        "-config",
        str(openssl_cfg),
    ]
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=15,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"openssl failed ({proc.returncode}): {proc.stderr.strip()}")

    try:
        os.chmod(key_path, 0o600)
    except OSError:
        pass

    meta_path.write_text(san_line + "\n", encoding="utf-8")
    return cert_path, key_path, {"dns": dns_names, "ips": ip_list}
