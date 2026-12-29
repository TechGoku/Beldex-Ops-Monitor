#!/usr/bin/env python3
"""
Beldex Ops Monitor agent.

Runs on each server (masternode, BelNet exit node, explorer, anything else) and
reports host health, systemd services, docker containers, the local beldexd
(admin RPC) and BelNet to the monitor every `interval` seconds.

Python 3.6+ standard library only. Config: /etc/beldex-agent.json (see
agent.conf.example.json). Usage:
    beldex-agent                 run forever (systemd)
    beldex-agent --print         collect once and print the JSON, send nothing
    beldex-agent --test          collect once, send it, print the response
"""
import argparse
import ipaddress
import json
import os
import random
import re
import signal
import socket
import ssl
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

AGENT_VERSION = "1.3.0"
DEFAULT_CONFIG = "/etc/beldex-agent.json"

DEFAULTS = {
    "monitor_url": "",
    "token": "",
    "interval": 60,
    "role": "server",          # masternode | exitnode | explorer | server
    "services": "auto",        # "auto" or a list of systemd unit names
    "extra_services": [],      # added to auto-detected units
    "containers": [],          # docker container names
    "disks": "auto",           # "auto" or a list of mount points
    "beldexd_rpc": "auto",     # "auto" (every local daemon on 19091 / 29091 / 39091), [] or a list of
                               # http://127.0.0.1:19091 style URLs
    "belnet": "auto",          # "auto", null, or {"dns": "127.3.2.1", "iface": "exit0", "exit": true}
    "http_checks": [],         # [{"name": "explorer", "url": "http://127.0.0.1:8000/"}]
    "tls_verify": True,
}

# Units installed by the Beldex packages / guides, incl. multi-MN templates
# (beldexd, beldex-node@N, beldex-storage-server, storage-server, belnet, belnet-router@N).
AUTO_UNIT_RE = re.compile(r"^(beldex|belnet|storage-server)[\w@.-]*\.service$")
ROLE_UNIT_RE = {
    "explorer": re.compile(r"^(uwsgi|uwsgi-emperor|nginx|caddy|apache2)\.service$"),
}
REAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "bcachefs"}
# RPC ports of beldexd on mainnet, testnet and devnet (cryptonote_config.h).
RPC_PORTS = (19091, 29091, 39091)

RUNNING = True


def log(msg):
    sys.stderr.write("[beldex-agent] %s\n" % msg)
    sys.stderr.flush()


def run(cmd, timeout=10, with_stderr=False):
    try:
        out = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
                             universal_newlines=True, errors="replace")
        return (out.returncode, out.stdout, out.stderr) if with_stderr else (out.returncode, out.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return (None, "", "") if with_stderr else (None, "")


def read(path, default=None):
    # Explicit encoding: under systemd on Python 3.6 the locale is "C" (ASCII),
    # and a non-ASCII mount point or OS name would otherwise raise.
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return default


def to_int(text, base=10):
    """int() for /proc and /sys values that may be empty or not a number."""
    try:
        return int(str(text).strip(), base)
    except (TypeError, ValueError):
        return None


def as_list(value):
    """A config value that should be a list; a single string means one item."""
    if value is None or value is False:
        return []
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, (list, tuple)):
        return list(value)
    return []


def get_interval(cfg):
    # 10 seconds to one day, the range the monitor accepts. OverflowError: "interval": 1e400.
    try:
        return min(86400, max(10, int(cfg.get("interval", 60))))
    except (TypeError, ValueError, OverflowError):
        return 60


# ---------------------------------------------------------------- host

def host_info(cfg):
    info = {"hostname": socket.gethostname()}
    osr = read("/etc/os-release", "") or ""
    m = re.search(r'^PRETTY_NAME="?([^"\n]+)"?', osr, re.M)
    info["os"] = m.group(1) if m else None
    info["kernel"] = os.uname().release
    up = read("/proc/uptime")
    try:
        info["uptime_sec"] = int(float(up.split()[0])) if up else None
    except (ValueError, IndexError):
        info["uptime_sec"] = None
    info["cpus"] = os.cpu_count()
    try:
        info["load"] = [round(x, 2) for x in os.getloadavg()]
    except OSError:
        info["load"] = None
    info["mem"] = meminfo()
    info["disks"] = disks(cfg.get("disks", "auto"))
    info["net"] = net_main()
    code, out = run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"], 5)
    info["ntp_synced"] = (out.strip() == "yes") if code == 0 and out.strip() in ("yes", "no") else None
    info["reboot_required"] = os.path.exists("/var/run/reboot-required")
    return info


