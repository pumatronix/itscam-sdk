#!/usr/bin/env python3
"""Python wrapper smoke test, against tests/standin/server.js.

Copyright (c) 2026 Pumatronix

Same checks as the other languages (tests/README.md).  Runs on the oldest
supported Python (3.7).  Environment: ITSCAM_TEST_HOST (127.0.0.1),
ITSCAM_TEST_PORT (18080); the wrapper finds libitscam_sdk through
ITSCAM_SDK_LIBRARY or LD_LIBRARY_PATH.
"""

import os
import queue
import sys
import threading

import itscam
from itscam import (ItscamCgiClient, ItscamClient, ItscamError,
                    ItscamRestClient, extract_plate_recognitions,
                    parse_jpeg_comment_tags)
from itscam.types import ErrorCode

failures = 0


def check(ok, name, detail=""):
    global failures
    print("%s %s%s%s" % ("PASS" if ok else "FAIL", name, ": " if detail else "", detail))
    if not ok:
        failures += 1


def main():
    host = os.environ.get("ITSCAM_TEST_HOST") or "127.0.0.1"
    port = int(os.environ.get("ITSCAM_TEST_PORT") or "18080")
    print("Python %s smoke against %s:%d" % (sys.version.split()[0], host, port))

    # ITSCAM_TEST_EXPECT_VERSION: the library under test, so that a stale
    # copy found first on the search path fails instead of passing
    version = itscam.get_version()
    expected = os.environ.get("ITSCAM_TEST_EXPECT_VERSION")
    check(bool(version) and (not expected or version == expected), "version",
          version if not expected or version == expected else "%s, expected %s" % (version, expected))

    rest = ItscamRestClient()
    try:
        rest.set_base_url(host, port, "http")
        try:
            rest.login("admin", "1234")
            check(True, "rest login")
        except ItscamError as e:
            check(False, "rest login", str(e))

        try:
            profiles = rest.get_profiles()
            ok = (len(profiles) == 1 and profiles[0].id == 3 and
                  profiles[0].name == "Câmera São João")
            check(ok, "rest typed get",
                  "id %s, name %r" % (profiles[0].id, profiles[0].name) if profiles else "no profile")
        except ItscamError as e:
            check(False, "rest typed get", str(e))

        try:
            rest.get("/api/does-not-exist")
            check(False, "rest 404 maps to INVALID_PARAMETER", "succeeded")
        except ItscamError as e:
            check(e.code == ErrorCode.INVALID_PARAMETER,
                  "rest 404 maps to INVALID_PARAMETER", str(e))
    finally:
        rest.close()

    cgi = ItscamCgiClient()
    try:
        cgi.set_base_url(host, port, "http")
        try:
            images = cgi.get_snapshot()
            plates = extract_plate_recognitions(
                parse_jpeg_comment_tags(itscam.extract_jpeg_comment(images[0].data)))
            check(len(images) == 1 and len(plates) == 1 and plates[0].plate == "ABC1D23",
                  "cgi snapshot + jpeg plate",
                  plates[0].plate if plates else "no plate")
        except ItscamError as e:
            check(False, "cgi snapshot + jpeg plate", str(e))
    finally:
        cgi.close()

    rest = ItscamRestClient()
    try:
        rest.set_base_url(host, port, "http")
        rest.login("admin", "1234")
        try:
            health = rest.get_system_telemetry().health
            ok = (health is not None and health.status == "warning" and
                  len(health.issues or []) == 1 and health.issues[0].id == "storageFull")
            check(ok, "telemetry read", "health %s" % (health.status if health else None))
        except ItscamError as e:
            check(False, "telemetry read", str(e))

        # The stand-in pushes every 200 ms
        received = []
        two = threading.Event()

        def on_update(update):
            received.append(update.sequence)
            if len(received) >= 2:
                two.set()

        try:
            rest.start_telemetry_stream(on_update)
            two.wait(5)
            rest.stop_telemetry_stream()
            latest = rest.latest_telemetry()
            check(len(received) >= 2 and latest is not None and latest.sequence >= 2,
                  "telemetry stream", "%d documents" % len(received))
        except ItscamError as e:
            check(False, "telemetry stream", str(e))
    finally:
        rest.close()

    # The stand-in's certificate is self-signed: nobody trusts it
    tls_port = int(os.environ.get("ITSCAM_TEST_TLS_PORT") or "18443")
    rest = ItscamRestClient()
    try:
        rest.set_base_url(host, tls_port, "https")
        try:
            rest.login("admin", "1234")
            check(False, "https refuses an untrusted certificate", "accepted")
        except ItscamError as e:
            check(True, "https refuses an untrusted certificate", str(e))
    finally:
        rest.close()
    rest = ItscamRestClient()
    try:
        rest.set_base_url(host, tls_port, "https")
        rest.set_ca_cert_file(os.environ.get("ITSCAM_TEST_CA") or "tests/standin/tls/cert.pem")
        try:
            rest.login("admin", "1234")
            check(len(rest.get_profiles()) == 1, "https with the certificate trusted")
        except ItscamError as e:
            check(False, "https with the certificate trusted", str(e))
    finally:
        rest.close()

    # Nothing listens on port 1: fails fast and leaves no thread behind
    client = ItscamClient()
    try:
        client.connect(host, 1, 2000)
        check(False, "binary connect to a closed port fails", "connected")
    except ItscamError as e:
        check(True, "binary connect to a closed port fails", str(e))
    finally:
        client.close()

    # The stand-in answers each subscription with one snapshot: 1, or 2
    # (another client's) when the subscription asks for all of them
    binary_port = int(os.environ.get("ITSCAM_TEST_BINARY_PORT") or "18060")
    snapshots = queue.Queue()
    client = ItscamClient()
    try:
        client.on_snapshot_image(lambda r: snapshots.put((r.info.request_id, r.info.multi_exp_length)))
        client.connect(host, binary_port, 10000)
        client.subscribe_captures()
        check(snapshots.get(timeout=5) == (1, 1), "snapshot subscription")
        client.set_receive_all_snapshots(True)
        client.subscribe_captures()
        check(snapshots.get(timeout=5) == (2, 1), "other clients' snapshots")
    except (ItscamError, queue.Empty) as e:
        check(False, "snapshot subscription", repr(e))
    finally:
        client.close()

    print("Python smoke: FAILED" if failures else "Python smoke: OK")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