def meminfo():
    raw = read("/proc/meminfo", "")
    vals = {}
    for line in raw.splitlines():
        parts = line.split()
        kb = to_int(parts[1]) if len(parts) >= 2 else None
        if kb is not None:
            vals[parts[0].rstrip(":")] = kb * 1024
    if "MemTotal" not in vals:
        return None
    return {
        "total": vals["MemTotal"],
        "available": vals.get("MemAvailable", vals.get("MemFree", 0)),
        "swap_total": vals.get("SwapTotal", 0),
        "swap_free": vals.get("SwapFree", 0),
    }


def disks(spec):
    mounts = []
    if spec == "auto" or not spec:
        seen = set()
        for line in (read("/proc/mounts", "") or "").splitlines():
            parts = line.split()
            if len(parts) < 3:
                continue
            # /proc/mounts escapes space, tab, newline and backslash as \NNN (octal)
            dev, mnt, fstype = parts[0], re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), parts[1]), parts[2]
            if fstype not in REAL_FS or mnt.startswith("/snap") or dev in seen:
                continue
            seen.add(dev)
            mounts.append(mnt)
    else:
        mounts = [m for m in as_list(spec) if isinstance(m, str)]
    out = []
    for mnt in mounts:
        try:
            st = os.statvfs(mnt)
        except (OSError, ValueError):
            continue
        total = st.f_blocks * st.f_frsize
        free = st.f_bavail * st.f_frsize
        used = total - st.f_bfree * st.f_frsize
        if total <= 0:
            continue
        pct = 100.0 * used / (used + free) if (used + free) else 0.0
        out.append({"mount": mnt, "total": total, "used": used, "free": free, "pct": round(pct, 1)})
    return out


def default_iface():
    for line in (read("/proc/net/route", "") or "").splitlines()[1:]:
        parts = line.split()
        if len(parts) > 2 and parts[1] == "00000000":
            return parts[0]
    return None


def iface_counters(name):
    base = "/sys/class/net/%s" % name
    if not os.path.isdir(base):
        return None
    rx = read(base + "/statistics/rx_bytes")
    tx = read(base + "/statistics/tx_bytes")
    flags = read(base + "/flags")
    flags = to_int(flags, 16)
    return {
        "rx_bytes": to_int(rx),
        "tx_bytes": to_int(tx),
        # TUN devices report operstate "unknown" even when up, so use IFF_UP.
        "up": bool(flags & 0x1) if flags is not None else None,
    }


def net_main():
    name = default_iface()
    if not name:
        return None
    c = iface_counters(name) or {}
    return {"iface": name, "rx_bytes": c.get("rx_bytes"), "tx_bytes": c.get("tx_bytes")}


# ---------------------------------------------------------------- services

def list_units():
    code, out = run(["systemctl", "list-units", "--type=service", "--all", "--no-legend", "--plain"], 10)
    if code is None:
        return []
    units = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1] != "not-found":
            units.append(parts[0])
    return units


def services(cfg):
    spec = cfg.get("services", "auto")
    names = []
    if spec == "auto":
        role_re = ROLE_UNIT_RE.get(cfg.get("role"))
        for u in list_units():
            if AUTO_UNIT_RE.match(u) or (role_re and role_re.match(u)):
                names.append(u)
    else:
        names = as_list(spec)
    for extra in as_list(cfg.get("extra_services")):
        if extra not in names:
            names.append(extra)
    out = []
    for name in names:
        if not isinstance(name, str) or not name.strip():
            continue
        name = name.strip()
        unit = name if "." in name else name + ".service"
        code, text = run(["systemctl", "show", unit, "-p", "ActiveState", "-p", "SubState",
                          "-p", "NRestarts", "-p", "LoadState"], 5)
        if code is None:
            out.append({"name": unit, "state": "unknown", "sub": "systemctl unavailable"})
            continue
        props = dict(l.split("=", 1) for l in text.splitlines() if "=" in l)
        state = props.get("ActiveState", "unknown")
        if props.get("LoadState") == "not-found":
            state = "not-found"
        entry = {"name": unit, "state": state, "sub": props.get("SubState")}
        if props.get("NRestarts", "").isdigit():
            entry["restarts"] = int(props["NRestarts"])
        out.append(entry)
    return out


def containers(cfg):
    names = [n.strip() for n in as_list(cfg.get("containers")) if isinstance(n, str) and n.strip()]
    if not names:
        return []
    # --type: an image or volume with the same name is not the container
    code, out, err = run(["docker", "inspect", "--type", "container"] + names, 15, with_stderr=True)
    # No daemon or no permission is not "the container is gone".
    reachable = code is not None and not re.search(r"cannot connect|permission denied|is the docker daemon running", err, re.I)
    found = {}
    if out.strip():
        try:
            for c in json.loads(out):
                if not isinstance(c, dict):
                    continue
                st = c.get("State") or {}
                found[(c.get("Name") or "").lstrip("/")] = {
                    "status": st.get("Status"),
                    "health": (st.get("Health") or {}).get("Status"),
                    "restarts": c.get("RestartCount"),
                }
        except (ValueError, TypeError, AttributeError):
            pass
    result = []
    for n in names:
        entry = {"name": n}
        entry.update(found.get(n, {"status": "missing" if reachable else "docker unavailable"}))
        result.append(entry)
    return result


# ---------------------------------------------------------------- beldexd

INFO_FIELDS = (
    "height", "target_height", "status", "offline", "nettype", "mainnet", "version", "status_line",
    "outgoing_connections_count", "incoming_connections_count", "free_space", "database_size",
    "start_time", "master_node", "last_storage_server_ping", "last_belnet_ping", "tx_pool_size",
)


def rpc(url, method, params=None, timeout=6):
    body = {"jsonrpc": "2.0", "id": "0", "method": method}
    if params is not None:
        body["params"] = params
    endpoint = url.rstrip("/") + "/json_rpc"
    req = urllib.request.Request(endpoint, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read(8 * 1024 * 1024).decode("utf-8", "replace"))
    if not isinstance(data, dict):
        raise RuntimeError("unexpected RPC answer")
    if data.get("error"):
        err = data["error"]
        raise RuntimeError("RPC error: %s" % (err.get("message") if isinstance(err, dict) else err))
    if not isinstance(data.get("result"), dict):
        raise RuntimeError("RPC answer has no result")
    return data["result"]


def port_open(host, port, timeout=1.0):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def daemon_report(url):
    entry = {"rpc": url, "ok": False}
    try:
        info = rpc(url, "get_info")
        entry["info"] = {k: info.get(k) for k in INFO_FIELDS if k in info}
        entry["ok"] = True
        if info.get("master_node"):
            try:
                st = rpc(url, "get_master_node_status").get("master_node_state") or {}
                entry["mn"] = {
                    "pubkey": st.get("master_node_pubkey"),
                    "active": st.get("active"),
                    "funded": st.get("funded"),
                    "registered": "registration_height" in st,
                }
            except Exception as e:  # restricted RPC or not registered
                entry["mn"] = {"error": str(e)[:200]}
    except Exception as e:
        entry["error"] = str(e)[:300]
    return entry


def beldexd(cfg):
    spec = cfg.get("beldexd_rpc", "auto")
    if spec != "auto":
        return [daemon_report(u) for u in as_list(spec) if isinstance(u, str) and u.strip()]
    # "auto": every local daemon that listens on a standard RPC port. A host may run testnet or
    # devnet instead of mainnet, or next to it; the monitor judges each by the network it reports.
    mainnet = "http://127.0.0.1:%d" % RPC_PORTS[0]
    out = [daemon_report("http://127.0.0.1:%d" % port) for port in RPC_PORTS if port_open("127.0.0.1", port)]
    # A port that is open but does not answer like beldexd is only reported for mainnet (as it
    # always was): on the two other ports it may be a different program.
    out = [e for e in out if e["ok"] or e["rpc"] == mainnet]
    if not out and cfg.get("role") in ("masternode", "explorer"):
        out.append(daemon_report(mainnet))  # these roles need a daemon: say that none answers
    return out


# ---------------------------------------------------------------- belnet

def _dns_name(buf, off):
    labels = []
    jumped = False
    end = off
    for _ in range(64):
        ln = buf[off]
        if ln == 0:
            off += 1
            break
        if ln & 0xC0 == 0xC0:
            ptr = struct.unpack(">H", buf[off:off + 2])[0] & 0x3FFF
            if not jumped:
                end = off + 2
            jumped = True
            off = ptr
            continue
        labels.append(buf[off + 1:off + 1 + ln].decode("ascii", "replace"))
        off += 1 + ln
    return ".".join(labels), (end if jumped else off)


def dns_cname(server, name, timeout=3.0):
    """Minimal DNS CNAME query (BelNet answers localhost.bdx with this node's address)."""
    qid = random.randint(0, 0xFFFF)
    q = struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0)
    for label in name.split("."):
        q += struct.pack("B", len(label)) + label.encode()
    q += b"\x00" + struct.pack(">HH", 5, 1)
    host, _, port = server.partition(":")
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    try:
        t0 = time.time()
        s.sendto(q, (host, int(port or 53)))
        data, _ = s.recvfrom(4096)
        ms = int((time.time() - t0) * 1000)
    finally:
        s.close()
    try:
        target = _dns_first_cname(data, qid)
        rcode = data[3] & 0xF
    except (IndexError, struct.error):
        # cut-off or garbled packet: say so instead of "index out of range"
        raise RuntimeError("truncated or malformed DNS response (%d bytes)" % len(data))
    return target, ms, rcode


def _dns_first_cname(data, qid):
    rid, flags, qd, an = struct.unpack(">HHHH", data[:8])
    if rid != qid:
        raise RuntimeError("mismatched DNS response id")
    if not flags & 0x8000:
        raise RuntimeError("not a DNS response")
    off = 12
    for _ in range(qd):
        _, off = _dns_name(data, off)
        off += 4
    for _ in range(an):
        _, off = _dns_name(data, off)
        rtype, _, _, rdlen = struct.unpack(">HHIH", data[off:off + 10])
        off += 10
        if rtype == 5:
            if off + rdlen > len(data):
                raise IndexError("CNAME data beyond the packet")
            target, _ = _dns_name(data, off)
            return target
        off += rdlen
    return None


def find_belnet_iface():
    try:
        names = sorted(os.listdir("/sys/class/net"))
    except OSError:
        return None
    for prefix in ("exit", "beldextun", "belnet"):
        for n in names:
            if n.startswith(prefix):
                return n
    return None


def belnet(cfg, svc_list):
    spec = cfg.get("belnet", "auto")
    if spec is None or spec is False:
        return None
    if spec == "auto":
        has_unit = any(str(s.get("name", "")).startswith("belnet") for s in svc_list)
        if cfg.get("role") not in ("exitnode", "masternode") and not has_unit:
            return None
        spec = {}
    if not isinstance(spec, dict):  # e.g. "belnet": true
        spec = {}
    dns = str(spec.get("dns") or "127.3.2.1")
    iface = spec.get("iface") or find_belnet_iface()
    is_exit = spec.get("exit", cfg.get("role") == "exitnode")
    out = {"dns_server": dns, "exit": bool(is_exit), "iface": iface}
    try:
        addr, ms, rcode = dns_cname(dns, "localhost.bdx")
        out.update({"dns_ok": True, "address": addr, "dns_ms": ms})
        if rcode:
            out["dns_error"] = "rcode %d" % rcode
    except Exception as e:
        out.update({"dns_ok": False, "dns_error": str(e)[:200]})
    if iface:
        c = iface_counters(iface)
        out["iface_exists"] = c is not None
        if c:
            out.update({"iface_up": c["up"], "rx_bytes": c["rx_bytes"], "tx_bytes": c["tx_bytes"]})
    if is_exit:
        out["ip_forward"] = read("/proc/sys/net/ipv4/ip_forward") == "1"
    return out


# ---------------------------------------------------------------- http checks

def http_checks(cfg):
    out = []
    ctx = ssl.create_default_context()
    if not cfg.get("tls_verify", True):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    for c in as_list(cfg.get("http_checks")):
        if isinstance(c, str):
            c = {"url": c}
        if not isinstance(c, dict):
            continue
        entry = {"name": c.get("name") or c.get("url"), "url": c.get("url"), "ok": False}
        t0 = time.time()
        try:
            if not re.match(r"^https?://", str(c.get("url") or ""), re.I):
                raise ValueError("url must start with http:// or https://")
            try:
                timeout = min(60.0, max(1.0, float(c.get("timeout", 10))))
            except (TypeError, ValueError):
                timeout = 10.0
            req = urllib.request.Request(c["url"], headers={"User-Agent": "beldex-agent/" + AGENT_VERSION})
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
                body = r.read(512 * 1024).decode("utf-8", "replace")
                entry["status"] = r.status
                entry["ok"] = 200 <= r.status < 400 and (not c.get("contains") or c["contains"] in body)
                if not entry["ok"] and c.get("contains"):
                    entry["error"] = "missing expected text"
        except urllib.error.HTTPError as e:
            entry["status"] = e.code
            entry["error"] = "HTTP %d" % e.code
            e.close()
        except Exception as e:
            entry["error"] = str(e)[:200]
        entry["ms"] = int((time.time() - t0) * 1000)
        out.append(entry)
    return out


# ---------------------------------------------------------------- main

def collect(cfg):
    report = {"agent_version": AGENT_VERSION, "role": cfg.get("role", "server"),
              "interval": get_interval(cfg), "errors": {}}
    sections = [
        ("host", lambda: host_info(cfg)),
        ("services", lambda: services(cfg)),
        ("containers", lambda: containers(cfg)),
        ("beldexd", lambda: beldexd(cfg)),
    ]
    for key, fn in sections:
        try:
            report[key] = fn()
        except Exception as e:  # never let one section kill the report
            report["errors"][key] = str(e)[:300]
    try:
        report["belnet"] = belnet(cfg, report.get("services") or [])
    except Exception as e:
        report["errors"]["belnet"] = str(e)[:300]
    try:
        report["http"] = http_checks(cfg)
    except Exception as e:
        report["errors"]["http"] = str(e)[:300]
    report["time"] = time.time()
    return report


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect with the report: urllib would repeat the request,
    token included, at whatever address the answer names (and as a GET)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def monitor_tls_context(cfg):
    """TLS settings for the connection to the monitor."""
    ctx = ssl.create_default_context()
    # At least TLS 1.2. TLS 1.3 is used whenever both ends have it (not forced: old distros lack it),
    # and with OpenSSL 3.5 or newer its key exchange is the hybrid post-quantum X25519MLKEM768
    # that the monitor's Caddy proxy accepts.
    if hasattr(ssl, "TLSVersion"):
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    else:  # Python 3.6
        ctx.options |= ssl.OP_NO_SSLv3 | ssl.OP_NO_TLSv1 | ssl.OP_NO_TLSv1_1
    if not cfg.get("tls_verify", True):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


def tls_library():
    """The TLS library in use, and whether it can do the post-quantum key exchange."""
    name = ssl.OPENSSL_VERSION
    pq = name.startswith("OpenSSL") and ssl.OPENSSL_VERSION_INFO[:2] >= (3, 5)
    return "%s (%s)" % (name, "offers the post-quantum key exchange X25519MLKEM768" if pq
                        else "no post-quantum key exchange: that needs OpenSSL 3.5 or newer")


def send(cfg, report):
    url = cfg["monitor_url"].rstrip("/") + "/api/agent/report"
    req = urllib.request.Request(url, data=json.dumps(report).encode(), method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg["token"],
        "User-Agent": "beldex-agent/" + AGENT_VERSION,
    })
    opener = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=monitor_tls_context(cfg)))
    with opener.open(req, timeout=20) as r:
        try:
            data = json.loads(r.read(1024 * 1024).decode("utf-8", "replace") or "{}")
        except ValueError:
            raise RuntimeError("the answer is not from a Beldex Ops Monitor (HTTP %d, not JSON) - check monitor_url" % r.status)
        return data


def http_error_text(e):
    """One line for a refused report: status, where a redirect points, the monitor's message."""
    text = "HTTP %d" % e.code
    try:
        if 300 <= e.code < 400:
            where = e.headers.get("Location") if e.headers else None
            return text + " redirect%s - set monitor_url to the final address (the report was not delivered)" % (
                " to %s" % where[:200] if where else "")
        body = e.read(2048).decode("utf-8", "replace")
        try:
            parsed = json.loads(body)
            if isinstance(parsed, dict) and parsed.get("error"):
                body = str(parsed["error"])
        except ValueError:
            pass
        body = " ".join(body.encode("ascii", "replace").decode().split())[:200]
        if body and not body.startswith("<"):
            text += " " + body
        if e.code in (401, 403):
            text += " - check the token (regenerate it on the server's page in the dashboard)"
    except Exception:  # a half-read error body must not hide the status
        pass
    finally:
        try:
            e.close()
        except Exception:
            pass
    return text


def monitor_host(url):
    try:
        return urllib.parse.urlsplit(url).hostname or ""
    except ValueError:
        return ""


def is_loopback(host):
    host = (host or "").strip("[]").lower()
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def insecure_url_warning(url):
    """A warning when the token would travel unencrypted, else None."""
    if not str(url).lower().startswith("http://") or is_loopback(monitor_host(url)):
        return None
    return ("WARNING: monitor_url is plain http:// - the agent token and every report travel UNENCRYPTED to %s "
            "and can be read or forged on the way. Use the monitor's https:// address." % (monitor_host(url) or url))


def load_config(path):
    cfg = dict(DEFAULTS)
    with open(path, encoding="utf-8-sig") as f:
        loaded = json.load(f)
    if not isinstance(loaded, dict):
        raise ValueError("the config must be a JSON object")
    cfg.update(loaded)
    if os.environ.get("BELDEX_AGENT_URL"):
        cfg["monitor_url"] = os.environ["BELDEX_AGENT_URL"]
    if os.environ.get("BELDEX_AGENT_TOKEN"):
        cfg["token"] = os.environ["BELDEX_AGENT_TOKEN"]
    # a stray space or newline around either would make every request fail
    for key in ("monitor_url", "token"):
        cfg[key] = cfg[key].strip() if isinstance(cfg.get(key), str) else ""
    return cfg


def main():
    ap = argparse.ArgumentParser(description="Beldex Ops Monitor agent")
    ap.add_argument("--config", default=DEFAULT_CONFIG)
    ap.add_argument("--print", action="store_true", help="collect once and print, do not send")
    ap.add_argument("--test", action="store_true", help="collect once, send, print the response")
    args = ap.parse_args()

    try:
        cfg = load_config(args.config)
    except (OSError, ValueError) as e:
        log("cannot read config %s: %s" % (args.config, e))
        return 2

    if args.print:
        print(json.dumps(collect(cfg), indent=2))
        return 0
    if not cfg.get("monitor_url") or not cfg.get("token"):
        log("monitor_url and token must be set in %s" % args.config)
        return 2
    if not re.match(r"^https?://[^/]", cfg["monitor_url"], re.I):
        log("monitor_url must be the monitor's address starting with https:// (got %r)" % cfg["monitor_url"][:100])
        return 2
    warning = insecure_url_warning(cfg["monitor_url"])
    if warning:
        log(warning)
    if not cfg.get("tls_verify", True) and cfg["monitor_url"].lower().startswith("https://"):
        log("WARNING: tls_verify is off - the monitor's certificate is not checked, so the token is not protected "
            "against interception. Turn it back on once the monitor has a valid certificate.")
    if args.test:
        rep = collect(cfg)
        try:
            print(json.dumps(send(cfg, rep)))
            log("report accepted by %s" % cfg["monitor_url"])
            return 0
        except urllib.error.HTTPError as e:
            log("monitor rejected report: %s" % http_error_text(e))
        except Exception as e:
            log("could not reach monitor: %s" % e)
        return 1

    def stop(*_):
        global RUNNING
        RUNNING = False
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    interval = get_interval(cfg)
    log("started v%s, reporting to %s every %ds" % (AGENT_VERSION, cfg["monitor_url"], interval))
    log("TLS library: %s" % tls_library())
    failures = 0
    while RUNNING:
        # Monotonic clock: a wall-clock step (NTP correction, manual change) must
        # neither stretch the pause between reports nor end it early.
        t0 = time.monotonic()
        try:
            send(cfg, collect(cfg))
            if failures:
                log("monitor reachable again after %d failed report(s)" % failures)
            failures = 0
        except urllib.error.HTTPError as e:
            failures += 1
            text = http_error_text(e)
            if failures in (1, 5) or failures % 60 == 0:
                log("monitor rejected report (%d in a row): %s" % (failures, text))
        except Exception as e:
            failures += 1
            if failures in (1, 5) or failures % 60 == 0:
                log("send failed (%d in a row): %s" % (failures, e))
        end = time.monotonic() + max(5, interval - (time.monotonic() - t0))
        while RUNNING:
            left = end - time.monotonic()
            if left <= 0:
                break
            time.sleep(min(1.0, left))
    return 0


if __name__ == "__main__":
    sys.exit(main())
